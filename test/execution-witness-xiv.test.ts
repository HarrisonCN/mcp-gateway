import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { checkpointDigest, signCheckpointV2 } from '../src/security/audit-checkpoints.js';
import { ExecutionWitnessSignerTrust } from '../src/security/execution-witness-signer-trust.js';
import { fetchExecutionWitnessHead, submitExecutionWitnessCheckpointObject } from '../src/security/execution-witness-service.js';
import { hybridKeygen } from '../src/security/pq.js';
import { initializeRuntimeTrust } from '../src/security/runtime-trust.js';
import { normalizeTrustSnapshot } from '../src/security/trust-store.js';
import { trustRequest } from '../src/security/trust-service-io.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

describe.skipIf(process.platform === 'win32')('Phase XIV execution witness service with dynamic signer authority', () => {
  it('emits native signed V2 receipts only with fresh independent signer trust', async () => {
    const f = await deployment();
    let service: ChildProcess | undefined;
    try {
      const audit = { ...f.scope, tenant: null, purpose: 'audit-signer' };
      const target = { ...f.target, ...audit };
      seal(f.ac, { ...f.acfg, operators: f.acfg.operators.map(o => o.scope ? { ...o, scope: audit } : o),
        independentWitness: { roots: f.roots, endpoint: f.endpoints.wsubmit } });
      cli('pq', 'authority', 'migrate', f.ac, '--commit', '--json');
      cli('pq', 'witness', 'init', f.wc, '--json');
      const trustWitness = await f.start('witness');
      await f.start('authority');
      const terminal = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);

      const dir = f.directory('execution-root'), scopeDir = f.directory('execution-scope');
      const settings = join(scopeDir, 'runtime.settings');
      seal(settings, { roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread, floorDb: join(scopeDir, 'trust.db'),
        initialPin: { revision: 1, receiptDigest: hash(terminal.receipt) }, maxAgeMs: 3000, auditWitnessOnly: true });
      initializeRuntimeTrust(settings);
      const executionKey = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
      const scope = { stream, instance: stream, tenant: null, domain: f.roots.domain, subject: target.subject };
      const signerAuthorityDigest = new ExecutionWitnessSignerTrust(settings, scope, executionKey.publicKey).trustRootDigest;
      const snapshot = normalizeTrustSnapshot({ format: 1, revision: 1, keys: [{
        ...target, domain: scope.domain, publicKey: f.regKey.publicKey, validFrom: Date.now() - 3000, validUntil: Date.now() + 600_000,
        status: 'active', statusChangedAt: Date.now() - 3000, issuer: 'local', source: 'local', policyVersion: 1,
      }] });
      const roots = { witnessId: 'independent-execution', scope, publicKey: executionKey.publicKey,
        signerTrustDigest: hash(snapshot), signerAuthorityDigest };
      const tls = localCert(dir), servicePort = await port();
      const [serviceFile, keyFile, snapshotFile, readerFile, writerFile] =
        ['service', 'key', 'snapshot', 'read', 'write'].map(x => join(dir, x));
      const submit = randomBytes(32).toString('base64url'), read = randomBytes(32).toString('base64url');
      const submitFile = join(dir, 'submit-token'), readFile = join(dir, 'read-token');
      writeFileSync(submitFile, submit, { mode: 0o600 }); writeFileSync(readFile, read, { mode: 0o600 });
      const readEndpoint = { port: servicePort, caFile: tls.certFile, tokenFile: readFile };
      const writeEndpoint = { ...readEndpoint, tokenFile: submitFile };
      seal(readerFile, { endpoint: readEndpoint, ...roots }); seal(writerFile, { endpoint: writeEndpoint, ...roots });
      seal(keyFile, executionKey.privateKey); seal(snapshotFile, snapshot);
      seal(serviceFile, { port: servicePort, tls, db: join(dir, 'witness.db'), signingKeyFile: keyFile,
        witnessId: roots.witnessId, scope, auditSnapshotFile: snapshotFile, signerTrustDigest: roots.signerTrustDigest,
        auditSignerRuntimeSettingsFile: settings, auditSignerAuthorityDigest: signerAuthorityDigest,
        witnessKeyDigest: hash(executionKey.publicKey), submitTokenSha256: sha(submit), readTokenSha256: sha(read) });
      expect(cli('pq', 'execution-witness', 'init', serviceFile, '--json')).toEqual({ ok: true });
      const process = service = spawn(globalThis.process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-witness', 'start', serviceFile, '--json']);
      await new Promise<void>((resolve, reject) => {
        let out = '', err = '';
        process.stdout.on('data', data => { out += data; if (out.includes('\n')) resolve(); });
        process.stderr.on('data', data => { err += data; });
        process.once('error', reject); process.once('exit', () => reject(new Error('Execution witness stopped: ' + err)));
      });
      const checkpoint = (sequence: number, previous: string | null, char: string) => signCheckpointV2({
        ...scope, format: 2, sequence, previous, head: char.repeat(64), keyId: target.keyId,
        keyVersion: target.keyVersion, algorithm: 'ml-dsa-65', issuedAt: Date.now(),
      }, f.regKey.privateKey, 'native');
      // This signer matches the existing static snapshot; not yet published by the authority.
      await trustRequest(writeEndpoint, '/v1/checkpoints', 16384, checkpoint(3, null, 'a'), 409);
      const registration = await f.call('register', '/v1/transition', { ...f.register(terminal.receipt.payload.snapshotDigest), target });
      await sleep(350);
      const activation = await f.call('lifecycle', '/v1/transition', { action: 'activate', operationId: 'activate-audit',
        expectedRevision: registration.revision, expectedSnapshotDigest: registration.snapshotDigest, target });
      expect(activation.revision).toBe(3);
      const first = checkpoint(3, null, 'a');
      let accepted: Awaited<ReturnType<typeof submitExecutionWitnessCheckpointObject>> | undefined;
      const deadline = performance.now() + 8000;
      do {
        accepted = await submitExecutionWitnessCheckpointObject(writerFile, first).catch(() => undefined);
        if (!accepted) await sleep(250);
      } while (!accepted && performance.now() < deadline);
      expect(accepted?.payload).toMatchObject({ format: 2, signerAuthorityDigest, trustRevision: 3, sequence: 3 });
      const current = await f.call('read', '/v2/published');
      expect(accepted?.payload).toMatchObject({ trustReceiptDigest: current.receiptDigest });

      await stop(trustWitness);
      await sleep(3800);
      await trustRequest(writeEndpoint, '/v1/checkpoints', 16384, checkpoint(5, checkpointDigest(first), 'b'), 409);
      expect(await submitExecutionWitnessCheckpointObject(writerFile, first)).toEqual(accepted);
      expect(await fetchExecutionWitnessHead(readerFile, accepted)).toEqual(accepted);
    } finally { if (service) await stop(service); await f.close(); }
  }, 45_000);
});
