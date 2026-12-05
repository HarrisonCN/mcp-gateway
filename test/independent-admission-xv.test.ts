import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, type ExecutionAdmissionScope } from '../src/security/execution-admission.js';
import { openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { fetchExecutionAdmissionRecoveryAnchor } from '../src/security/execution-admission-recovery-anchor.js';
import { Gateway } from '../src/gateway/index.js';
import { WorkloadExecutionJournal } from '../src/security/workload-execution-journal.js';
import { hybridKeygen, hybridSign } from '../src/security/pq.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../src/security/workload-proof.js';
import { ExecutionWitnessSignerTrust } from '../src/security/execution-witness-signer-trust.js';
import { fetchExecutionWitnessHead, submitExecutionWitnessCheckpointObject } from '../src/security/execution-witness-service.js';
import { normalizeTrustSnapshot } from '../src/security/trust-store.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';
import { reportStrictMeasurement, scheduleStrictRequests, startStrictMeasurement, type StrictTiming } from './helpers/strict-workload-benchmark.js';

let deployed: Awaited<ReturnType<typeof deployment>> | undefined;
const children: ChildProcess[] = [];
let embeddedGateway: Gateway | undefined;
afterEach(async () => {
  await embeddedGateway?.stop();
  embeddedGateway = undefined;
  await Promise.all(children.splice(0).map(stop));
  await deployed?.close();
  deployed = undefined;
});

async function until<T>(fn: () => Promise<T>, want: (got: T) => boolean, timeout = 12000) {
  const end = performance.now() + timeout;
  do {
    const got = await fn().catch(() => undefined);
    if (got !== undefined && want(got)) return got;
    await sleep(100);
  } while (performance.now() < end);
  throw new Error('Did not observe expected runtime state');
}

describe.skipIf(process.platform === 'win32')('Phase XV independent execution continuity', () => {
  const modes = ['restart-after-SIGKILL', 'live-recovery', 'v2-capacity-boundary'] as const;
  const cases: ReadonlyArray<(typeof modes)[number] | 'strict-benchmark' | 'strict-anchored-concurrent'> = [
    ...modes, ...(process.env.SIGILRAIL_STRICT_BENCH === '1' ? ['strict-benchmark' as const] : []),
    ...(process.env.SIGILRAIL_ANCHORED_BENCH === '1' ? ['strict-anchored-concurrent' as const] : []),
  ];
  it.each(cases)('never repeats a non-idempotent GraphQL mutation during %s', async mode => {
    const anchoredBenchmark = mode === 'strict-anchored-concurrent';
    const benchmark = mode === 'strict-benchmark' || anchoredBenchmark;
    const f = deployed = await deployment();
    const scope = { tenant: 'team', subject: 'inventory-worker', purpose: 'workload-identity' };
    const target = { ...f.target, ...scope };
    const auditScope = { tenant: null, subject: 'journal-signer', purpose: 'audit-signer' };
    const auditTarget = { ...auditScope, keyId: 'audit-key', keyVersion: 1 };
    const auditKey = hybridKeygen('ml-dsa-65', 'native');
    const acfg = { ...f.acfg, operators: f.acfg.operators.map(o => o.id === 'register2' ? { ...o, scope: auditScope } :
      o.id === 'anchor' ? { ...o, role: 'lifecycle', scope: auditScope } : o.scope ? { ...o, scope } : o),
      independentWitness: { roots: f.roots, endpoint: f.endpoints.wsubmit } };
    seal(f.ac, acfg);
    cli('pq', 'authority', 'migrate', f.ac, '--commit', '--json');
    cli('pq', 'witness', 'init', f.wc, '--json');
    await f.start('witness');
    await f.start('authority');
    const current = async (revision: number) => until(async () =>
      verifyPublication((await f.call('read', '/v2/current')).publication, f.roots),
      result => result.receipt.payload.revision === revision);
    const transition = (role: string, operation: Record<string, unknown>) => f.call(role, '/v1/transition', operation)
      .catch(cause => { throw new Error('Witnessed transition refused: ' + operation.operationId, { cause }); });
    const terminal = await current(1);
    const reg = await transition('register', { ...f.register(terminal.receipt.payload.snapshotDigest), target });
    const act = await transition('lifecycle', { action: 'activate', operationId: 'act', expectedRevision: reg.revision,
      expectedSnapshotDigest: reg.snapshotDigest, target });
    expect(act.revision).toBe(3);
    const auditReg = await transition('register2', { ...f.register(act.snapshotDigest), operationId: 'reg-audit',
      expectedRevision: act.revision, target: auditTarget, publicKey: auditKey.publicKey });
    const auditActive = await transition('anchor', { action: 'activate', operationId: 'activate-audit',
      expectedRevision: auditReg.revision, expectedSnapshotDigest: auditReg.snapshotDigest, target: auditTarget });
    expect(auditActive.revision).toBe(5);
    const signedTrust = await current(5);
    const keyFile = join(f.directory('audit-signer'), 'key.json');
    seal(keyFile, auditKey.privateKey);

    const upstream = spawn(process.execPath, ['examples/connect-runtime-adapter/adapter.mjs'], {
      env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    children.push(upstream);
    const output = createInterface({ input: upstream.stdout! });
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      output.once('line', line => resolve(JSON.parse(line).port));
      upstream.once('error', reject);
      upstream.once('exit', code => reject(new Error('sidecar exited: ' + code)));
    });
    let calls = 0;
    output.on('line', line => { if (JSON.parse(line).event === 'lookup') calls++; });
    const dir = f.directory('runtime'), file = join(dir, 'settings.json'), config = join(dir, 'gateway.json');
    const evidenceFile = join(dir, 'workload-evidence.sqlite');
    const gatewayPort = await port(), base = 'http://127.0.0.1:' + gatewayPort, upstreamOrigin = 'http://127.0.0.1:' + upstreamPort;
    const dns = 'example.Inventory', rpc = 'Lookup';
    const effectsFile = join(dir, 'external-effects');
    writeFileSync(effectsFile, '');
    const graphql = spawn(process.execPath, ['test/fixtures/workload-graphql.mjs'], {
      env: { ...process.env, XV_TEST_EFFECTS_FILE: effectsFile }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    children.push(graphql);
    let graphqlCalls = 0;
    graphql.on('message', (message: { received?: boolean }) => { if (message.received) graphqlCalls++; });
    const graphqlPort = await new Promise<number>((resolve, reject) => {
      graphql.once('message', (message: { port: number }) => resolve(message.port));
      graphql.once('error', reject);
      graphql.once('exit', code => reject(new Error('GraphQL fixture exited: ' + code)));
    });
    const graphqlTarget = 'http://127.0.0.1:' + graphqlPort + '/graphql';
    const document = 'mutation Stock($resource: InventoryResource!) { stock(resource: $resource) { sku available } }';
    const structured = { resource: { catalog: 'private', item: { sku: 'demo' } } };
    const exactArgumentsDigest = workloadArgumentsDigest(structured);
    const identity = { tenant: scope.tenant, subject: scope.subject, keyId: target.keyId, keyVersion: 1 };

    seal(file, { roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread, floorDb: join(dir, 'floor.sqlite'),
      initialPin: { revision: 5, receiptDigest: hash(signedTrust.receipt) }, maxAgeMs: 4000, bindings: [],
      auditSigner: { subject: auditScope.subject, keyId: auditTarget.keyId, keyVersion: 1, keyFile },
      workloadIdentity: { audience: 'inventory-gateway:instance-one', bindings: [
        { id: 'inventory-worker', tenant: scope.tenant, subject: scope.subject, keyId: target.keyId, keyVersion: 1,
          upstream: 'inventory', operation: 'lookup', service: dns, method: rpc, resource: { argument: 'sku', value: 'demo' }, target: upstreamOrigin + '/' + dns + '/' + rpc },
        { ...identity, id: 'stock-graphql', format: 2, protocol: 'graphql', capabilityVersion: 1,
          upstream: 'stock', operation: 'read', resource: { exactArgumentsDigest }, target: graphqlTarget, documentDigest: hash(document) },
        { ...identity, id: 'inventory-connect-v2', format: 2, protocol: 'connect', capabilityVersion: 1,
          upstream: 'inventory', operation: 'lookup', service: dns, method: rpc,
          resource: { exactArgumentsDigest: workloadArgumentsDigest({ sku: 'demo' }) }, target: upstreamOrigin + '/' + dns + '/' + rpc },
        { id: 'mismatched-destination', tenant: scope.tenant, subject: scope.subject, keyId: target.keyId, keyVersion: 1,
          upstream: 'inventory', operation: 'lookup', service: dns, method: rpc, resource: { argument: 'sku', value: 'demo' }, target: upstreamOrigin + '/another-service/Lookup' },
      ] } });
    expect(cli('pq', 'trust', 'init-runtime', file, '--json')).toMatchObject({ ok: true, revision: 5 });
    const adminKey = randomBytes(32).toString('hex');
    seal(config, { version: 13, port: gatewayPort, host: '127.0.0.1', logLevel: 'error', servers: [],
      auth: { strategy: 'api-key', apiKeys: [adminKey] }, runtimeTrust: { settingsFile: file, workloadEvidenceFile: evidenceFile },
      features: { apiUpstreams: [{ id: 'inventory', kind: 'grpc', url: upstreamOrigin, destinationPolicy: 'loopback-only', timeoutMs: 2000,
        methods: [{ name: 'lookup', service: dns, method: rpc }] },
        { id: 'stock', kind: 'graphql', url: graphqlTarget, destinationPolicy: 'loopback-only', timeoutMs: 9500,
          operations: [{ name: 'read', document }] },
      ] } });

    const route = '/api/v1/workload/api-upstreams';
    const post = (path: string, value: unknown) => fetch(base + route + path, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
    const make = async (workload: string, value: unknown, operationId?: string) => {
      const issued = await until(() => post('/challenge', { workload, operationId, argumentsDigest: workloadArgumentsDigest(value) }), r => r.ok);
      const challenge = await issued.json() as Parameters<typeof workloadProofBytes>[0];
      return () => post('/call', { nonce: challenge.nonce, arguments: value,
        signature: hybridSign(f.regKey.privateKey, workloadProofBytes(challenge), 'native') });
    };
    const startGateway = async () => {
      embeddedGateway = new Gateway(await loadConfig(config));
      await embeddedGateway.start();
    };
    await startGateway();
    const args = { sku: 'demo' };
    await sleep(1100); // Eligibility includes the configured clock-skew margin after activation.
    expect((await (await make('inventory-connect-v2', args))()).status).toBe(200);
    await until(async () => calls, n => n === 1);
    const journal = new WorkloadExecutionJournal(evidenceFile);
    const bundle = journal.exportLocal();
    expect(bundle.checkpoints).toHaveLength(1);
    await embeddedGateway!.stop();
    embeddedGateway = undefined;

    const wdir = f.directory('continuous-audit-witness'), wport = await port(), tls = localCert(wdir);
    const [signingKeyFile, auditSnapshotFile, witnessConfig, dynamicSettings, writerToken, readerToken, writer, reader] =
      ['witness-key', 'signer-snapshot', 'witness-config', 'trust-settings', 'writer-token', 'reader-token', 'writer', 'reader'].map(n => join(wdir,n));
    const witnessKey = hybridKeygen('ml-dsa-65', 'native');
    const auditSnapshot = normalizeTrustSnapshot({ ...signedTrust.candidate.snapshot,
      keys: signedTrust.candidate.snapshot.keys.filter(k => k.purpose === 'audit-signer') });
    const wscope = { stream: bundle.stream, instance: bundle.stream, tenant: null, domain: f.roots.domain, subject: auditScope.subject };
    seal(dynamicSettings!, { roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread,
      floorDb: join(wdir, 'trust-floor.sqlite'), initialPin: { revision: 5, receiptDigest: hash(signedTrust.receipt) },
      maxAgeMs: 4000, auditWitnessOnly: true, bindings: [] });
    cli('pq', 'trust', 'init-runtime', dynamicSettings!, '--json');
    const provider = new ExecutionWitnessSignerTrust(dynamicSettings!, wscope, witnessKey.publicKey);
    const roots = { witnessId: 'independent-dynamic-execution', signerTrustDigest: hash(auditSnapshot), publicKey: witnessKey.publicKey,
      signerAuthorityDigest: provider.trustRootDigest, scope: wscope };
    const submitSecret = randomBytes(32).toString('base64url'), readSecret = randomBytes(32).toString('base64url');
    writeFileSync(writerToken!, submitSecret, { mode: 0o600 });
    writeFileSync(readerToken!, readSecret, { mode: 0o600 });
    seal(signingKeyFile!, witnessKey.privateKey);
    seal(auditSnapshotFile!, auditSnapshot);
    seal(witnessConfig!, { port: wport, tls, db: join(wdir, 'witness.sqlite'), signingKeyFile, auditSnapshotFile,
      witnessId: roots.witnessId, scope: wscope, signerTrustDigest: roots.signerTrustDigest, witnessKeyDigest: hash(witnessKey.publicKey),
      submitTokenSha256: sha(submitSecret), readTokenSha256: sha(readSecret),
      auditSignerRuntimeSettingsFile: dynamicSettings, auditSignerAuthorityDigest: roots.signerAuthorityDigest });
    seal(writer!, { ...roots, endpoint: { port: wport, caFile: tls.certFile, tokenFile: writerToken } });
    seal(reader!, { ...roots, endpoint: { port: wport, caFile: tls.certFile, tokenFile: readerToken } });
    cli('pq', 'execution-witness', 'init', witnessConfig!, '--json');
    async function startWitness() {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-witness', 'start', witnessConfig!, '--json']);
      children.push(child);
      await new Promise<void>((resolve, reject) => {
        const output = createInterface({ input: child.stdout! });
        output.once('line', line => JSON.parse(line).ok ? resolve() : reject(new Error('Witness refused startup')));
        child.once('error', reject);
        child.once('exit', code => reject(new Error('Witness exited: ' + code)));
      });
      return child;
    }

    await startWitness();
    const genesis = await until(() => submitExecutionWitnessCheckpointObject(writer!, bundle.checkpoints[0]!), r => r.payload.format === 2);
    expect(genesis.payload.sequence).toBe(3);
    const ad = f.directory('independent-operation-admission'), adPort = await port(), adTls = localCert(ad);
    const adKey = hybridKeygen('ml-dsa-65', 'native'), adId = 'operations-continuity';
    const [adKeyFile, adConfig, adWriterToken, adReaderToken, adWriter, adReader] =
      ['service-key','service-config','writer-token','reader-token','writer-config','reader-config'].map(n => join(ad,n));
    const adWriteSecret = randomBytes(32).toString('base64url'), adReadSecret = randomBytes(32).toString('base64url');
    writeFileSync(adWriterToken!, adWriteSecret, { mode: 0o600 });
    writeFileSync(adReaderToken!, adReadSecret, { mode: 0o600 });
    seal(adKeyFile!, adKey.privateKey);
    const common = { stream: bundle.stream, domain: f.roots.domain, tenant: scope.tenant, subject: scope.subject };
    const scopes: ExecutionAdmissionScope[] = [
      { ...common, workload: 'inventory-connect-v2', operation: 'inventory.lookup', protocol: 'connect' },
      { ...common, workload: 'stock-graphql', operation: 'stock.read', protocol: 'graphql' }];
    const adProvision = { port: adPort, tls: adTls, db: join(ad, 'admission.sqlite'), signingKeyFile: adKeyFile,
      witnessId: adId, stream: bundle.stream, witnessKeyDigest: hash(adKey.publicKey), scopes,
      claimTokenSha256: sha(adWriteSecret), readTokenSha256: sha(adReadSecret) };
    seal(adConfig!, adProvision);
    const admissionRoots = { witnessId: adId, stream: bundle.stream, publicKey: adKey.publicKey };
    seal(adWriter!, { ...admissionRoots, endpoint: { port: adPort, caFile: adTls.certFile, tokenFile: adWriterToken } });
    seal(adReader!, { ...admissionRoots, endpoint: { port: adPort, caFile: adTls.certFile, tokenFile: adReaderToken } });
    cli('pq', 'execution-admission', 'init', adConfig!, '--json');
    let recoveryReader: string | undefined, anchorPid: number | undefined;
    if (mode === 'v2-capacity-boundary' || benchmark) {
      const fixtureClaim = (i: number) => ({ ...scopes[0]!, operationKey: hash({ fixture: i }), requestDigest: hash({ workload: i }), executionId: randomUUID() });
      const legacy = executionAdmissionTransaction({ db: adProvision.db, roots: admissionRoots, scopes },
        fixtureClaim(0), undefined, adKey.privateKey).receipt!;
      const migrationReceiptFile = join(ad, 'externally-retained-v1-receipt.json'), db = join(ad, 'admission-v2.sqlite');
      seal(migrationReceiptFile, legacy);
      seal(adConfig!, { ...adProvision, db, v2: { migrationReceiptFile } });
      const migrated = cli('pq', 'execution-admission', 'migrate-v2', adConfig!, adProvision.db, '--json');
      const migrationDigest = migrated.migrationDigest as string;
      expect(migrated).toMatchObject({ ok: true, sequence: 1 });
      const migrationFloor = { sequence: 1, digest: executionAdmissionReceiptDigest(legacy) };
      const seed = openExecutionAdmissionV2({ db, roots: admissionRoots, scopes, expectedMigrationDigest: migrationDigest, migrationFloor }, adKey.privateKey);
      let genesisReceipt: ReturnType<typeof seed.decide>['receipt'];
      try {
        if (mode === 'v2-capacity-boundary') {
          for (let i = 1; i <= 510; i++) expect(seed.decide(fixtureClaim(i), undefined, true).disposition).toBe('new');
          expect(seed.status()).toMatchObject({ sequence: 511, sealedSegments: 0 });
        } else {
          expect(seed.status()).toMatchObject({ sequence: 1, sealedSegments: 0 });
          if (anchoredBenchmark) genesisReceipt = seed.decide(fixtureClaim(1), undefined, true).receipt;
        }
      } finally { seed.close(); }
      let recoveryAnchor: { readerProfile: string; submitProfile: string } | undefined;
      if (anchoredBenchmark) {
        expect(genesisReceipt?.payload.sequence).toBe(2);
        const dir = f.directory('benchmark-recovery-anchor'), tls = localCert(dir), key = hybridKeygen('ml-dsa-65', 'native');
        const portNumber = await port();
        const signingKeyFile = join(dir, 'key'), serviceFile = join(dir, 'config'), genesisReceiptFile = join(dir, 'genesis');
        seal(signingKeyFile, key.privateKey);
        seal(genesisReceiptFile, genesisReceipt);
        const genesis = { sequence: 2, digest: executionAdmissionReceiptDigest(genesisReceipt!) };
        const pin = { anchorId: 'benchmark-recovery-custodian', anchorPublicKey: key.publicKey, migrationDigest,
          migrationFloor, genesis, admission: admissionRoots, scopes };
        const read = randomBytes(32).toString('base64url'), submit = randomBytes(32).toString('base64url');
        const readToken = join(dir, 'read-token'), submitToken = join(dir, 'submit-token');
        writeFileSync(readToken, read, { mode: 0o600 }); writeFileSync(submitToken, submit, { mode: 0o600 });
        const readerProfile = recoveryReader = join(dir, 'reader'), submitProfile = join(dir, 'submit');
        seal(readerProfile, { pin, endpoint: { port: portNumber, caFile: tls.certFile, tokenFile: readToken } });
        seal(submitProfile, { pin, endpoint: { port: portNumber, caFile: tls.certFile, tokenFile: submitToken } });
        seal(serviceFile, { pin, db: join(dir, 'anchor.sqlite'), signingKeyFile, genesisReceiptFile, port: portNumber, tls,
          submitTokenSha256: sha(submit), readTokenSha256: sha(read) });
        expect(cli('pq', 'execution-admission', 'recovery-anchor', 'init', serviceFile, '--json')).toMatchObject({ ok: true, floor: genesis });
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', 'recovery-anchor', 'start', serviceFile, '--json']);
        children.push(child);
        await new Promise<void>((ready, reject) => {
          createInterface({ input: child.stdout! }).once('line', line => JSON.parse(line).ok ? ready() : reject(new Error('Anchor startup refused')));
          child.once('error', reject); child.once('exit', code => reject(new Error('Anchor exited ' + code)));
        });
        recoveryAnchor = { readerProfile, submitProfile };
        anchorPid = child.pid;
      }
      seal(adConfig!, { ...adProvision, db, v2: { migrationReceiptFile, migrationDigest, recoveryAnchor } });
      seal(adWriter!, { ...admissionRoots, migrationDigest, endpoint: { port: adPort, caFile: adTls.certFile, tokenFile: adWriterToken } });
      seal(adReader!, { ...admissionRoots, migrationDigest, endpoint: { port: adPort, caFile: adTls.certFile, tokenFile: adReaderToken } });
    }
    const peer = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', 'start', adConfig!, '--json']);
    children.push(peer);
    await new Promise<void>((resolve, reject) => {
      const o = createInterface({ input: peer.stdout! });
      o.once('line', l => JSON.parse(l).ok ? resolve() : reject(new Error('Admission startup refused')));
      peer.once('error', reject); peer.once('exit', code => reject(new Error('Admission exited ' + code)));
    });
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    seal(file, { ...settings, workloadEvidenceStream: bundle.stream, workloadAuditContinuity: { readerFile: reader,
      continuous: { writerFile: writer, refreshMs: 500, leaseMs: 2400,
        maxUnanchoredEvents: 64, maxUnsignedEvents: 32, maxUnsignedAgeMs: 40000, maxUnanchoredAgeMs: 65000, signAfterMs: benchmark ? 500 : 30000 } },
      workloadIndependentAdmission: { writerFile: adWriter, readerFile: adReader } });
    const startStrictGateway = async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'start', '--no-watch', '--config', config]);
      children.push(child);
      await until(() => fetch(base + '/api/v1/health'), r => r.ok);
      return child;
    };
    if (benchmark) {
      const gateway = await startStrictGateway();
      const challengeReady = () => post('/challenge', { workload: 'inventory-connect-v2', operationId: randomUUID(), argumentsDigest: workloadArgumentsDigest(args) });
      await until(challengeReady, r => r.ok); // Readiness only; the timed sample never retries.
      await sleep(1100); // Keep the abandoned readiness challenge outside the timed nonce budget.

      const perProtocol = Number(process.env.SIGILRAIL_STRICT_BENCH_PER_PROTOCOL ?? '16');
      if (!Number.isSafeInteger(perProtocol) || perProtocol < 8 || perProtocol > 40) throw new Error('Expected 8–40 samples per protocol');
      const concurrency = anchoredBenchmark ? Number(process.env.SIGILRAIL_ANCHORED_BENCH_CONCURRENCY ?? '4') : 1;
      if (anchoredBenchmark && ![1, 2, 4, 8].includes(concurrency)) throw new Error('Expected concurrency 1, 2, 4 or 8');
      // Keep native Recovery Anchor write and signed-proof limits identical to production.
      const warmupPerProtocol = 2, cadence = anchoredBenchmark ? (concurrency === 8 ? 1100 : 650) : 160;
      const run = async (protocol: StrictTiming['protocol']): Promise<StrictTiming> => {
        const workload = protocol === 'connect' ? 'inventory-connect-v2' : 'stock-graphql';
        const arguments_ = protocol === 'connect' ? args : structured;
        const t0 = performance.now();
        let phase: StrictTiming['phase'] = 'challenge', challengeMs = 0, clientProofMs: number | undefined, callMs: number | undefined;
        let status: number | undefined;
        try {
          const issued = await post('/challenge', { workload, operationId: randomUUID(), argumentsDigest: workloadArgumentsDigest(arguments_) });
          status = issued.status;
          const challenge = await issued.json() as Parameters<typeof workloadProofBytes>[0];
          challengeMs = performance.now() - t0;
          if (!issued.ok) return { protocol, phase, status, challengeMs, endToEndMs: challengeMs, succeeded: false };
          if (challenge.format !== 4) throw new Error('Expected typed strict workload challenge');
          phase = 'proof';
          const p0 = performance.now();
          const signature = hybridSign(f.regKey.privateKey, workloadProofBytes(challenge), 'native');
          clientProofMs = performance.now() - p0;
          phase = 'call';
          const c0 = performance.now();
          const response = await post('/call', { nonce: challenge.nonce, arguments: arguments_, signature });
          status = response.status;
          const result = await response.json();
          callMs = performance.now() - c0;
          const succeeded = response.status === 200 && result.success === true && Boolean(response.headers.get('sigilrail-execution-id')) &&
            (protocol === 'connect' ? result.result?.sku === 'demo' : result.result?.stock?.sku === 'demo');
          const refusal = status === 429 && result.retryable === false && result.state === 'not-dispatched'
            && (result.error === 'workload-independent-admission-busy' || result.error === 'workload-queue-full')
            ? result.error as StrictTiming['refusal'] : undefined;
          return { protocol, phase, status, challengeMs, clientProofMs, callMs, endToEndMs: performance.now() - t0, succeeded, refusal };
        } catch {
          return { protocol, phase, status, challengeMs, clientProofMs, callMs, endToEndMs: performance.now() - t0, succeeded: false };
        }
      };
      for (let i = 0; i < warmupPerProtocol * 2; i++) {
        expect((await run(i % 2 === 0 ? 'connect' : 'graphql')).succeeded).toBe(true);
        await sleep(cadence);
      }
      const sequenceBefore = journal.admissionFloor()?.sequence;
      const initialAdmission = anchoredBenchmark ? 2 : 1;
      expect(sequenceBefore).toBe(initialAdmission + warmupPerProtocol * 2);
      const beforeFloor = journal.admissionFloor();
      if (recoveryReader) expect((await fetchExecutionAdmissionRecoveryAnchor(recoveryReader, beforeFloor)).payload.floor).toEqual(beforeFloor);
      const auditBefore = journal.auditState().receipt?.payload.sequence;
      expect(auditBefore).toBeGreaterThanOrEqual(3);
      let commit: string | null = null;
      try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* source unavailable */ }
      const anchorMeasures = anchorPid ? startStrictMeasurement(anchorPid, 'Recovery Anchor CLI child only') : undefined;
      const measures = startStrictMeasurement(gateway.pid!);
      const raw: StrictTiming[] = [];
      let measured: ReturnType<typeof measures.stop>;
      let anchorResources: ReturnType<typeof measures.stop>['gatewayProcess'] | undefined;
      let inFlight = 0, peakClientInFlight = 0;
      const timed = (protocol: StrictTiming['protocol']) => {
        peakClientInFlight = Math.max(peakClientInFlight, ++inFlight);
        return run(protocol).finally(() => { inFlight--; });
      };
      const scheduleMode = anchoredBenchmark ? process.env.SIGILRAIL_ANCHORED_BENCH_MODE ?? 'waves' : 'waves';
      let scheduler: Awaited<ReturnType<typeof scheduleStrictRequests>> | undefined;
      try {
        if (scheduleMode === 'open' || scheduleMode === 'closed') {
          const rate = scheduleMode === 'open' ? Number(process.env.SIGILRAIL_ANCHORED_BENCH_RATE) : null;
          scheduler = await scheduleStrictRequests(scheduleMode, rate, concurrency, perProtocol * 2, timed, raw);
        } else if (scheduleMode !== 'waves') throw new Error('Unknown benchmark mode');
        else for (let i = 0, wave = 0; i < perProtocol * 2; i += concurrency, wave++) {
          const pace = performance.now();
          const count = Math.min(concurrency, perProtocol * 2 - i);
          const attempts = await Promise.all(Array.from({ length: count }, (_value, offset) =>
            timed((concurrency === 1 ? i : wave + offset) % 2 === 0 ? 'connect' : 'graphql')));
          raw.push(...attempts);
          if (i + count < perProtocol * 2) await sleep(Math.max(0, cadence - (performance.now() - pace)));
        }
      } finally { measured = measures.stop(); anchorResources = anchorMeasures?.stop().gatewayProcess; }
      const accepted = raw.filter(t => t.succeeded).length;
      const auditTarget = 3 + (warmupPerProtocol * 2 + accepted) * 3;
      const verifiedHead = await until(async () => journal.auditState().receipt?.payload.sequence, seq => seq >= auditTarget)
        .catch(() => undefined);
      const connectAccepted = raw.filter(t => t.protocol === 'connect' && t.succeeded).length;
      const graphqlAccepted = raw.filter(t => t.protocol === 'graphql' && t.succeeded).length;
      const afterFloor = journal.admissionFloor()!;
      const independentlyAnchored = recoveryReader ? await fetchExecutionAdmissionRecoveryAnchor(recoveryReader, afterFloor)
        .then(r => r.payload.floor.sequence === afterFloor.sequence && r.payload.floor.digest === afterFloor.digest).catch(() => false) : undefined;
      reportStrictMeasurement(raw, { ...measured, sourceCommit: commit, runOrder: concurrency === 1 || scheduler ? 'alternating' : 'alternating waves',
        measuredPerProtocol: perProtocol, warmupPerProtocol, scheduler, startCadenceMs: scheduler ? null : cadence, admissionSequenceBefore: sequenceBefore!,
        admissionSequenceAfter: afterFloor.sequence, anchoredThroughBefore: auditBefore!,
        anchoredThroughAfter: verifiedHead ?? journal.auditState().receipt?.payload.sequence ?? null, auditCaughtUp: verifiedHead !== undefined,
        ...(anchoredBenchmark ? { concurrency, peakClientInFlight, recoveryAnchorProcess: anchorResources ?? null,
          recoveryAnchorConfirmedExactFloor: independentlyAnchored } : {}) });
      if (anchoredBenchmark) {
        if (scheduleMode === 'open') expect(peakClientInFlight).toBeLessThanOrEqual(concurrency);
        else expect(peakClientInFlight).toBe(concurrency);
        expect(raw.filter(t => !t.succeeded && !t.refusal)).toHaveLength(0);
        if (concurrency === 1 && scheduleMode === 'waves') expect(accepted).toBe(perProtocol * 2);
        else expect(accepted).toBeGreaterThan(0);
        expect((scheduler?.schedule ?? raw).filter(t => t.protocol === 'connect')).toHaveLength(perProtocol);
        expect((scheduler?.schedule ?? raw).filter(t => t.protocol === 'graphql')).toHaveLength(perProtocol);
        if (scheduler) {
          expect(scheduler.dispatched).toBe(raw.length);
          expect(raw.length + scheduler.clientDroppedSaturated + scheduler.clientDroppedLate).toBe(perProtocol * 2);
        }
        expect(independentlyAnchored).toBe(true);
      } else expect(accepted).toBe(perProtocol * 2);
      expect(verifiedHead).toBeGreaterThanOrEqual(auditTarget);
      expect(afterFloor.sequence).toBe(initialAdmission + warmupPerProtocol * 2 + accepted);
      await until(async () => calls, n => n === 1 + warmupPerProtocol + connectAccepted);
      await until(async () => graphqlCalls, n => n === warmupPerProtocol + graphqlAccepted);
      expect(readFileSync(effectsFile, 'utf8')).toBe('stock-mutated\n'.repeat(warmupPerProtocol + graphqlAccepted));
      return;
    }
    let gateway: ChildProcess | undefined;
    if (mode !== 'restart-after-SIGKILL') await startGateway();
    else gateway = await startStrictGateway();
    const before = join(dir, 'before-independent.sqlite');
    copyFileSync(evidenceFile, before);
    expect((await post('/challenge', { workload: 'stock-graphql', argumentsDigest: workloadArgumentsDigest(structured) })).status).toBe(403);
    const operationId = randomUUID();
    const requests = await Promise.all([make('stock-graphql', structured, operationId), make('stock-graphql', structured, operationId)]);
    const outcomes = await Promise.all(requests.map(call => call()));
    expect(outcomes.map(r => r.status).filter(x => x === 200)).toHaveLength(1);
    expect(outcomes.some(r => r.status === 202 || r.status === 429)).toBe(true);
    const initialExecutionId = outcomes.find(r => r.ok && r.status === 200)!.headers.get('sigilrail-execution-id');
    expect(initialExecutionId).toBeTruthy();
    if (mode === 'v2-capacity-boundary') expect(journal.admissionFloor()?.sequence).toBe(512);
    await until(async () => graphqlCalls, n => n === 1);
    expect(readFileSync(effectsFile, 'utf8')).toBe('stock-mutated\n');
    expect((await fetchExecutionWitnessHead(reader!, genesis)).payload.sequence).toBe(3); // the operation stayed unanchored
    if (gateway) {
      await stop(gateway); // SIGKILL; no graceful audit flush
      copyFileSync(before, evidenceFile);
      gateway = await startStrictGateway();
    }
    const query = await until(() => post('/status-challenge', { workload: 'stock-graphql', operationId }), r => r.ok);
    const queryChallenge = await query.json() as Parameters<typeof workloadProofBytes>[0];
    const recovered = await post('/status', { arguments: { operationId }, nonce: queryChallenge.nonce,
      signature: hybridSign(f.regKey.privateKey, workloadProofBytes(queryChallenge), 'native') });
    const recoveredBody = await recovered.json();
    if (mode === 'restart-after-SIGKILL') {
      expect(recoveredBody).toMatchObject({ executionId: initialExecutionId, state: 'outcome-unknown',
        evidence: 'recovery-required', admission: 'independent-historical', retryable: false });
    } else {
      expect(recoveredBody).toMatchObject({ executionId: initialExecutionId, state: 'upstream-response-observed', retryable: false });
      const assurance = await fetch(base + '/api/v1/admin/api-upstreams/assurance', { headers: { authorization: 'Bearer ' + adminKey } });
      expect(assurance.status).toBe(200);
    }
    const duplicate = await (await make('stock-graphql', structured, operationId))();
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toMatchObject({ executionId: initialExecutionId, duplicate: true, retryable: false });
    expect((await (await make('inventory-connect-v2', args, randomUUID()))()).status).toBe(200);
    if (mode === 'v2-capacity-boundary') {
      expect(journal.admissionFloor()?.sequence).toBe(513);
      expect((await (await make('inventory-connect-v2', args, randomUUID()))()).status).toBe(200);
      expect(journal.admissionFloor()?.sequence).toBe(514);
    }
    expect(graphqlCalls).toBe(1);
    expect(readFileSync(effectsFile, 'utf8')).toBe('stock-mutated\n');
    await until(async () => calls, n => n === (mode === 'v2-capacity-boundary' ? 3 : 2));
    if (gateway) await stop(gateway);
  }, process.env.SIGILRAIL_ANCHORED_BENCH === '1' ? 120_000 : 50_000);
});
