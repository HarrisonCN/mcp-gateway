import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { executionAdmissionOwner, executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission } from '../src/security/execution-admission.js';
import { openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { claimExecutionAdmission, lookupExecutionAdmission, migrateExecutionAdmissionService, startExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { fetchExecutionAdmissionRecoveryAnchor, initializeExecutionAdmissionRecoveryAnchor, startExecutionAdmissionRecoveryAnchor } from '../src/security/execution-admission-recovery-anchor.js';
import { hybridKeygen } from '../src/security/pq.js';
import { bearerMatches, boundedBody, listenLocal, serverLimits, tlsOptions, trustRequest, trustResponse } from '../src/security/trust-service-io.js';
import { hash } from '../src/security/witness-v2.js';
import { localCert, port, seal, sha } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32')('requires exact anchor acknowledgement before activation, without reviving consumed admissions', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-anchored-'));
  let anchor: Awaited<ReturnType<typeof startExecutionAdmissionRecoveryAnchor>> | undefined;
  let admission: Awaited<ReturnType<typeof startExecutionAdmissionService>> | undefined;
  let relay: ReturnType<typeof createServer> | undefined;
  const close = async (server: typeof anchor) => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  try {
    const custody = join(dir, 'custody'), transportDir = join(dir, 'test-relay');
    mkdirSync(custody, { mode: 0o700 }); mkdirSync(transportDir, { mode: 0o700 });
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
    const open = () => openExecutionAdmissionV2({ ...legacy, db, migrationFloor, expectedMigrationDigest: migration.migrationDigest }, admissionKey.privateKey);
    let writer = open();
    const genesis = writer.decide(claim(1), undefined, true).receipt!;
    writer.close();
    const stale = join(dir, 'stale.db'); copyFileSync(db, stale);
    writer = open();
    for (let i = 2; i <= 10; i++) writer.decide(claim(i), undefined, true);
    writer.close();

    const anchorPort = await port(), anchorTls = localCert(custody), anchorFile = join(custody, 'anchor.json');
    const anchorDb = join(custody, 'anchor.db'), genesisReceiptFile = join(custody, 'genesis.json'), anchorKeyFile = join(custody, 'key.json');
    seal(genesisReceiptFile, genesis); seal(anchorKeyFile, anchorKey.privateKey);
    const pin = { anchorId: 'custodian', anchorPublicKey: anchorKey.publicKey, admission: roots, scopes: [scope], migrationFloor,
      genesis: { sequence: 2, digest: executionAdmissionReceiptDigest(genesis) }, migrationDigest: migration.migrationDigest };
    seal(anchorFile, { pin, db: anchorDb, signingKeyFile: anchorKeyFile, genesisReceiptFile, port: anchorPort, tls: anchorTls,
      submitTokenSha256: sha(anchorSubmitToken), readTokenSha256: sha(anchorReadToken) });
    initializeExecutionAdmissionRecoveryAnchor(anchorFile);
    anchor = await startExecutionAdmissionRecoveryAnchor(anchorFile);
    const trueRead = profile('anchor-real-read', anchorReadToken, anchorPort, anchorTls.certFile);
    const trueSubmit = profile('anchor-real-submit', anchorSubmitToken, anchorPort, anchorTls.certFile);
    const direct = join(dir, 'direct-anchor.json'); seal(direct, { pin, endpoint: trueRead });

    // A real TLS transport shim deliberately drops one confirmed response after independent SQLite commit.
    // The setup still uses actual signed receipts, distinct endpoint keys, actual anchor API and actual Admission HTTPS.
    const relayTls = localCert(transportDir), relayPort = await port();
    let dropNext = false;
    let onCommitted: (() => void) | undefined, unpause: (() => void) | undefined;
    relay = createServer({ ...serverLimits, ...tlsOptions(relayTls) }, async (req, res) => {
      try {
        const submit = req.url === '/v1/advance';
        if (!bearerMatches(req.headers.authorization, sha(submit ? anchorSubmitToken : anchorReadToken))) return trustResponse(res, 401, {});
        const body = await boundedBody(req, 65536);
        const remote = await trustRequest(submit ? trueSubmit : trueRead, req.url!, 65536, body);
        if (submit && dropNext) {
          dropNext = false;
          await new Promise<void>(resolve => { unpause = resolve; onCommitted?.(); });
          return res.destroy();
        }
        return trustResponse(res, 200, remote);
      } catch {
        if (!res.destroyed) return trustResponse(res, 503, {});
      }
    });
    await listenLocal(relay, relayPort);
    const readerProfile = join(dir, 'anchor-reader.json'), submitProfile = join(dir, 'anchor-submit.json');
    const read = profile('anchor-relay-read', anchorReadToken, relayPort, relayTls.certFile);
    const submit = profile('anchor-relay-submit', anchorSubmitToken, relayPort, relayTls.certFile);
    seal(readerProfile, { pin, endpoint: read });
    seal(submitProfile, { pin, endpoint: submit });
    const rc = { ...baseConfig, v2: { migrationReceiptFile, migrationDigest: migration.migrationDigest,
      recoveryAnchor: { readerProfile, submitProfile } } };
    seal(file, rc);
    seal(submitProfile, { pin: { ...pin, migrationDigest: 'a'.repeat(64) }, endpoint: submit });
    await expect(startExecutionAdmissionService(file)).rejects.toThrow('pins differ');
    seal(submitProfile, { pin, endpoint: submit });
    admission = await startExecutionAdmissionService(file);
    expect((await fetchExecutionAdmissionRecoveryAnchor(direct)).payload.floor.sequence).toBe(11); // bounded two-batch startup repair
    const writerFile = join(dir, 'writer.json'), observer = join(dir, 'reader.json');
    seal(writerFile, { endpoint: claimEndpoint, ...roots, migrationDigest: migration.migrationDigest });
    seal(observer, { endpoint: readEndpoint, ...roots, migrationDigest: migration.migrationDigest });

    await sleep(1100);
    const called = claim(11), concurrent = claim(12);
    const anchored = new Promise<void>(resolve => { onCommitted = resolve; });
    dropNext = true;
    const ambig = claimExecutionAdmission(writerFile, called).then(result => ({ result }), error => ({ error }));
    await anchored;
    await expect(claimExecutionAdmission(writerFile, concurrent)).rejects.toThrow();
    unpause?.();
    expect(await ambig).toHaveProperty('error');
    expect((await claimExecutionAdmission(writerFile, called)).disposition).toBe('historical');
    expect(await lookupExecutionAdmission(observer, executionAdmissionOwner(concurrent))).toBeUndefined();

    await close(anchor); anchor = undefined;
    expect((await claimExecutionAdmission(writerFile, called)).disposition).toBe('historical');
    await expect(claimExecutionAdmission(writerFile, concurrent)).rejects.toThrow();
    expect(await lookupExecutionAdmission(observer, executionAdmissionOwner(concurrent))).toBeUndefined();
    anchor = await startExecutionAdmissionRecoveryAnchor(anchorFile);
    await sleep(1100);
    const success = await claimExecutionAdmission(writerFile, concurrent);
    expect(success.disposition).toBe('new');
    expect((await fetchExecutionAdmissionRecoveryAnchor(direct)).payload.floor)
      .toEqual({ sequence: 13, digest: executionAdmissionReceiptDigest(success.receipt) });

    await close(admission); admission = undefined;
    copyFileSync(stale, db);
    await expect(startExecutionAdmissionService(file)).rejects.toThrow('not in verified history');
  } finally { await close(admission); await close(relay); await close(anchor); rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
