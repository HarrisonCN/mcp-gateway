import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { executionAdmissionOwner, executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission,
  verifyExecutionAdmissionReceipt } from '../src/security/execution-admission.js';
import { bindExecutionAdmissionClients, claimExecutionAdmission, executionAdmissionClientRoots, lookupExecutionAdmission,
  migrateExecutionAdmissionService, retainExecutionAdmissionV2FloorFiles, startExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';
import { trustRequest } from '../src/security/trust-service-io.js';
import { localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32')('migrates V1, seals two full 512-decision segments, and retains exact historical operations over HTTPS', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-v2-'));
  let processPeer: ChildProcess | undefined;
  let service: Awaited<ReturnType<typeof startExecutionAdmissionService>> | undefined;
  let writer: ReturnType<typeof openExecutionAdmissionV2> | undefined;
  async function closeService() {
    if (!service) return;
    const s = service; service = undefined;
    s.closeAllConnections();
    await new Promise<void>(resolve => s.close(() => resolve()));
  }
  try {
    const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const roots = { stream, publicKey: key.publicKey, witnessId: 'independent-dispatch' };
    const legacy = { db: join(dir, 'v1.db'), roots, scopes: [scope] };
    const claim = (i: number) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
    initializeExecutionAdmission(legacy);
    const original = claim(0);
    const v1 = executionAdmissionTransaction(legacy, original, undefined, key.privateKey).receipt!;
    const migrationFloor = { sequence: 1, digest: executionAdmissionReceiptDigest(v1) };
    const migrationReceiptFile = join(dir, 'v1-receipt.json'), signingKeyFile = join(dir, 'key.json');
    seal(migrationReceiptFile, v1); seal(signingKeyFile, key.privateKey);
    const db = join(dir, 'v2.db'), file = join(dir, 'service.json'), tls = localCert(dir), servicePort = await port();
    const [readToken, claimToken] = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
    const endpoint = { port: servicePort, caFile: tls.certFile, tokenFile: join(dir, 'read-token') };
    const claimEndpoint = { ...endpoint, tokenFile: join(dir, 'claim-token') };
    writeFileSync(endpoint.tokenFile, readToken, { mode: 0o600 }); writeFileSync(claimEndpoint.tokenFile, claimToken, { mode: 0o600 });
    const baseConfig = { port: servicePort, tls, db, signingKeyFile, witnessId: roots.witnessId, stream, witnessKeyDigest: hash(key.publicKey),
      scopes: [scope], readTokenSha256: sha(readToken), claimTokenSha256: sha(claimToken) };
    seal(file, { ...baseConfig, v2: { migrationReceiptFile } });
    const migration = migrateExecutionAdmissionService(file, legacy.db);
    expect(migration.sequence).toBe(1);
    expect(() => executionAdmissionTransaction(legacy, claim(1), undefined, key.privateKey)).toThrow('frozen');
    expect(() => migrateExecutionAdmissionService(file, legacy.db)).toThrow('must not exist');
    await expect(startExecutionAdmissionService(file)).rejects.toThrow('migration pin');
    const config = { ...baseConfig, v2: { migrationReceiptFile, migrationDigest: migration.migrationDigest } };
    seal(file, config);
    const storage = { ...legacy, db, migrationFloor, expectedMigrationDigest: migration.migrationDigest };

    writer = openExecutionAdmissionV2(storage, key.privateKey);
    expect(() => openExecutionAdmissionV2(storage, key.privateKey)).toThrow();
    let firstV2: ReturnType<typeof writer.decide>['receipt'];
    for (let i = 1; i <= 1023; i++) {
      const result = writer.decide(claim(i), undefined, true);
      expect(result.disposition).toBe('new');
      expect(result.receipt?.payload.sequence).toBe(i + 1);
      if (i === 1) firstV2 = result.receipt;
      if (i === 512) expect(writer.status().sealedSegments).toBe(1);
    }
    expect(writer.status()).toMatchObject({ sequence: 1024, sealedSegments: 1, faulted: false });
    writer.close(); writer = undefined;

    const old = join(dir, 'before-last.db'); copyFileSync(db, old);
    const child = processPeer = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', 'start', file, '--json']);
    await new Promise<void>((ready, reject) => {
      const out = createInterface({ input: child.stdout! });
      out.once('line', line => JSON.parse(line).ok ? ready() : reject(new Error('V2 peer refused startup')));
      child.once('error', reject); child.once('exit', () => reject(new Error('V2 peer stopped')));
    });
    const reader = join(dir, 'reader.json'), client = join(dir, 'writer.json'), wrong = join(dir, 'wrong.json');
    seal(reader, { endpoint, ...roots, migrationDigest: migration.migrationDigest });
    seal(client, { endpoint: claimEndpoint, ...roots, migrationDigest: migration.migrationDigest });
    seal(wrong, { endpoint, ...roots, migrationDigest: hash('another migration') });
    expect(() => bindExecutionAdmissionClients(executionAdmissionClientRoots(client), executionAdmissionClientRoots(wrong))).toThrow('pins differ');
    const closed = await claimExecutionAdmission(client, claim(1024), migrationFloor);
    const sealedFloor = { sequence: 1025, digest: executionAdmissionReceiptDigest(closed.receipt) };
    expect(closed).toMatchObject({ disposition: 'new', receipt: { payload: { format: 2, sequence: 1025 } } });
    const next = await claimExecutionAdmission(client, claim(1025), sealedFloor);
    expect(next).toMatchObject({ disposition: 'new', receipt: { payload: { format: 2, sequence: 1026, migrationDigest: migration.migrationDigest } } });
    expect(next.receipt.payload.format === 2 && next.receipt.payload.sealedSegmentDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(() => verifyExecutionAdmissionReceipt(next.receipt, roots)).toThrow();
    expect(await lookupExecutionAdmission(reader, executionAdmissionOwner(original), migrationFloor)).toEqual(v1);
    await expect(lookupExecutionAdmission(wrong, executionAdmissionOwner(original))).rejects.toThrow();
    expect(await lookupExecutionAdmission(reader, executionAdmissionOwner(claim(1)))).toEqual(firstV2);
    expect(await claimExecutionAdmission(client, { ...original, executionId: randomUUID() })).toEqual({ receipt: v1, disposition: 'historical' });
    await expect(claimExecutionAdmission(client, { ...original, requestDigest: hash('different') })).rejects.toThrow();
    await trustRequest(claimEndpoint, '/v1/claim', 16384, { nonce: randomBytes(32).toString('base64url'), input: claim(1027) }, 404);
    await stop(child); processPeer = undefined;
    service = await startExecutionAdmissionService(file);
    const repeated = await claimExecutionAdmission(client, claim(1025), migrationFloor);
    expect(repeated).toEqual({ receipt: next.receipt, disposition: 'historical' });
    await closeService();

    const custody = join(dir, 'recovery-custody'); mkdirSync(custody, { mode: 0o700 });
    const externalReceipt = join(custody, 'floor-1026.json'), candidate = join(dir, 'candidate.json'), scopesFile = join(dir, 'scopes.json');
    seal(candidate, next.receipt); seal(scopesFile, [scope]);
    const alias = join(dir, 'custody-alias'); symlinkSync(custody, alias);
    expect(() => retainExecutionAdmissionV2FloorFiles(db, reader, scopesFile, migrationReceiptFile, migrationReceiptFile,
      candidate, join(alias, 'floor-via-alias.json'))).toThrow();
    expect(retainExecutionAdmissionV2FloorFiles(db, reader, scopesFile, migrationReceiptFile, migrationReceiptFile, candidate, externalReceipt))
      .toMatchObject({ sequence: 1026, verifiedThrough: 1026, sealedSegments: 2 });
    expect(() => retainExecutionAdmissionV2FloorFiles(db, reader, scopesFile, migrationReceiptFile, externalReceipt, candidate,
      join(custody, 'regression.json'))).toThrow('does not advance');
    expect(() => retainExecutionAdmissionV2FloorFiles(db, reader, scopesFile, migrationReceiptFile, migrationReceiptFile, candidate,
      externalReceipt)).toThrow('EEXIST');
    seal(file, { ...config, retainedReceiptFile: externalReceipt });
    const broken = join(dir, 'missing-segment.db'); copyFileSync(db, broken);
    const modified = new (loadSqlite()!.DatabaseSync)(broken);
    modified.exec('DELETE FROM admission_seals WHERE segment=1');
    modified.close();
    expect(() => openExecutionAdmissionV2({ ...storage, db: broken }, key.privateKey)).toThrow('directory incomplete');
    copyFileSync(old, db);
    await expect(startExecutionAdmissionService(file)).rejects.toThrow('not in verified history');
  } finally { writer?.close(); if (processPeer) await stop(processPeer); await closeService(); rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
