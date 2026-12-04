import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission } from '../src/security/execution-admission.js';
import { openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { migrateExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { advanceExecutionAdmissionRecoveryAnchor, fetchExecutionAdmissionRecoveryAnchor,
  initializeExecutionAdmissionRecoveryAnchor, startExecutionAdmissionRecoveryAnchor } from '../src/security/execution-admission-recovery-anchor.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';
import { cli, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32').each(['subprocess', 'live-in-process'] as const)('anchors exact Admission V2 receipts over real TLS and detects a stale floor (%s)', async mode => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-recovery-anchor-'));
  let child: ChildProcess | undefined;
  let server: Awaited<ReturnType<typeof startExecutionAdmissionRecoveryAnchor>> | undefined;
  async function closePeer() {
    if (server) {
      const current = server;
      server = undefined;
      current.closeAllConnections();
      await new Promise<void>((done, reject) => current.close(error => error ? reject(error) : done()));
    }
    if (child) { await stop(child); child = undefined; }
  }
  try {
    const signer = hybridKeygen('ml-dsa-65', 'native'), anchor = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const roots = { stream, publicKey: signer.publicKey, witnessId: 'independent-dispatch' };
    const legacy = { db: join(dir, 'v1.db'), roots, scopes: [scope] };
    const claim = (i: number) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
    initializeExecutionAdmission(legacy);
    const v1 = executionAdmissionTransaction(legacy, claim(0), undefined, signer.privateKey).receipt!;
    const migrationFloor = { sequence: 1, digest: executionAdmissionReceiptDigest(v1) };
    const migrationReceiptFile = join(dir, 'v1-receipt.json'), signingKeyFile = join(dir, 'admission-key.json');
    seal(migrationReceiptFile, v1); seal(signingKeyFile, signer.privateKey);
    const db = join(dir, 'v2.db'), file = join(dir, 'admission.json'), tls = localCert(dir);
    seal(file, { port: await port(), tls, db, signingKeyFile, witnessId: roots.witnessId, stream, witnessKeyDigest: hash(signer.publicKey),
      scopes: [scope], readTokenSha256: sha('admission-read'), claimTokenSha256: sha('admission-claim'), v2: { migrationReceiptFile } });
    const migration = migrateExecutionAdmissionService(file, legacy.db);
    const writer = openExecutionAdmissionV2({ ...legacy, db, migrationFloor, expectedMigrationDigest: migration.migrationDigest }, signer.privateKey);
    let records;
    try { records = [1, 2, 3].map(i => writer.decide(claim(i), undefined, true).receipt!); }
    finally { writer.close(); }
    const [genesis, next, tip] = records;
    const genesisFloor = { sequence: 2, digest: executionAdmissionReceiptDigest(genesis!) };
    const tipFloor = { sequence: 4, digest: executionAdmissionReceiptDigest(tip!) };
    const custody = join(dir, 'custody');
    mkdirSync(custody, { mode: 0o700 });
    const configFile = join(custody, 'service.json'), reader = join(custody, 'reader.json'), submit = join(custody, 'submit.json');
    const anchorDb = join(custody, 'anchor.db'), genesisReceiptFile = join(custody, 'genesis.json'), anchorKeyFile = join(custody, 'key.json');
    seal(genesisReceiptFile, genesis); seal(anchorKeyFile, anchor.privateKey);
    const pin = { anchorId: 'recovery-custodian', anchorPublicKey: anchor.publicKey, migrationDigest: migration.migrationDigest,
      migrationFloor, genesis: genesisFloor, admission: roots, scopes: [scope] };
    const endpoint = { port: await port(), caFile: '', tokenFile: join(custody, 'read-token') };
    const anchorTls = localCert(custody);
    endpoint.caFile = anchorTls.certFile;
    const submitEndpoint = { ...endpoint, tokenFile: join(custody, 'submit-token') };
    const [readToken, submitToken] = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
    writeFileSync(endpoint.tokenFile, readToken, { mode: 0o600 });
    writeFileSync(submitEndpoint.tokenFile, submitToken, { mode: 0o600 });
    seal(configFile, { pin, db: anchorDb, signingKeyFile: anchorKeyFile, genesisReceiptFile, port: endpoint.port, tls: anchorTls,
      submitTokenSha256: sha(submitToken), readTokenSha256: sha(readToken) });
    seal(reader, { pin, endpoint }); seal(submit, { pin, endpoint: submitEndpoint });
    if (mode === 'subprocess') {
      expect(cli('pq', 'execution-admission', 'recovery-anchor', 'init', configFile, '--json')).toMatchObject({ ok: true, floor: genesisFloor });
    } else {
      expect(initializeExecutionAdmissionRecoveryAnchor(configFile)).toEqual(genesisFloor);
    }
    const stale = join(custody, 'stale.db');
    copyFileSync(anchorDb, stale);
    async function launch() {
      if (mode === 'live-in-process') { server = await startExecutionAdmissionRecoveryAnchor(configFile); return; }
      const current = child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', 'recovery-anchor', 'start', configFile, '--json']);
      await new Promise<void>((ready, reject) => {
        createInterface({ input: current.stdout! }).once('line', line => JSON.parse(line).ok ? ready() : reject(new Error('Anchor refused startup')));
        current.once('error', reject); current.once('exit', () => reject(new Error('Anchor stopped')));
      });
    }
    await launch();
    const before = await fetchExecutionAdmissionRecoveryAnchor(reader);
    expect(before.payload.floor).toEqual(genesisFloor);
    await expect(advanceExecutionAdmissionRecoveryAnchor(reader, genesisFloor, [next])).rejects.toThrow();
    await expect(advanceExecutionAdmissionRecoveryAnchor(submit, genesisFloor, [tip])).rejects.toThrow();
    const committed = await advanceExecutionAdmissionRecoveryAnchor(submit, genesisFloor, [next, tip]);
    expect(committed.payload).toMatchObject({ disposition: 'advanced', floor: tipFloor });
    const retry = await advanceExecutionAdmissionRecoveryAnchor(submit, genesisFloor, [next, tip]);
    expect(retry.payload).toMatchObject({ disposition: 'historical', floor: tipFloor });
    expect(new Set([before.payload.nonce, committed.payload.nonce, retry.payload.nonce]).size).toBe(3);
    await closePeer();
    await launch();
    expect((await fetchExecutionAdmissionRecoveryAnchor(reader, tipFloor)).payload.floor).toEqual(tipFloor);
    await closePeer();
    copyFileSync(stale, anchorDb);
    await launch();
    await expect(fetchExecutionAdmissionRecoveryAnchor(reader, tipFloor)).rejects.toThrow();
    expect((await fetchExecutionAdmissionRecoveryAnchor(reader)).payload.floor).toEqual(genesisFloor);
  } finally { await closePeer(); rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
