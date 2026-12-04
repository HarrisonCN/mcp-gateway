import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { WorkloadExecutionJournal } from '../src/security/workload-execution-journal.js';
import { hybridKeygen, hybridSign } from '../src/security/pq.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../src/security/workload-proof.js';
import { ExecutionWitnessSignerTrust } from '../src/security/execution-witness-signer-trust.js';
import { fetchExecutionWitnessHead, submitExecutionWitnessCheckpointObject } from '../src/security/execution-witness-service.js';
import { normalizeTrustSnapshot } from '../src/security/trust-store.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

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

describe.skipIf(process.platform === 'win32')('Phase XIV continuous independent workload audit', () => {
  it('auto-anchors low-frequency Connect and GraphQL events and refuses excess or stale dispatch', async () => {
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
    const graphql = spawn(process.execPath, ['test/fixtures/workload-graphql.mjs'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.push(graphql);
    let graphqlCalls = 0;
    graphql.on('message', (message: { received?: boolean }) => { if (message.received) graphqlCalls++; });
    const graphqlPort = await new Promise<number>((resolve, reject) => {
      graphql.once('message', (message: { port: number }) => resolve(message.port));
      graphql.once('error', reject);
      graphql.once('exit', code => reject(new Error('GraphQL fixture exited: ' + code)));
    });
    const graphqlTarget = 'http://127.0.0.1:' + graphqlPort + '/graphql';
    const document = 'query Stock($resource: InventoryResource!) { stock(resource: $resource) { sku available } }';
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
    const make = async (workload: string, value: unknown) => {
      const issued = await until(() => post('/challenge', { workload, argumentsDigest: workloadArgumentsDigest(value) }), r => r.ok);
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
    const witness = await startWitness();
    const genesis = await until(() => submitExecutionWitnessCheckpointObject(writer!, bundle.checkpoints[0]!), r => r.payload.format === 2);
    expect(genesis.payload.sequence).toBe(3);
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    seal(file, { ...settings, workloadEvidenceStream: bundle.stream, workloadAuditContinuity: { readerFile: reader,
      continuous: { writerFile: writer, refreshMs: 500, leaseMs: 2200,
        maxUnanchoredEvents: 5, maxUnsignedEvents: 5, maxUnsignedAgeMs: 2500, maxUnanchoredAgeMs: 5000, signAfterMs: 1600 } } });
    await startGateway();
    expect(journal.auditState().receipt?.payload.sequence).toBe(3);
    const pending = await Promise.all([make('inventory-connect-v2', args), make('stock-graphql', structured)]);
    const outcomes = await Promise.all(pending.map(call => call()));
    expect(outcomes.map(r => r.status).sort()).toEqual([200,503]);
    expect(await outcomes.find(r => !r.ok)!.json()).toMatchObject({ error:'workload-audit-ineligible', externalOutcome:'not-dispatched' });
    await until(async () => calls + graphqlCalls, n => n === 2);
    const anchored = await until(async () => journal.auditState().receipt, r => r.payload.sequence === 6);
    expect(anchored.payload).toMatchObject({ format: 2, sequence: 6, previousReceiptDigest: hash(genesis) });
    expect((await fetchExecutionWitnessHead(reader!, genesis)).payload.sequence).toBe(6);
    const other = outcomes[0]!.ok ? 'stock-graphql' : 'inventory-connect-v2';
    const otherArgs = other === 'stock-graphql' ? structured : args;
    expect((await (await make(other, otherArgs))()).status).toBe(200);
    await until(async () => journal.auditState().receipt, r => r.payload.sequence === 9);
    await until(async () => calls + graphqlCalls, n => n === 3);
    await stop(witness);
    await sleep(2300);
    const noDispatch = await (await make('stock-graphql', structured))();
    expect(noDispatch.status).toBe(503);
    expect(await noDispatch.json()).toMatchObject({ error:'workload-audit-ineligible', state:'not-dispatched' });
    expect(calls + graphqlCalls).toBe(3);
    await startWitness();
    await until(async () => (await (await make('stock-graphql', structured))()).status, r => r === 200, 7000);
    await until(async () => calls + graphqlCalls, n => n === 4);
    await until(async () => journal.auditState().receipt, r => r.payload.sequence === 12);
    expect(journal.exportLocal().verification.verifiedThrough).toBe(12);
  }, 45000);
});
