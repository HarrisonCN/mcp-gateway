import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { fetchExecutionWitnessHead, submitExecutionWitnessCheckpointObject } from '../src/security/execution-witness-service.js';
import { checkpointDigest, signCheckpointV2 } from '../src/security/audit-checkpoints.js';
import { verifyExecutionWitnessHead, verifyExecutionWitnessReceipt } from '../src/security/execution-witness.js';
import { hybridKeygen } from '../src/security/pq.js';
import { normalizeTrustSnapshot } from '../src/security/trust-store.js';
import { trustRequest } from '../src/security/trust-service-io.js';
import { hash } from '../src/security/witness-v2.js';
import { cli, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

describe.skipIf(process.platform === 'win32')('independent TLS execution witness', () => {
  it('pins real Audit V2 signatures, commits one advancing history, and authenticates a fresh head across restart', async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'execution-witness-'));
    let child: ChildProcess | undefined;
    try {
      const now = Date.now(), stream = randomUUID();
      const scope = { stream, instance: stream, tenant: null, domain: 'workload', subject: 'journal-signer' };
      const witness = hybridKeygen('ml-dsa-65', 'native'), signer = hybridKeygen('ml-dsa-65', 'native');
      const snapshot = normalizeTrustSnapshot({ format: 1, revision: 1, keys: [{
        domain: scope.domain, subject: scope.subject, tenant: null, purpose: 'audit-signer', keyId: 'publisher', keyVersion: 1,
        publicKey: signer.publicKey, validFrom: now - 60_000, validUntil: now + 60_000, status: 'active', statusChangedAt: now - 60_000,
        issuer: 'local-provisioning', source: 'local-provisioning', policyVersion: 1,
      }] });
      const roots = { witnessId: 'audit-witness', scope, signerTrustDigest: hash(snapshot), publicKey: witness.publicKey };
      const tls = localCert(dir), servicePort = await port();
      const [config, signingKeyFile, auditSnapshotFile, db, submitFile, readFile, readerConfig] =
        ['config', 'key', 'snapshot', 'audit.db', 'submit-token', 'read-token', 'reader-config'].map(x => join(dir, x));
      const submit = randomBytes(32).toString('base64url'), read = randomBytes(32).toString('base64url');
      [submitFile, readFile].forEach((file, i) => writeFileSync(file, [submit, read][i]!, { mode: 0o600 }));
      seal(signingKeyFile, witness.privateKey);
      seal(auditSnapshotFile, snapshot);
      const endpoint = { port: servicePort, caFile: tls.certFile, tokenFile: readFile };
      const sender = { ...endpoint, tokenFile: submitFile };
      seal(config, { port: servicePort, tls, db, signingKeyFile, witnessId: roots.witnessId, scope, auditSnapshotFile,
        signerTrustDigest: roots.signerTrustDigest, witnessKeyDigest: hash(witness.publicKey), submitTokenSha256: sha(submit), readTokenSha256: sha(read) });
      seal(readerConfig, { endpoint, ...roots });
      expect(cli('pq', 'execution-witness', 'init', config, '--json')).toEqual({ ok: true });

      async function start() {
        const proc = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-witness', 'start', config, '--json']);
        child = proc;
        await new Promise<void>((resolve, reject) => {
          let stdout = '', stderr = '';
          proc.stdout.on('data', data => {
            stdout += data;
            if (stdout.includes('\n')) {
              if (JSON.parse(stdout.split('\n')[0]!).ok) resolve(); else reject(new Error('Witness startup refused'));
            }
          });
          proc.stderr.on('data', data => { stderr += data; });
          proc.once('error', reject);
          proc.once('exit', () => reject(new Error('Witness stopped: ' + stderr)));
        });
      }
      await start();
      const checkpoint = (sequence: number, previous: string | null, char: string, privateKey = signer.privateKey) =>
        signCheckpointV2({ ...scope, format: 2, sequence, previous, head: char.repeat(64), keyId: 'publisher',
          keyVersion: 1, algorithm: 'ml-dsa-65', issuedAt: Date.now() - 1 }, privateKey, 'native');
      const first = checkpoint(3, null, 'a');
      const nonce = randomBytes(32).toString('base64url');
      await trustRequest(sender, '/v1/head', 16384, { nonce }, 401);
      await trustRequest(endpoint, '/v1/checkpoints', 16384, first, 401);
      await trustRequest(sender, '/v1/checkpoints', 16384, checkpoint(3, null, 'a', witness.privateKey), 409);
      // execFileSync in the fixture does not block the separately running service.
      const writerConfig = join(dir, 'writer-config'), cpFile = join(dir, 'checkpoint');
      seal(writerConfig, { endpoint: sender, ...roots }); seal(cpFile, first);
      const submitted = cli('pq', 'execution-witness', 'submit', writerConfig, cpFile, '--json');
      const a = verifyExecutionWitnessReceipt(submitted.receipt, roots);
      expect(a.payload).toMatchObject({ sequence: 3, checkpointDigest: checkpointDigest(first), previousReceiptDigest: null });
      expect(await trustRequest(sender, '/v1/checkpoints', 16384, first)).toEqual(a);

      const next = checkpoint(5, checkpointDigest(first), 'b');
      const other = checkpoint(5, checkpointDigest(first), 'c');
      const results = await Promise.allSettled([next, other].map(c => trustRequest(sender, '/v1/checkpoints', 16384, c)));
      expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(x => x.status === 'rejected')).toHaveLength(1);
      const arrived = results.find(x => x.status === 'fulfilled')!;
      if (arrived.status !== 'fulfilled') throw new Error('No approved checkpoint');
      const b = verifyExecutionWitnessReceipt(arrived.value, roots);
      expect(b.payload).toMatchObject({ sequence: 5, previousReceiptDigest: hash(a) });

      const third = checkpoint(7, b.payload.checkpointDigest, 'd');
      const c = await submitExecutionWitnessCheckpointObject(writerConfig, third);
      expect(c.payload).toMatchObject({ sequence: 7, previousReceiptDigest: hash(b) });
      // An exact historical retry returns the original receipt even after the head advances.
      expect(await submitExecutionWitnessCheckpointObject(writerConfig, first)).toEqual(a);

      await stop(child!);
      await start();
      const readHead = await trustRequest(endpoint, '/v1/head', 16384, { nonce, floor: { sequence: a.payload.sequence, digest: hash(a) } });
      expect(readHead).toMatchObject({ ancestry: [b] });
      expect(verifyExecutionWitnessHead(readHead, roots, nonce, a)).toEqual(c);
      expect(() => verifyExecutionWitnessHead(readHead, roots, randomBytes(32).toString('base64url'), a)).toThrow();
      expect(() => verifyExecutionWitnessHead({ ...(readHead as object), ancestry: [] }, roots, nonce, a)).toThrow(/continuity/);
      expect(await fetchExecutionWitnessHead(readerConfig, a)).toEqual(c);
      expect(await fetchExecutionWitnessHead(readerConfig, c)).toEqual(c);
      await trustRequest(endpoint, '/v1/head', 16384, { nonce, floor: { sequence: a.payload.sequence, digest: '0'.repeat(64) } }, 409);
      expect(cli('pq', 'execution-witness', 'status', readerConfig, '--json')).toMatchObject({
        ok: true, witnessId: roots.witnessId, sequence: 7, checkpointDigest: c.payload.checkpointDigest, completeness: 'unknown',
      });

      // The final receipt still has a valid signature. Startup must examine the intervening restored rows too.
      await stop(child!);
      const restored = new (loadSqlite()!.DatabaseSync)(db);
      try { restored.exec('UPDATE decisions SET evidence = (SELECT evidence FROM decisions WHERE idx = 1) WHERE idx = 2'); }
      finally { restored.close(); }
      await expect(start()).rejects.toThrow();
    } finally { if (child) await stop(child); rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});
