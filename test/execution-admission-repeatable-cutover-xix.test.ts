import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { claimExecutionAdmission, startExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { activateExecutionAdmissionV2Archive, ADMISSION_SEGMENT_CAPACITY, inspectExecutionAdmissionV2Generation, migrateExecutionAdmissionV2, openExecutionAdmissionV2, verifyExecutionAdmissionV2Generation } from '../src/security/execution-admission-v2.js';
import { exportDetachedAdmissionV2Segment } from '../src/security/execution-admission-v2-archive.js';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission, type ExecutionAdmissionReceipt } from '../src/security/execution-admission.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';
import { cli, localCert, port, seal, sha } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32')('rotates through three physical databases without reactivating historical operations', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-v2-generations-'));
  let writer: ReturnType<typeof openExecutionAdmissionV2> | undefined;
  let realServer: Awaited<ReturnType<typeof startExecutionAdmissionService>> | undefined;
  const close = () => { writer?.close(); writer = undefined; };
  const stop = async () => {
    if (!realServer) return;
    const closing = realServer;
    realServer = undefined;
    closing.closeAllConnections();
    await new Promise<void>(resolve => closing.close(() => resolve()));
  };
  try {
    const custody = join(dir, 'custody');
    mkdirSync(custody, { mode: 0o700 });
    const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const roots = { stream, publicKey: key.publicKey, witnessId: 'independent-dispatch' };
    const old = { db: join(dir, 'v1.db'), roots, scopes: [scope] };
    const claim = (i: number) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
    const floor = (receipt: ExecutionAdmissionReceipt) => ({ sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) });
    initializeExecutionAdmission(old);
    const legacy = executionAdmissionTransaction(old, claim(0), undefined, key.privateKey).receipt!;
    const migrationFloor = floor(legacy);
    const first = { ...old, db: join(dir, 'first.db'), migrationFloor };
    const migration = migrateExecutionAdmissionV2(first, old.db, key.privateKey);
    const base = { ...first, expectedMigrationDigest: migration.migrationDigest };
    const earliest = claim(1), hotKey = claim(ADMISSION_SEGMENT_CAPACITY + 1);
    writer = openExecutionAdmissionV2(base, key.privateKey);
    const earlier = writer.decide(earliest, undefined, true).receipt!;
    let terminalA = earlier;
    for (let i=2;i<=ADMISSION_SEGMENT_CAPACITY;i++) terminalA = writer.decide(claim(i), undefined, true).receipt!;
    close();
    const file1 = join(custody, 'segment-1.json'), file2 = join(custody, 'segment-2.json');
    const pin1 = { file: file1, digest: exportDetachedAdmissionV2Segment(base, 1, file1).digest };
    const generation2 = { ...base, db: join(dir, 'second.db'), archivePins: [pin1], retainedFloor: floor(terminalA) };
    expect(activateExecutionAdmissionV2Archive({ ...base, archivePins: [pin1], retainedFloor: floor(terminalA) }, generation2.db))
      .toMatchObject({ sequence: 513, detachedThrough: 513 });
    const catalog2 = inspectExecutionAdmissionV2Generation(generation2);
    expect(catalog2).toMatchObject({ status: 'Observed', catalog: { generation: 1, predecessorRotation: null,
      cutoverEndpoint: floor(terminalA), archives: [{ contentDigest: pin1.digest }] }, verifiedHead: floor(terminalA) });
    expect(verifyExecutionAdmissionV2Generation(generation2, catalog2.catalogDigest).status).toBe('MatchedExternalPin');
    writer = openExecutionAdmissionV2(generation2, key.privateKey);
    const secondReceipt = writer.decide(hotKey, undefined, true).receipt!;
    let terminalB = secondReceipt;
    for (let i=ADMISSION_SEGMENT_CAPACITY+2;i<=ADMISSION_SEGMENT_CAPACITY*2;i++) terminalB = writer.decide(claim(i), undefined, true).receipt!;
    close();
    expect(() => activateExecutionAdmissionV2Archive({ ...generation2, retainedFloor: floor(terminalB) }, join(dir, 'bad.db')))
      .toThrow('extend its exact sealed archive prefix');

    const tls = localCert(dir), servicePort = await port(), read = randomBytes(32).toString('base64url'), write = randomBytes(32).toString('base64url');
    const readerToken = join(dir, 'reader-token'), writerToken = join(dir, 'writer-token');
    writeFileSync(readerToken, read, { mode: 0o600 }); writeFileSync(writerToken, write, { mode: 0o600 });
    const reader = join(dir, 'reader.json'), claimProfile = join(dir, 'writer.json'), scopes = join(dir, 'scopes.json');
    const pinProfile = { ...roots, migrationDigest: migration.migrationDigest };
    seal(reader, { ...pinProfile, endpoint: { port: servicePort, caFile: tls.certFile, tokenFile: readerToken } });
    seal(claimProfile, { ...pinProfile, endpoint: { port: servicePort, caFile: tls.certFile, tokenFile: writerToken } });
    seal(scopes, [scope]);
    const migrationReceiptFile = join(dir, 'migration.json'), retainedReceiptFile = join(custody, 'retained.json');
    const firstPins = join(custody, 'first-pins.json'), bothPins = join(custody, 'second-pins.json');
    seal(migrationReceiptFile, legacy); seal(retainedReceiptFile, terminalB); seal(firstPins, [pin1]);
    const pin2 = cli('pq', 'execution-admission', 'export-v2-segment', generation2.db, reader, scopes, migrationReceiptFile,
      '2', file2, '--archive-pins', firstPins, '--retained-receipt', retainedReceiptFile, '--json');
    expect(pin2).toMatchObject({ ok: true, first: 514, last: 1025 });
    const archivePins = [pin1, { file: file2, digest: pin2.digest }];
    seal(bothPins, archivePins);
    const generation3 = { ...generation2, db: join(dir, 'third.db'), archivePins, retainedFloor: floor(terminalB) };
    const command = ['pq', 'execution-admission', 'activate-v2-archive', generation2.db, reader, scopes, migrationReceiptFile,
      retainedReceiptFile, bothPins, generation3.db, '--confirm-freeze', '--json'];
    renameSync(file1, file1 + '.missing');
    expect(() => activateExecutionAdmissionV2Archive({ ...generation2, retainedFloor: floor(terminalB), archivePins }, generation3.db))
      .toThrow();
    renameSync(file1 + '.missing', file1);
    writer = openExecutionAdmissionV2(generation2, key.privateKey);
    expect(writer.status().sequence).toBe(1025);
    close();
    expect(cli(...command)).toMatchObject({ ok: true, sequence: 1025, detachedThrough: 1025 });
    expect(cli(...command)).toMatchObject({ ok: true, sequence: 1025, detachedThrough: 1025 });
    expect(() => openExecutionAdmissionV2(base, key.privateKey)).toThrow('permanently frozen');
    expect(() => openExecutionAdmissionV2(generation2, key.privateKey)).toThrow('permanently frozen');
    expect(() => openExecutionAdmissionV2({ ...generation3, archivePins: [pin1] }, key.privateKey)).toThrow('original archive content pins');
    const catalog3 = inspectExecutionAdmissionV2Generation(generation3);
    expect(catalog3).toMatchObject({ status: 'Observed', catalog: { generation: 2,
      predecessorRotation: catalog2.catalog.rotation, predecessorArchiveDigests: [pin1.digest],
      cutoverEndpoint: floor(terminalB), archives: [{ contentDigest: pin1.digest }, { contentDigest: pin2.digest }] },
      verifiedHead: floor(terminalB) });
    expect(() => verifyExecutionAdmissionV2Generation(generation3, catalog2.catalogDigest)).toThrow('catalog pin mismatch');
    expect(() => inspectExecutionAdmissionV2Generation(generation2)).toThrow('path-bound successor');
    expect(() => inspectExecutionAdmissionV2Generation({ ...generation3, retainedFloor: floor(terminalA) }))
      .toThrow('at or after cutover');
    expect(() => inspectExecutionAdmissionV2Generation({ ...generation3, archivePins: [pin1] })).toThrow('original archive content pins');
    const signingKeyFile = join(dir, 'key.json'), service = join(dir, 'service.json');
    seal(signingKeyFile, key.privateKey);
    seal(service, { port: servicePort, tls, db: generation3.db, signingKeyFile, stream, witnessId: roots.witnessId,
      scopes: [scope], witnessKeyDigest: hash(key.publicKey), retainedReceiptFile,
      claimTokenSha256: sha(write), readTokenSha256: sha(read),
      v2: { migrationReceiptFile, migrationDigest: migration.migrationDigest, archivePins } });
    realServer = await startExecutionAdmissionService(service);
    expect(await claimExecutionAdmission(claimProfile, { ...earliest, executionId: randomUUID() }))
      .toEqual({ receipt: earlier, disposition: 'historical' });
    expect(await claimExecutionAdmission(claimProfile, { ...hotKey, executionId: randomUUID() }))
      .toEqual({ receipt: secondReceipt, disposition: 'historical' });
    await expect(claimExecutionAdmission(claimProfile, { ...earliest, requestDigest: hash('other') })).rejects.toThrow();
    expect(await claimExecutionAdmission(claimProfile, claim(ADMISSION_SEGMENT_CAPACITY*2+1)))
      .toMatchObject({ disposition: 'new', receipt: { payload: { sequence: 1026 } } });
    await stop();
    expect(verifyExecutionAdmissionV2Generation(generation3, catalog3.catalogDigest)).toMatchObject({
      status: 'MatchedExternalPin', catalog: catalog3.catalog, verifiedHead: { sequence: 1026 },
    });
    realServer = await startExecutionAdmissionService(service);
    expect((await claimExecutionAdmission(claimProfile, { ...earliest, executionId: randomUUID() })).disposition).toBe('historical');
  } finally {
    close();
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
