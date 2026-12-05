import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { exportDetachedAdmissionV2Segment, openDetachedAdmissionV2History } from '../src/security/execution-admission-v2-archive.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { activateExecutionAdmissionV2Archive, ADMISSION_SEGMENT_CAPACITY, migrateExecutionAdmissionV2, openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { executionAdmissionOwner, executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission } from '../src/security/execution-admission.js';
import { claimExecutionAdmission, lookupExecutionAdmission, startExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { ADMISSION_ANCHOR_BATCH, bindExecutionAdmissionRecoveryAnchor, initializeExecutionAdmissionRecoveryAnchor, startExecutionAdmissionRecoveryAnchor } from '../src/security/execution-admission-recovery-anchor.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';
import { cli, localCert, port, seal, sha } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32')('qualifies physically detached signed V2 history, recovers exact membership and cross-checks protected HTTPS startup',
  async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-v2-detached-'));
    const custody = join(dir, 'custody');
    mkdirSync(custody, { mode: 0o700 });
    let server: Awaited<ReturnType<typeof startExecutionAdmissionService>> | undefined;
    let anchorServer: Awaited<ReturnType<typeof startExecutionAdmissionRecoveryAnchor>> | undefined;
    let writer: ReturnType<typeof openExecutionAdmissionV2> | undefined;
    const stop = async () => {
      if (!server) return;
      const closing = server;
      server = undefined;
      closing.closeAllConnections();
      await new Promise<void>(resolve => closing.close(() => resolve()));
    };
    try {
      const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
      const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
        operation: 'inventory.lookup', protocol: 'connect' as const };
      const roots = { stream, publicKey: key.publicKey, witnessId: 'independent-dispatch' };
      const legacy = { db: join(dir, 'legacy.db'), roots, scopes: [scope] };
      const claim = (i: number) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
      initializeExecutionAdmission(legacy);
      const genesis = executionAdmissionTransaction(legacy, claim(0), undefined, key.privateKey).receipt!;
      const migrationFloor = { sequence: 1, digest: executionAdmissionReceiptDigest(genesis) };
      const db = join(dir, 'v2.db');
      const migration = migrateExecutionAdmissionV2({ ...legacy, db, migrationFloor }, legacy.db, key.privateKey);
      const config = { ...legacy, db, migrationFloor, expectedMigrationDigest: migration.migrationDigest };
      const firstClause = claim(1), middleClause = claim(ADMISSION_SEGMENT_CAPACITY + 1);
      const earlier = join(dir, 'one-segment.db');
      writer = openExecutionAdmissionV2(config, key.privateKey);
      const firstReceipt = writer.decide(firstClause, undefined, true).receipt!;
      for (let i = 2; i <= ADMISSION_SEGMENT_CAPACITY; i++) writer.decide(claim(i), undefined, true);
      writer.close(); writer = undefined;
      copyFileSync(db, earlier);
      expect(() => exportDetachedAdmissionV2Segment(config, 2, join(custody, 'not-sealed.json'))).toThrow('complete, sealed');
      writer = openExecutionAdmissionV2(config, key.privateKey);
      const middleReceipt = writer.decide(middleClause, undefined, true).receipt!;
      for (let i = ADMISSION_SEGMENT_CAPACITY + 2; i <= ADMISSION_SEGMENT_CAPACITY * 2; i++) writer.decide(claim(i), undefined, true);
      writer.close(); writer = undefined;

      const p1 = join(custody, 'segment-1.json'), p2 = join(custody, 'segment-2.json');
      const sourceBefore = createHash('sha256').update(readFileSync(db)).digest('hex');
      const a = exportDetachedAdmissionV2Segment(config, 1, p1), b = exportDetachedAdmissionV2Segment(config, 2, p2);
      expect(a).toMatchObject({ segment: 1, first: 2, last: 513 });
      expect(b).toMatchObject({ segment: 2, first: 514, last: 1025 });
      expect(createHash('sha256').update(readFileSync(db)).digest('hex')).toBe(sourceBefore);
      expect(() => exportDetachedAdmissionV2Segment(config, 1, p1)).toThrow('EEXIST');
      const opts = { roots, scopes: config.scopes, migrationFloor, expectedMigrationDigest: migration.migrationDigest };
      const pins = [{ file: p1, digest: a.digest }, { file: p2, digest: b.digest }];
      expect(() => openDetachedAdmissionV2History(opts, [pins[1]!, pins[0]!])).toThrow();
      expect(() => openDetachedAdmissionV2History(opts, [{ ...pins[0]!, digest: 'c'.repeat(64) }])).toThrow('digest mismatch');
      expect(() => openDetachedAdmissionV2History({ ...opts, expectedMigrationDigest: hash('other migration') }, pins)).toThrow();
      const primary = join(dir, 'primary-quiescent.db');
      renameSync(db, primary);
      for (let restart = 0; restart < 2; restart++) {
        const detached = openDetachedAdmissionV2History(opts, pins);
        expect(detached.range).toMatchObject({ segments: 2, first: 2, last: 1025, completeness: 'pinned-segments-only' });
        expect(detached.lookup(executionAdmissionOwner(firstClause))).toEqual({ status: 'VerifiedHistorical', receipt: firstReceipt });
        expect(detached.lookup(executionAdmissionOwner(middleClause))).toEqual({ status: 'VerifiedHistorical', receipt: middleReceipt });
        expect(detached.lookup({ ...executionAdmissionOwner(firstClause), tenant: 'different' })).toEqual({ status: 'OwnerMismatch' });
        expect(detached.lookup(executionAdmissionOwner(claim(2000)))).toEqual({ status: 'NotInPinnedSegments' });
        expect(detached).not.toHaveProperty('claim');
      }
      renameSync(primary, db);

      const migrationReceiptFile = join(dir, 'migration-receipt.json'), signingKeyFile = join(dir, 'key.json');
      seal(migrationReceiptFile, genesis); seal(signingKeyFile, key.privateKey);
      const servicePort = await port(), tls = localCert(dir), serviceFile = join(dir, 'service.json');
      const readToken = randomBytes(32).toString('base64url'), claimToken = randomBytes(32).toString('base64url');
      const endpoint = { port: servicePort, caFile: tls.certFile, tokenFile: join(dir, 'read-token') };
      const claimEndpoint = { ...endpoint, tokenFile: join(dir, 'claim-token') };
      writeFileSync(endpoint.tokenFile, readToken, { mode: 0o600 }); writeFileSync(claimEndpoint.tokenFile, claimToken, { mode: 0o600 });
      const base = { port: servicePort, tls, db, signingKeyFile, witnessId: roots.witnessId, stream, witnessKeyDigest: hash(key.publicKey),
        scopes: [scope], readTokenSha256: sha(readToken), claimTokenSha256: sha(claimToken) };
      const v2 = { migrationReceiptFile, migrationDigest: migration.migrationDigest, archivePins: pins };
      seal(serviceFile, { ...base, v2: { ...v2, archivePins: [{ ...pins[0]!, digest: 'd'.repeat(64) }] } });
      await expect(startExecutionAdmissionService(serviceFile)).rejects.toThrow('digest mismatch');
      seal(serviceFile, { ...base, db: earlier, v2 });
      await expect(startExecutionAdmissionService(serviceFile)).rejects.toThrow('does not match');
      seal(serviceFile, { ...base, v2 });
      const readerFile = join(dir, 'reader.json'), writerFile = join(dir, 'writer.json');
      seal(readerFile, { endpoint, ...roots, migrationDigest: migration.migrationDigest });
      seal(writerFile, { endpoint: claimEndpoint, ...roots, migrationDigest: migration.migrationDigest });
      const scopesFile = join(dir, 'scopes.json');
      seal(scopesFile, [scope]);
      expect(cli('pq', 'execution-admission', 'export-v2-segment', db, readerFile, scopesFile, migrationReceiptFile,
        '1', join(custody, 'segment-1-cli.json'), '--json')).toMatchObject({ ok: true, first: 2, last: 513, digest: a.digest });
      server = await startExecutionAdmissionService(serviceFile);
      expect(await lookupExecutionAdmission(readerFile, executionAdmissionOwner(firstClause), migrationFloor)).toEqual(firstReceipt);
      expect(await claimExecutionAdmission(writerFile, { ...middleClause, executionId: randomUUID() })).toEqual({
        receipt: middleReceipt, disposition: 'historical',
      });
      const newTail = claim(ADMISSION_SEGMENT_CAPACITY * 2 + 1);
      expect(await claimExecutionAdmission(writerFile, newTail)).toMatchObject({ disposition: 'new', receipt: { payload: { sequence: 1026 } } });
      await stop();
      server = await startExecutionAdmissionService(serviceFile);
      expect(await lookupExecutionAdmission(readerFile, executionAdmissionOwner(middleClause))).toEqual(middleReceipt);
      expect(await lookupExecutionAdmission(readerFile, executionAdmissionOwner(newTail))).toMatchObject({ payload: { sequence: 1026 } });
      const tailReceipt = (await lookupExecutionAdmission(readerFile, executionAdmissionOwner(newTail)))!;
      const retainedFloor = { sequence: tailReceipt.payload.sequence, digest: executionAdmissionReceiptDigest(tailReceipt) };
      const successor = join(dir, 'successor.db'), retainedReceiptFile = join(custody, 'terminal.json');
      seal(retainedReceiptFile, tailReceipt);
      const cutover = { ...config, archivePins: pins, retainedFloor };
      expect(() => activateExecutionAdmissionV2Archive(cutover, successor)).toThrow(/locked/i);
      await stop();
      expect(() => activateExecutionAdmissionV2Archive({ ...cutover, retainedFloor: {
        sequence: middleReceipt.payload.sequence, digest: executionAdmissionReceiptDigest(middleReceipt),
      } }, successor)).toThrow('exact sealed prefix');
      const pinsFile = join(custody, 'pins.json');
      seal(pinsFile, pins);
      const command = ['pq', 'execution-admission', 'activate-v2-archive', db, readerFile, scopesFile,
        migrationReceiptFile, retainedReceiptFile, pinsFile, successor];
      const preConfirmation = readFileSync(db);
      expect(() => cli(...command, '--json')).toThrow('ExecutionAdmissionFreezeConfirmationRequired');
      expect(existsSync(successor)).toBe(false);
      expect(readFileSync(db)).toEqual(preConfirmation);
      // Only the child process is instrumented: it runs the real CLI and terminates
      // at the actual filesystem publication call, after the source freeze commits.
      const interrupt = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
        const original=fs.linkSync;
        fs.linkSync=(from,to)=>{
          if(to!==process.env.SIGILRAIL_TEST_DESTINATION) return original(from,to);
          if(process.env.SIGILRAIL_TEST_CRASH_PHASE==='after-link') original(from,to);
          process.kill(process.pid,'SIGKILL');
        };
        syncBuiltinESMExports();`;
      const crashAt = (phase: string) => {
        const killed = spawnSync(process.execPath, ['--import', 'tsx',
          '--import', 'data:text/javascript,' + encodeURIComponent(interrupt),
          'src/cli.ts', ...command, '--confirm-freeze', '--json'], {
          env: { ...process.env, SIGILRAIL_TEST_DESTINATION: successor, SIGILRAIL_TEST_CRASH_PHASE: phase },
          encoding: 'utf8', timeout: 60_000,
        });
        expect(killed.signal, killed.stderr).toBe('SIGKILL');
      };
      crashAt('before-link');
      expect(existsSync(successor)).toBe(false);
      const stageName = readdirSync(dir).find(x => x.startsWith('.admission-rotation-'))!;
      expect(() => openExecutionAdmissionV2({ ...cutover, db: join(dir, stageName, 'admission.sqlite') }, key.privateKey))
        .toThrow('not at its authorized destination');
      expect(() => openExecutionAdmissionV2(config, key.privateKey)).toThrow('permanently frozen');
      expect(() => activateExecutionAdmissionV2Archive(cutover, join(dir, 'wrong-after-crash.db'))).toThrow('exact recorded rotation');
      crashAt('after-link');
      expect(existsSync(successor)).toBe(true);
      expect(() => openExecutionAdmissionV2({ ...cutover, db: successor }, key.privateKey)).toThrow('private regular file');
      const published = { ok: true, sourceFrozen: true, ...retainedFloor, detachedThrough: 1025 };
      expect(cli(...command, '--confirm-freeze', '--json')).toEqual(published);
      const successorBytes = readFileSync(successor);
      expect(cli(...command, '--confirm-freeze', '--json')).toEqual(published);
      expect(readFileSync(successor)).toEqual(successorBytes);
      const unmounted = join(dir, 'published-successor-offline.db');
      renameSync(successor, unmounted);
      expect(() => activateExecutionAdmissionV2Archive(cutover, successor)).toThrow('Published admission successor is missing');
      expect(existsSync(successor)).toBe(false);
      renameSync(unmounted, successor);
      expect(() => openExecutionAdmissionV2(config, key.privateKey)).toThrow('permanently frozen');
      expect(() => activateExecutionAdmissionV2Archive(cutover, join(dir, 'another.db'))).toThrow('unfrozen');
      const sqlite = new (loadSqlite()!.DatabaseSync)(successor, { readOnly: true });
      try {
        expect(sqlite.prepare('SELECT seq FROM admission_records ORDER BY seq').all()).toEqual([{ seq: 1 }, { seq: 1026 }]);
        expect(sqlite.prepare('SELECT segment FROM admission_seals').all()).toEqual([]);
      } finally { sqlite.close(); }
      expect(() => openExecutionAdmissionV2({ ...config, db: successor, retainedFloor }, key.privateKey)).toThrow('content pins');
      seal(serviceFile, { ...base, db: successor, v2, retainedReceiptFile });
      renameSync(p1, p1 + '.offline');
      await expect(startExecutionAdmissionService(serviceFile)).rejects.toThrow();
      renameSync(p1 + '.offline', p1);
      server = await startExecutionAdmissionService(serviceFile);
      expect(await lookupExecutionAdmission(readerFile, executionAdmissionOwner(firstClause))).toEqual(firstReceipt);
      expect(await claimExecutionAdmission(writerFile, { ...middleClause, executionId: randomUUID() })).toEqual({
        receipt: middleReceipt, disposition: 'historical',
      });
      const successorTail = claim(ADMISSION_SEGMENT_CAPACITY * 2 + 2);
      expect(await claimExecutionAdmission(writerFile, successorTail)).toMatchObject({ disposition: 'new', receipt: { payload: { sequence: 1027 } } });
      await stop();
      server = await startExecutionAdmissionService(serviceFile);
      expect(await lookupExecutionAdmission(readerFile, executionAdmissionOwner(successorTail))).toMatchObject({ payload: { sequence: 1027 } });
      await stop();

      // Bootstrap the independent custodian from the exact V2 genesis. The operator advances real
      // signed receipts reconstructed from both detached files and the active SQLite tail.
      const anchorKey = hybridKeygen('ml-dsa-65', 'native'), anchorDir = join(custody, 'independent');
      mkdirSync(anchorDir, { mode: 0o700 });
      const anchorPort = await port(), anchorTls = localCert(anchorDir);
      const genesisPath = join(anchorDir, 'genesis.json'), keyPath = join(anchorDir, 'key.json');
      seal(genesisPath, firstReceipt); seal(keyPath, anchorKey.privateKey);
      const anchorConfig = join(anchorDir, 'anchor.json');
      const pin = { anchorId: 'independent-recovery', anchorPublicKey: anchorKey.publicKey, admission: roots,
        scopes: [scope], migrationFloor, migrationDigest: migration.migrationDigest,
        genesis: { sequence: 2, digest: executionAdmissionReceiptDigest(firstReceipt) } };
      const aRead = randomBytes(32).toString('base64url'), aWrite = randomBytes(32).toString('base64url');
      seal(anchorConfig, { pin, db: join(anchorDir, 'anchor.db'), signingKeyFile: keyPath, genesisReceiptFile: genesisPath,
        port: anchorPort, tls: anchorTls, readTokenSha256: sha(aRead), submitTokenSha256: sha(aWrite) });
      initializeExecutionAdmissionRecoveryAnchor(anchorConfig);
      anchorServer = await startExecutionAdmissionRecoveryAnchor(anchorConfig);
      const anchorProfile = (role: string, credential: string) => {
        const profile = join(dir, 'anchor-' + role + '.json'), tokenFile = join(dir, 'anchor-' + role + '-token');
        writeFileSync(tokenFile, credential, { mode: 0o600 });
        seal(profile, { pin, endpoint: { port: anchorPort, caFile: anchorTls.certFile, tokenFile } });
        return profile;
      };
      const readerProfile = anchorProfile('read', aRead), submitProfile = anchorProfile('write', aWrite);
      const successorConfig = { ...config, db: successor, archivePins: pins, retainedFloor };
      const anchorClient = bindExecutionAdmissionRecoveryAnchor(readerProfile, submitProfile, successorConfig, servicePort);
      writer = openExecutionAdmissionV2(successorConfig, key.privateKey);
      let head = anchorClient.genesis;
      for (let batch = 0; head.sequence < 1026; batch++) {
        const { receipts } = writer.recoveryHistory(head, ADMISSION_ANCHOR_BATCH);
        expect(receipts.length).toBeGreaterThan(0);
        const { payload } = await anchorClient.advance(head, receipts);
        expect(payload.floor.sequence).toBe(head.sequence + receipts.length);
        head = payload.floor;
        if (batch % 4 === 3) await sleep(1050);
      }
      expect(head).toEqual(retainedFloor);
      expect(writer.recoveryHistory(head, 1).head.sequence).toBe(1027);
      writer.close(); writer = undefined;
      const staleSuccessor = join(dir, 'before-independent-activation.db');
      copyFileSync(successor, staleSuccessor);
      const anchoredService = { ...base, db: successor, retainedReceiptFile, v2: { ...v2,
        recoveryAnchor: { readerProfile, submitProfile } } };
      seal(serviceFile, anchoredService);
      server = await startExecutionAdmissionService(serviceFile);
      expect((await anchorClient.head()).payload.floor.sequence).toBe(1027); // bounded catch-up at startup
      expect(await claimExecutionAdmission(writerFile, { ...middleClause, executionId: randomUUID() }))
        .toEqual({ receipt: middleReceipt, disposition: 'historical' });
      await expect(claimExecutionAdmission(writerFile, { ...middleClause, requestDigest: hash('different') })).rejects.toThrow();
      expect((await anchorClient.head()).payload.floor.sequence).toBe(1027);
      const strict = await claimExecutionAdmission(writerFile, claim(ADMISSION_SEGMENT_CAPACITY * 2 + 3));
      expect(strict.disposition).toBe('new');
      expect((await anchorClient.head()).payload.floor).toEqual({ sequence: 1028, digest: executionAdmissionReceiptDigest(strict.receipt) });
      await stop();
      // The reverted active SQLite copy is structurally valid but behind the surviving independent anchor.
      copyFileSync(staleSuccessor, successor);
      await expect(startExecutionAdmissionService(serviceFile)).rejects.toThrow('not in verified history');
    } finally {
      writer?.close();
      await stop();
      if (anchorServer) {
        const closing = anchorServer;
        closing.closeAllConnections();
        await new Promise<void>(resolve => closing.close(() => resolve()));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000); // Includes a rate-limited independently persisted replay of two full physical segments.
