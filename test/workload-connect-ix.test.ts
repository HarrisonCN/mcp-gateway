import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { TrustStore } from '../src/security/trust-store.js';
import { signCheckpointV2, verifyCheckpointsV2 } from '../src/security/audit-checkpoints.js';
import { WorkloadExecutionJournal } from '../src/security/workload-execution-journal.js';
import { hybridKeygen, hybridSign } from '../src/security/pq.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../src/security/workload-proof.js';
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

describe.skipIf(process.platform === 'win32')('witnessed workload Connect and GraphQL execution', () => {
  it.each(['CLI subprocess', 'in-process Gateway'] as const)(
    '%s: verifies hybrid proofs, execution evidence, and witnessed revocation over real sockets', async (mode) => {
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
    const evidence = () => {
      const sqlite = loadSqlite()!;
      const db = new sqlite.DatabaseSync(evidenceFile, { readOnly: true });
      try { return db.prepare('SELECT * FROM workload_execution ORDER BY id').all(); }
      finally { db.close(); }
    };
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
    let diagnostics = '';
    if (mode === 'CLI subprocess') {
      const g = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'start', '--no-watch', '--config', config], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      children.push(g);
      g.stderr!.on('data', chunk => diagnostics += chunk.toString());
    } else {
      embeddedGateway = new Gateway(await loadConfig(config));
      await embeddedGateway.start();
    }
    const route = '/api/v1/workload/api-upstreams';
    const headers = { 'content-type': 'application/json' };
    const post = (path: string, value: unknown, extra: Record<string, string> = {}, signal?: AbortSignal) => fetch(base + path, {
      method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(value), signal,
    });
    const args = { sku: 'demo' };
    const issue = () => post(route + '/challenge', { workload: scope.subject, argumentsDigest: workloadArgumentsDigest(args) });
    let initial: Response;
    try { initial = await until(issue, response => response.ok); } catch (e) { throw new Error(diagnostics, { cause: e }); }
    const challenge = await initial.json() as Parameters<typeof workloadProofBytes>[0];
    const signer = f.regKey.privateKey;
    const proof = hybridSign(signer, workloadProofBytes(challenge), 'native');
    const submit = (sig: unknown, body: unknown = args) => post(route + '/call', { nonce: challenge.nonce, arguments: body, signature: sig });
    const missing = { ...proof } as Partial<typeof proof>; delete missing.mldsa;
    expect((await submit(missing)).status).toBe(400);
    const wrong = hybridKeygen('ml-dsa-65', 'native').privateKey;
    expect((await submit(hybridSign(wrong, workloadProofBytes(challenge), 'native'))).status).toBe(403);
    expect((await submit(hybridSign(signer, workloadProofBytes({ ...challenge, tenant: 'other' }), 'native'))).status).toBe(403);
    expect((await submit(proof, { sku: 'not-approved' })).status).toBe(403);
    const otherChallenge = await post(route + '/challenge', { workload: 'mismatched-destination', argumentsDigest: workloadArgumentsDigest(args) });
    expect(otherChallenge.ok).toBe(true);
    const another = await otherChallenge.json() as typeof challenge;
    expect((await post(route + '/call', { nonce: another.nonce, arguments: args,
      signature: hybridSign(signer, workloadProofBytes(another), 'native') })).status).toBe(403);
    const differentResource = { sku: 'another' };
    const resourceChallenge = await post(route + '/challenge', { workload: 'inventory-worker', argumentsDigest: workloadArgumentsDigest(differentResource) });
    expect(resourceChallenge.ok).toBe(true);
    const resourceProof = await resourceChallenge.json() as typeof challenge;
    expect((await post(route + '/call', { nonce: resourceProof.nonce, arguments: differentResource,
      signature: hybridSign(signer, workloadProofBytes(resourceProof), 'native') })).status).toBe(403);
    expect(calls).toBe(0);
    expect(evidence()).toEqual([]);
    const olderEvidenceFile = join(dir, 'older-evidence.sqlite');
    copyFileSync(evidenceFile, olderEvidenceFile);
    const parallel = await Promise.all([submit(proof), submit(proof)]);
    expect(parallel.map(r => r.status).sort()).toEqual([200, 403]);
    expect(await parallel.find(r => r.ok)!.json()).toEqual({ success: true, result: { sku: 'demo', inStock: true } });
    await until(async () => calls, count => count === 1);

    const issueCapability = (workload: string, value: unknown, operationId?: string) =>
      post(route + '/challenge', { workload, argumentsDigest: workloadArgumentsDigest(value), operationId });
    const signRequest = async (workload: string, value: unknown, operationId?: string) => {
      const response = await issueCapability(workload, value, operationId);
      expect(response.status).toBe(200);
      const claim = await response.json() as typeof challenge;
      return { nonce: claim.nonce, arguments: value, signature: hybridSign(signer, workloadProofBytes(claim), 'native'), claim };
    };
    const dispatch = ({ claim: _claim, ...request }: Awaited<ReturnType<typeof signRequest>>, signal?: AbortSignal) =>
      post(route + '/call', request, {}, signal);
    const stock = await signRequest('stock-graphql', structured);
    const connect = await signRequest('inventory-connect-v2', args);
    expect(stock.claim).toMatchObject({ format: 2, protocol: 'graphql', capabilityVersion: 1 });
    expect(connect.claim).toMatchObject({ format: 2, protocol: 'connect', capabilityVersion: 1 });
    // Both proofs are validly signed, but are only valid for their bound claims and normalized argument object.
    expect((await dispatch({ ...stock, signature: connect.signature })).status).toBe(403);
    expect((await dispatch({ ...stock, arguments: { resource: { ...structured.resource, item: { sku: 1 } } } })).status).toBe(403);
    expect((await issueCapability('stock-graphql', { ...structured, extra: true })).status).toBe(403);
    const stockResponse = await dispatch(stock);
    const stockId = stockResponse.headers.get('Sigilrail-Execution-Id')!;
    expect(stockId).toMatch(/^[a-f0-9-]{36}$/);
    expect(await stockResponse.json()).toEqual({ success: true, result: { stock: { sku: 'demo', available: true } } });
    expect((await dispatch(connect)).status).toBe(200);
    await until(async () => calls, count => count === 2);
    expect(graphqlCalls).toBe(1);
    expect(evidence().map(({ protocol, operation, outcome }) => [protocol, operation, outcome])).toEqual([
      ['connect', 'inventory.lookup', 'returned-success'],
      ['graphql', 'stock.read', 'returned-success'],
      ['connect', 'inventory.lookup', 'returned-success'],
    ]);
    const rendered = JSON.stringify(evidence());
    expect(rendered).not.toContain('demo');
    expect(rendered).not.toContain(challenge.nonce);
    expect(rendered).not.toContain(graphqlTarget);

    // Loss of the configured local journal denies an otherwise authorized call before network dispatch.
    await sleep(1100);
    const unavailable = await signRequest('inventory-connect-v2', args);
    renameSync(evidenceFile, evidenceFile + '.displaced');
    try {
      const response = await dispatch(unavailable);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: 'workload-intent-unavailable', state: 'not-dispatched',
        externalOutcome: 'not-dispatched', retryable: false });
      expect(calls).toBe(2);
    } finally { renameSync(evidenceFile + '.displaced', evidenceFile); }

    const control = (message: string) => new Promise<void>(resolve => {
      graphql.once('message', () => resolve());
      graphql.send(message);
    });
    const query = async (workload: string, ref: string | { operationId: string }) => {
      const lookup = typeof ref === 'string' ? { executionId: ref } : ref;
      const issued = await post(route + '/status-challenge', { workload, ...lookup });
      expect(issued.status).toBe(200);
      const claim = await issued.json() as typeof challenge;
      const request = { nonce: claim.nonce, arguments: lookup, signature: hybridSign(signer, workloadProofBytes(claim), 'native') };
      expect((await post(route + '/call', request)).status).toBe(403);
      return post(route + '/status', request);
    };
    expect(await (await query('stock-graphql', stockId)).json()).toMatchObject({ executionId: stockId,
      state: 'upstream-response-observed', application: 'success-observed', evidence: 'recorded', retryable: false });
    expect((await query('inventory-connect-v2', stockId)).status).toBe(404);

    await sleep(1100);
    await control('disconnect-next');
    const interrupted = await dispatch(await signRequest('stock-graphql', structured));
    expect(interrupted.status).toBe(502);
    const lost = await interrupted.json();
    expect(lost).toMatchObject({ state: 'outcome-unknown', externalOutcome: 'unknown', retryable: false,
      executionId: interrupted.headers.get('Sigilrail-Execution-Id') });
    expect(await (await query('stock-graphql', lost.executionId)).json()).toMatchObject({ evidence: 'recorded', state: 'outcome-unknown' });

    await control('hold');
    const pendingEvidence = dispatch(await signRequest('stock-graphql', structured));
    await until(async () => graphqlCalls, n => n === 3);
    renameSync(evidenceFile, evidenceFile + '.displaced');
    let uncertainId: string;
    try {
      await control('release');
      const response = await pendingEvidence;
      expect(response.status).toBe(503);
      const result = await response.json();
      expect(result).toMatchObject({ error: 'workload-evidence-commit-failed', state: 'upstream-response-observed',
        externalOutcome: 'unknown', retryable: false, executionId: response.headers.get('Sigilrail-Execution-Id') });
      uncertainId = result.executionId;
    } finally { renameSync(evidenceFile + '.displaced', evidenceFile); }
    expect(await (await query('stock-graphql', uncertainId!)).json()).toMatchObject({ evidence: 'incomplete', state: 'outcome-unknown' });

    await sleep(1100);
    const operationId = randomUUID();
    await control('hold');
    const correlation = await signRequest('stock-graphql', structured, operationId);
    expect(correlation.claim).toMatchObject({ format: 4, operationId });
    expect((await dispatch({ ...correlation, signature: hybridSign(signer,
      workloadProofBytes({ ...correlation.claim, format: 4, operationId: randomUUID() } as typeof correlation.claim), 'native') })).status).toBe(403);
    const disconnect = new AbortController();
    const discarded = dispatch(correlation, disconnect.signal).catch(() => undefined);
    await until(async () => graphqlCalls, n => n === 4);
    disconnect.abort();
    expect(await discarded).toBeUndefined();
    await control('release');
    const recovered = await (await query('stock-graphql', { operationId })).json();
    expect(recovered).toMatchObject({ executionId: expect.any(String), dispatch: 'boundary-recorded', retryable: false });
    expect((await query('inventory-connect-v2', { operationId })).status).toBe(404);
    const repeated = await dispatch(await signRequest('stock-graphql', structured, operationId));
    expect(repeated.status).toBe(202);
    expect(await repeated.json()).toMatchObject({ executionId: recovered.executionId, duplicate: true, retryable: false });
    expect(graphqlCalls).toBe(4);

    await sleep(1100);
    await control('fail-next');
    const failedOp = randomUUID();
    const failed = await dispatch(await signRequest('stock-graphql', structured, failedOp));
    expect(failed.status).toBe(502);
    expect(await (await query('stock-graphql', { operationId: failedOp })).json()).toMatchObject({
      transport: 'http-response-observed', application: 'failure-observed', evidence: 'recorded', retryable: false,
    });
    expect(graphqlCalls).toBe(5);

    // Clear the earlier workload's admission window before the queue scenario.
    await sleep(1100);
    await control('hold');
    const holding = await Promise.all(Array.from({ length: 4 }, () => signRequest('stock-graphql', structured)));
    const running = holding.map(request => dispatch(request));
    await until(async () => graphqlCalls, n => n === 9);
    expect(evidence().filter(row => row.outcome === null)).toHaveLength(5);
    const queued = await signRequest('inventory-connect-v2', args);
    let finished = false;
    const pending = dispatch(queued).finally(() => { finished = true; });
    await sleep(100);
    expect(finished).toBe(false);
    expect((await dispatch(queued)).status).toBe(403); // Consumed before queueing.
    expect(calls).toBe(2);

    const spare = await (await issue()).json() as typeof challenge;
    const revoked = await transition('revoke', { action: 'revoke', operationId: 'rev', expectedRevision: auditActive.revision,
      expectedSnapshotDigest: auditActive.snapshotDigest, target });
    expect(revoked.revision).toBe(6);
    // Observe the verified durable floor, not a 403 that could also be caused by admission limits.
    await until(async () => {
      const sqlite = loadSqlite()!;
      const db = new sqlite.DatabaseSync(join(dir, 'floor.sqlite'), { readOnly: true });
      try { return (db.prepare('SELECT revision FROM trust_floor WHERE id = 1').get() as { revision: number }).revision; }
      finally { db.close(); }
    }, revision => revision === revoked.revision, 3500);
    await control('release');
    expect((await pending).status).toBe(403);
    expect((await Promise.all(running)).map(r => r.status)).toEqual([200, 200, 200, 200]);
    expect((await post(route + '/call', { nonce: spare.nonce, arguments: args,
      signature: hybridSign(signer, workloadProofBytes(spare), 'native') })).status).toBe(403);
    expect((await post('/api/v1/admin/api-upstreams/call', { tool: 'inventory.lookup', arguments: args },
      { authorization: 'Bearer ' + adminKey })).status).toBe(403);
    expect(calls).toBe(2);
    expect(graphqlCalls).toBe(9);
    const journal = new WorkloadExecutionJournal(evidenceFile, true);
    const bundle = journal.exportLocal();
    expect(bundle.checkpoints).toHaveLength(1);
    const checkpointSequence = bundle.checkpoints[0]!.payload.sequence;
    expect(bundle.entries[checkpointSequence - 1]).toMatchObject({ hash: bundle.checkpoints[0]!.payload.head,
      payload: { type: 'outcome' } });
    expect(bundle.verification).toMatchObject({ checkpointedThrough: checkpointSequence, signature: 'not-verified', completeness: 'unknown' });
    // The operator anchors an actual Gateway checkpoint over pinned TLS, not merely a synthetic digest.
    const witnessDir = f.directory('execution-witness'), witnessTls = localCert(witnessDir), witnessPort = await port();
    const witnessKey = hybridKeygen('ml-dsa-65', 'native');
    const auditSnapshot = normalizeTrustSnapshot({ ...signedTrust.candidate.snapshot,
      keys: signedTrust.candidate.snapshot.keys.filter(k => k.purpose === 'audit-signer') });
    const witnessRoots = { witnessId: 'independent-execution-audit', signerTrustDigest: hash(auditSnapshot), publicKey: witnessKey.publicKey,
      scope: { stream: bundle.stream, instance: bundle.stream, tenant: null, domain: f.roots.domain, subject: auditScope.subject } };
    const [signingKeyFile, auditSnapshotFile, witnessConfig, submitTokenFile, readTokenFile, writer, reader, cpFile, retainedFloor] =
      ['witness-key', 'signer-snapshot', 'witness-config', 'writer-token', 'reader-token', 'writer', 'reader', 'checkpoint', 'floor']
        .map(n => join(witnessDir, n));
    const submitToken = randomBytes(32).toString('base64url'), readToken = randomBytes(32).toString('base64url');
    writeFileSync(submitTokenFile!, submitToken, { mode: 0o600 });
    writeFileSync(readTokenFile!, readToken, { mode: 0o600 });
    seal(signingKeyFile!, witnessKey.privateKey);
    seal(auditSnapshotFile!, auditSnapshot);
    seal(witnessConfig!, { port: witnessPort, tls: witnessTls, db: join(witnessDir, 'witness.sqlite'),
      signingKeyFile, auditSnapshotFile, witnessId: witnessRoots.witnessId, scope: witnessRoots.scope,
      signerTrustDigest: witnessRoots.signerTrustDigest, witnessKeyDigest: hash(witnessKey.publicKey),
      submitTokenSha256: sha(submitToken), readTokenSha256: sha(readToken) });
    seal(writer!, { ...witnessRoots, endpoint: { port: witnessPort, caFile: witnessTls.certFile, tokenFile: submitTokenFile } });
    seal(reader!, { ...witnessRoots, endpoint: { port: witnessPort, caFile: witnessTls.certFile, tokenFile: readTokenFile } });
    seal(cpFile!, bundle.checkpoints[0]);
    expect(cli('pq', 'execution-witness', 'init', witnessConfig!, '--json')).toMatchObject({ ok: true });
    const independent = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-witness', 'start', witnessConfig!, '--json']);
    children.push(independent);
    const witnessOutput = createInterface({ input: independent.stdout! });
    const started = await new Promise<unknown>((resolve, reject) => {
      witnessOutput.once('line', line => resolve(JSON.parse(line)));
      independent.once('error', reject);
      independent.once('exit', code => reject(new Error('Execution witness exited: ' + code)));
    });
    expect(started).toMatchObject({ ok: true });
    const anchoring = cli('pq', 'execution-witness', 'submit', writer!, cpFile!, '--json');
    expect(anchoring.receipt.payload).toMatchObject({ witnessId: witnessRoots.witnessId, sequence: checkpointSequence });
    seal(retainedFloor!, anchoring.receipt);
    const lookup = cli('pq', 'audit', 'export-workload', evidenceFile);
    const exportedPath = join(dir, 'bundle.json'), snapshotPath = join(dir, 'public-trust.json');
    seal(exportedPath, lookup);
    seal(snapshotPath, signedTrust.candidate.snapshot);
    const pin = createHash('sha256').update(readFileSync(snapshotPath)).digest('hex');
    expect(cli('pq', 'audit', 'verify-workload', exportedPath, '--stream', bundle.stream,
      '--trust', snapshotPath, '--trust-sha256', pin, '--domain', f.roots.domain, '--subject', auditScope.subject))
      .toMatchObject({ ok: true, signature: 'verified', completeness: 'unknown' });
    expect(cli('pq', 'audit', 'verify-workload', exportedPath, '--stream', bundle.stream,
      '--trust', snapshotPath, '--trust-sha256', pin, '--domain', f.roots.domain, '--subject', auditScope.subject,
      '--execution-witness', reader!, '--execution-witness-floor', retainedFloor!))
      .toMatchObject({ ok: true, witness: 'verified', anchoredThrough: checkpointSequence, completeness: 'unknown' });
    // The backup retains the original stream identity but predates the independently recorded head.
    const oldExport = join(dir, 'old-evidence.json');
    seal(oldExport, cli('pq', 'audit', 'export-workload', olderEvidenceFile));
    expect(() => cli('pq', 'audit', 'verify-workload', oldExport, '--stream', bundle.stream,
      '--execution-witness', reader!, '--execution-witness-floor', retainedFloor!)).toThrow();
    const commissioning = await loadConfig(config);
    const protectedSettings = JSON.parse(readFileSync(file, 'utf8'));
    const continuityFile = join(dir, 'continuity.json');
    seal(continuityFile, { ...protectedSettings, workloadEvidenceStream: bundle.stream,
      floorDb: join(dir, 'continuity-floor.sqlite'),
      workloadAuditContinuity: { readerFile: reader, retainedReceiptFile: retainedFloor } });
    cli('pq', 'trust', 'init-runtime', continuityFile, '--json');
    const protectedGateway = (workloadEvidenceFile: string) => new Gateway({ ...commissioning, port: 0,
      runtimeTrust: { settingsFile: continuityFile, workloadEvidenceFile } });
    const rollback = protectedGateway(olderEvidenceFile);
    await expect(rollback.start()).rejects.toThrow('audit continuity check failed');
    expect(rollback.address()).toBeFalsy();
    const proven = protectedGateway(evidenceFile);
    try { await proven.start(); expect(proven.address()?.port).toBeGreaterThan(0); }
    finally { await proven.stop(); }
    const wrongPurpose = signCheckpointV2({ ...bundle.checkpoints[0]!.payload, keyId: target.keyId,
      keyVersion: target.keyVersion, subject: target.subject }, f.regKey.privateKey, 'native');
    expect(verifyCheckpointsV2([wrongPurpose], new TrustStore(signedTrust.candidate.snapshot, 1),
      { stream: bundle.stream, instance: bundle.stream, domain: f.roots.domain, subject: target.subject, tenant: null },
      { backend: 'native' })).toMatchObject({ ok: false, problem: 'UnknownSigner' });
    expect(verifyCheckpointsV2(bundle.checkpoints, new TrustStore(signedTrust.candidate.snapshot, 1),
      { stream: bundle.stream, instance: bundle.stream, domain: f.roots.domain, subject: auditScope.subject, tenant: null },
      { backend: 'native' })).toMatchObject({ ok: true, verifiedThrough: checkpointSequence, anchoredThrough: 0 });
    expect(verifyCheckpointsV2(bundle.checkpoints, new TrustStore(terminal.candidate.snapshot, 1),
      { stream: bundle.stream, instance: bundle.stream, domain: f.roots.domain, subject: auditScope.subject, tenant: null },
      { backend: 'native' })).toMatchObject({ ok: false, problem: 'UnknownSigner' });
    expect(evidence().filter(row => row.outcome === 'returned-success').length).toBeGreaterThanOrEqual(7);
    expect(evidence().filter(row => row.outcome === null)).toHaveLength(1);
  }, 45000);
});
