import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { createSecureContext } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { executionAdmissionOwner, executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission } from '../src/security/execution-admission.js';
import { openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { claimExecutionAdmission, lookupExecutionAdmission, migrateExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { fetchExecutionAdmissionRecoveryAnchor } from '../src/security/execution-admission-recovery-anchor.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';
import { cli, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32')('catches up a large anchored Admission V2 backlog over bounded passes and restart without authorizing unknown claims', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-catchup-xix-'));
  const children: ChildProcess[] = [];
  let admit: ChildProcess;
  let external: ChildProcess;
  const launch = async (group: string[], file: string) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', ...group, 'start', file, '--json']);
    children.push(child);
    await new Promise<void>((ready, reject) => {
      createInterface({ input: child.stdout! }).once('line', line => JSON.parse(line).ok ? ready() : reject(new Error('Daemon refused startup')));
      child.once('error', reject); child.once('exit', () => reject(new Error('Daemon stopped')));
    });
    return child;
  };
  const eventually = async <T>(fn: () => Promise<T>, want: (result: T) => boolean, timeout = 12000) => {
    const end = performance.now() + timeout;
    do {
      const current = await fn().catch(() => undefined);
      if (current !== undefined && want(current)) return current;
      await sleep(175);
    } while (performance.now() < end);
    throw new Error('Did not observe expected catch-up state');
  };
  try {
    const custody = join(dir, 'custody');
    mkdirSync(custody, { mode: 0o700 });
    const admissionKey = hybridKeygen('ml-dsa-65', 'native'), anchorKey = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const roots = { stream, publicKey: admissionKey.publicKey, witnessId: 'independent-dispatch' };
    const legacy = { db: join(dir, 'v1.db'), roots, scopes: [scope] };
    const claim = (i: number) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
    initializeExecutionAdmission(legacy);
    const v1 = executionAdmissionTransaction(legacy, claim(0), undefined, admissionKey.privateKey).receipt!;
    const migrationFloor = { sequence: 1, digest: executionAdmissionReceiptDigest(v1) };
    const migrationReceiptFile = join(dir, 'v1-receipt.json'), signingKeyFile = join(dir, 'key.json');
    seal(migrationReceiptFile, v1); seal(signingKeyFile, admissionKey.privateKey);
    const db = join(dir, 'v2.db'), file = join(dir, 'admission.json'), tls = localCert(dir), admissionPort = await port();
    const token = () => randomBytes(32).toString('base64url');
    const [readToken, claimToken, anchorReadToken, anchorSubmitToken] = [token(), token(), token(), token()];
    const profile = (where: string, credential: string, endpointPort: number, caFile: string) => {
      const tokenFile = join(dir, where); writeFileSync(tokenFile, credential, { mode: 0o600 });
      return { port: endpointPort, caFile, tokenFile };
    };
    const readEndpoint = profile('read-token', readToken, admissionPort, tls.certFile);
    const claimEndpoint = profile('claim-token', claimToken, admissionPort, tls.certFile);
    const baseConfig = { port: admissionPort, tls, db, signingKeyFile, witnessId: roots.witnessId, stream, witnessKeyDigest: hash(admissionKey.publicKey),
      scopes: [scope], readTokenSha256: sha(readToken), claimTokenSha256: sha(claimToken) };
    seal(file, { ...baseConfig, v2: { migrationReceiptFile } });
    const migration = migrateExecutionAdmissionService(file, legacy.db);
    const writer = openExecutionAdmissionV2({ ...legacy, db, migrationFloor, expectedMigrationDigest: migration.migrationDigest }, admissionKey.privateKey);
    const backlog = 81;
    const genesis = writer.decide(claim(1), undefined, true).receipt!;
    let last = genesis;
    try {
      for (let i = 2; i < backlog; i++) last = writer.decide(claim(i), undefined, true).receipt!;
    } finally { writer.close(); }
    const localHead = { sequence: backlog, digest: executionAdmissionReceiptDigest(last) };
    const anchorPort = await port(), anchorTls = localCert(custody), anchorFile = join(custody, 'anchor.json');
    const anchorDb = join(custody, 'anchor.db'), genesisReceiptFile = join(custody, 'genesis.json'), anchorKeyFile = join(custody, 'key.json');
    seal(genesisReceiptFile, genesis); seal(anchorKeyFile, anchorKey.privateKey);
    const pin = { anchorId: 'custodian', anchorPublicKey: anchorKey.publicKey, admission: roots, scopes: [scope], migrationFloor,
      genesis: { sequence: 2, digest: executionAdmissionReceiptDigest(genesis) }, migrationDigest: migration.migrationDigest };
    seal(anchorFile, { pin, db: anchorDb, signingKeyFile: anchorKeyFile, genesisReceiptFile, port: anchorPort, tls: anchorTls,
      submitTokenSha256: sha(anchorSubmitToken), readTokenSha256: sha(anchorReadToken) });
    cli('pq', 'execution-admission', 'recovery-anchor', 'init', anchorFile, '--json');
    external = await launch(['recovery-anchor'], anchorFile);
    const readerProfile = join(dir, 'anchor-reader.json'), submitProfile = join(dir, 'anchor-submit.json');
    seal(readerProfile, { pin, endpoint: profile('anchor-read', anchorReadToken, anchorPort, anchorTls.certFile) });
    seal(submitProfile, { pin, endpoint: profile('anchor-submit', anchorSubmitToken, anchorPort, anchorTls.certFile) });
    const serving = (continuousCatchup?: true) => seal(file, { ...baseConfig, v2: {
      migrationReceiptFile, migrationDigest: migration.migrationDigest,
      recoveryAnchor: { readerProfile, submitProfile, continuousCatchup },
    } });
    serving();

    const writerProfile = join(dir, 'writer.json'), observer = join(dir, 'reader.json');
    seal(writerProfile, { endpoint: claimEndpoint, ...roots, migrationDigest: migration.migrationDigest });
    seal(observer, { endpoint: readEndpoint, ...roots, migrationDigest: migration.migrationDigest });
    // The local certificate configures peer verification only; it is not request data.
    const healthTls = createSecureContext({ ca: readFileSync(tls.certFile), minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' });
    const health = () => new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: admissionPort, path: '/healthz', secureContext: healthTls,
        agent: false, signal: AbortSignal.timeout(2000) }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
    const witnessed = () => fetchExecutionAdmissionRecoveryAnchor(readerProfile).then(x => x.payload.floor);

    // A legacy configuration still refuses a large backlog after one bounded startup pass.
    await expect(launch([], file)).rejects.toThrow('Daemon stopped');
    expect(await witnessed()).toMatchObject({ sequence: 18 });
    await sleep(1100); // do not exhaust the real anchor's producer budget across immediate restarts
    serving(true);
    admit = await launch([], file);
    expect(await health()).toBe(503);
    expect((await witnessed()).sequence).toBeGreaterThanOrEqual(34);
    const blocked = claim(backlog);
    await expect(claimExecutionAdmission(writerProfile, blocked)).rejects.toThrow();
    expect(await lookupExecutionAdmission(observer, executionAdmissionOwner(blocked))).toBeUndefined();
    expect((await claimExecutionAdmission(writerProfile, claim(1))).disposition).toBe('historical');
    const partial = await eventually(witnessed, head => head.sequence >= 50);
    expect(partial.sequence).toBeLessThan(localHead.sequence);
    await stop(external);
    await sleep(1150);
    expect(await health()).toBe(503);
    await expect(claimExecutionAdmission(writerProfile, blocked)).rejects.toThrow();
    await stop(admit);
    external = await launch(['recovery-anchor'], anchorFile);
    const retained = await fetchExecutionAdmissionRecoveryAnchor(readerProfile, partial);
    expect(retained.payload.floor.sequence).toBeGreaterThanOrEqual(partial.sequence);
    admit = await launch([], file);
    await eventually(health, status => status === 200);
    expect(await witnessed()).toEqual(localHead);
    expect(await lookupExecutionAdmission(observer, executionAdmissionOwner(blocked))).toBeUndefined();
    const result = await claimExecutionAdmission(writerProfile, blocked);
    expect(result.disposition).toBe('new');
    expect(await witnessed()).toEqual({ sequence: backlog + 1, digest: executionAdmissionReceiptDigest(result.receipt) });
  } finally { await Promise.all(children.map(stop)); rmSync(dir, { recursive: true, force: true }); }
}, 45000);
