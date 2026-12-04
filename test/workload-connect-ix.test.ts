import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hybridKeygen, hybridSign } from '../src/security/pq.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../src/security/workload-proof.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, port, seal, stop } from './helpers/witness-deployment.js';

let deployed: Awaited<ReturnType<typeof deployment>> | undefined;
const children: ChildProcess[] = [];
afterEach(async () => {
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

describe.skipIf(process.platform === 'win32')('R1.2 witnessed workload Connect execution', () => {
  it('authenticates with two real signatures, consumes a nonce once, and stops dispatch after witnessed revocation', async () => {
    const f = deployed = await deployment();
    const scope = { tenant: 'team', subject: 'inventory-worker', purpose: 'workload-identity' };
    const target = { ...f.target, ...scope };
    const acfg = { ...f.acfg, operators: f.acfg.operators.map(o => o.scope ? { ...o, scope } : o),
      independentWitness: { roots: f.roots, endpoint: f.endpoints.wsubmit } };
    seal(f.ac, acfg);
    cli('pq', 'authority', 'migrate', f.ac, '--commit', '--json');
    cli('pq', 'witness', 'init', f.wc, '--json');
    await f.start('witness');
    await f.start('authority');
    const terminal = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    const reg = await f.call('register', '/v1/transition', { ...f.register(terminal.receipt.payload.snapshotDigest), target });
    const act = await f.call('lifecycle', '/v1/transition', { action: 'activate', operationId: 'act', expectedRevision: reg.revision,
      expectedSnapshotDigest: reg.snapshotDigest, target });
    expect(act.revision).toBe(3);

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
    const gatewayPort = await port(), base = 'http://127.0.0.1:' + gatewayPort, upstreamOrigin = 'http://127.0.0.1:' + upstreamPort;
    const dns = 'example.Inventory', rpc = 'Lookup';
    seal(file, { roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread, floorDb: join(dir, 'floor.sqlite'),
      initialPin: { revision: 1, receiptDigest: hash(terminal.receipt) }, maxAgeMs: 4000, bindings: [],
      workloadIdentity: { audience: 'inventory-gateway:instance-one', bindings: [
        { id: 'inventory-worker', tenant: scope.tenant, subject: scope.subject, keyId: target.keyId, keyVersion: 1,
          upstream: 'inventory', operation: 'lookup', service: dns, method: rpc, resource: { argument: 'sku', value: 'demo' }, target: upstreamOrigin + '/' + dns + '/' + rpc },
        { id: 'mismatched-destination', tenant: scope.tenant, subject: scope.subject, keyId: target.keyId, keyVersion: 1,
          upstream: 'inventory', operation: 'lookup', service: dns, method: rpc, resource: { argument: 'sku', value: 'demo' }, target: upstreamOrigin + '/another-service/Lookup' },
      ] } });
    expect(cli('pq', 'trust', 'init-runtime', file, '--json')).toMatchObject({ ok: true, revision: 1 });
    const adminKey = randomBytes(32).toString('hex');
    seal(config, { version: 13, port: gatewayPort, host: '127.0.0.1', logLevel: 'error', servers: [],
      auth: { strategy: 'api-key', apiKeys: [adminKey] }, runtimeTrust: { settingsFile: file },
      features: { apiUpstreams: [{ id: 'inventory', kind: 'grpc', url: upstreamOrigin, destinationPolicy: 'loopback-only', timeoutMs: 2000,
        methods: [{ name: 'lookup', service: dns, method: rpc }] }] } });
    const g = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'start', '--no-watch', '--config', config], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(g);
    let diagnostics = '';
    g.stderr!.on('data', chunk => diagnostics += chunk.toString());
    const route = '/api/v1/workload/api-upstreams';
    const headers = { 'content-type': 'application/json' };
    const post = (path: string, value: unknown, extra: Record<string, string> = {}) => fetch(base + path, {
      method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(value),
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
    const parallel = await Promise.all([submit(proof), submit(proof)]);
    expect(parallel.map(r => r.status).sort()).toEqual([200, 403]);
    expect(await parallel.find(r => r.ok)!.json()).toEqual({ success: true, result: { sku: 'demo', inStock: true } });
    await until(async () => calls, count => count === 1);

    const spare = await (await issue()).json() as typeof challenge;
    const revoked = await f.call('revoke', '/v1/transition', { action: 'revoke', operationId: 'rev', expectedRevision: act.revision,
      expectedSnapshotDigest: act.snapshotDigest, target });
    expect(revoked.revision).toBe(4);
    await until(issue, response => response.status === 403);
    expect((await post(route + '/call', { nonce: spare.nonce, arguments: args,
      signature: hybridSign(signer, workloadProofBytes(spare), 'native') })).status).toBe(403);
    expect((await post('/api/v1/admin/api-upstreams/call', { tool: 'inventory.lookup', arguments: args },
      { authorization: 'Bearer ' + adminKey })).status).toBe(403);
    expect(calls).toBe(1);
  }, 45000);
});
