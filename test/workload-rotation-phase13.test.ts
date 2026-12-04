import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { hybridKeygen, hybridSign, type HybridPrivateKey, type HybridPublicKey } from '../src/security/pq.js';
import { workloadRegistrationSigningBytes } from '../src/security/trust-authority.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../src/security/workload-proof.js';
import { cli, deployment, port, seal, stop } from './helpers/witness-deployment.js';

let fixture: Awaited<ReturnType<typeof deployment>> | undefined;
let gateway: Gateway | undefined;
let sidecar: ChildProcess | undefined;
afterEach(async () => {
  try { await gateway?.stop(); }
  finally {
    gateway = undefined;
    try { if (sidecar) await stop(sidecar); }
    finally { sidecar = undefined; await fixture?.close(); fixture = undefined; }
  }
});

async function until<T>(read: () => T | Promise<T>, matches: (value: T) => boolean, timeout = 12000) {
  const end = performance.now() + timeout;
  do {
    const value = await Promise.resolve().then(read).catch(() => undefined);
    if (value !== undefined && matches(value)) return value;
    await sleep(100);
  } while (performance.now() < end);
  throw new Error('Timed out waiting for witnessed runtime state');
}

describe.skipIf(process.platform === 'win32')('Phase XIII workload key rotation integration', () => {
  it('switches to the witnessed new key on restart and denies old capability both by revocation and signature', async () => {
    const f = fixture = await deployment();
    const scope = { tenant: 'team', subject: 'inventory-worker', purpose: 'workload-identity' as const };
    const oldTarget = { ...scope, keyId: 'inventory-key', keyVersion: 1 };
    const newTarget = { ...oldTarget, keyVersion: 2 };
    const nextKey = hybridKeygen('ml-dsa-65', 'native');
    const config = JSON.parse(readFileSync(f.ac, 'utf8'));
    seal(f.ac, { ...config, requireWorkloadRegistrationProof: true,
      operators: f.acfg.operators.map(o => o.scope ? { ...o, scope } : o) });
    cli('pq', 'authority', 'migrate', f.ac, '--commit');
    cli('pq', 'witness', 'init', f.wc);
    await f.start('witness');
    await f.start('authority');
    const root = { domain: f.roots.domain, storeId: f.roots.storeId, authorityId: f.roots.authorityId,
      rootDigest: hash(f.roots) };

    const publication = () => f.call('read', '/v2/current').then(data => verifyPublication(data.publication, f.roots));
    type Head = { revision: number; snapshotDigest: string };
    const transition = (role: 'register' | 'lifecycle' | 'revoke', op: Record<string, unknown>) =>
      f.call(role, '/v1/transition', op).catch(cause => { throw new Error('Transition refused: ' + op.operationId, { cause }); });
    const mutation = (head: Head, target: typeof oldTarget, action: string) => ({
      action, operationId: action + '-' + target.keyVersion, expectedRevision: head.revision,
      expectedSnapshotDigest: head.snapshotDigest, target,
    });
    async function enroll(head: Head, target: typeof oldTarget, key: { publicKey: HybridPublicKey; privateKey: HybridPrivateKey }) {
      const command = { ...mutation(head, target, 'register'), validFrom: Date.now() - 3_000,
        validUntil: Date.now() + 180_000, publicKey: key.publicKey };
      const { challenge } = await f.call('register', '/v2/workload-enrollment/challenge', command);
      const proof = hybridSign(key.privateKey, workloadRegistrationSigningBytes(root, 'register', command, challenge), 'native');
      return transition('register', { ...command, challenge, proof });
    }

    const genesis = await publication();
    expect(genesis.receipt.payload.revision).toBe(1);
    const oldPending = await enroll(genesis.receipt.payload, oldTarget, f.regKey);
    expect(oldPending).toMatchObject({ state: 'Published', revision: 2 });
    const oldActive = await transition('lifecycle', mutation(oldPending, oldTarget, 'activate'));
    expect(oldActive).toMatchObject({ state: 'Published', revision: 3 });
    const first = await publication();

    const external = sidecar = spawn(process.execPath, ['examples/connect-runtime-adapter/adapter.mjs'], {
      env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = createInterface({ input: external.stdout });
    let requests = 0;
    out.on('line', line => { if (JSON.parse(line).event === 'lookup') requests++; });
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      out.once('line', line => resolve(JSON.parse(line).port));
      external.once('error', reject);
      external.once('exit', code => reject(new Error('sidecar exited: ' + code)));
    });
    const origin = 'http://127.0.0.1:' + upstreamPort;
    const service = 'example.Inventory', method = 'Lookup';
    const dir = f.directory('runtime-rotation');
    const settings = join(dir, 'trust.json'), gatewayConfig = join(dir, 'gateway.json');
    const floorDb = join(dir, 'floor.sqlite'), evidenceFile = join(dir, 'workload.sqlite');
    const p = await port(), base = 'http://127.0.0.1:' + p;
    const args = { sku: 'demo' };
    const argumentsDigest = workloadArgumentsDigest(args)!;
    const capability = (id: string, keyVersion: number) => ({
      id, subject: scope.subject, tenant: scope.tenant, keyId: oldTarget.keyId, keyVersion,
      format: 2, protocol: 'connect', capabilityVersion: keyVersion, upstream: 'inventory', operation: 'lookup',
      service, method, resource: { exactArgumentsDigest: argumentsDigest }, target: origin + '/' + service + '/' + method,
    });
    const oldBinding = capability('inventory-old', 1), newBinding = capability('inventory-new', 2);
    const trust = {
      roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread, floorDb, maxAgeMs: 4000, bindings: [],
      initialPin: { revision: oldActive.revision, receiptDigest: hash(first.receipt) },
    };
    const writeBindings = (bindings: typeof oldBinding[]) => seal(settings, {
      ...trust, workloadIdentity: { audience: 'inventory-rotation-instance', bindings },
    });
    writeBindings([oldBinding]);
    expect(cli('pq', 'trust', 'init-runtime', settings)).toMatchObject({ ok: true, revision: 3 });
    seal(gatewayConfig, { version: 13, port: p, host: '127.0.0.1', logLevel: 'error', servers: [],
      auth: { strategy: 'api-key', apiKeys: [randomBytes(32).toString('hex')] },
      runtimeTrust: { settingsFile: settings, workloadEvidenceFile: evidenceFile },
      features: { apiUpstreams: [{ id: 'inventory', kind: 'grpc', url: origin, destinationPolicy: 'loopback-only', timeoutMs: 2000,
        methods: [{ name: 'lookup', service, method }] }] } });

    async function startGateway() {
      gateway = new Gateway(await loadConfig(gatewayConfig));
      await gateway.start();
    }
    const route = '/api/v1/workload/api-upstreams';
    const post = (path: string, body: unknown) => fetch(base + route + path, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    const issue = (workload: string) => post('/challenge', { workload, argumentsDigest });
    async function signCapability(workload: string, key: HybridPrivateKey) {
      const response = await until(() => issue(workload), r => r.status === 200);
      const claim = await response.json() as Parameters<typeof workloadProofBytes>[0];
      return { claim, request: { nonce: claim.nonce, arguments: args, signature: hybridSign(key, workloadProofBytes(claim), 'native') } };
    }
    function revision() {
      const db = new (loadSqlite()!.DatabaseSync)(floorDb, { readOnly: true });
      try { return (db.prepare('SELECT revision FROM trust_floor WHERE id = 1').get() as { revision: number }).revision; }
      finally { db.close(); }
    }

    await startGateway();
    const old = await signCapability(oldBinding.id, f.regKey.privateKey);
    expect(old.claim).toMatchObject({ format: 2, keyVersion: 1, capabilityVersion: 1, workload: oldBinding.id });
    const firstResponse = await post('/call', old.request);
    expect(firstResponse.status).toBe(200);
    expect(await firstResponse.json()).toEqual({ success: true, result: { sku: 'demo', inStock: true } });
    await until(() => requests, n => n === 1);

    // Re-register the same scoped workload with a different key version, without touching the old pin.
    await sleep(1100); // Keep the shared register-role rate limit out of protocol assertions.
    const newPending = await enroll(oldActive, newTarget, nextKey);
    expect(newPending).toMatchObject({ state: 'Published', revision: 4 });
    const newActive = await transition('lifecycle', mutation(newPending, newTarget, 'activate'));
    expect(newActive).toMatchObject({ state: 'Published', revision: 5 });

    await gateway!.stop();
    gateway = undefined;
    // Keep an explicit old binding in the new config: denial below must come from witnessed
    // revocation, not merely from removing a binding or losing the pre-restart challenge cache.
    writeBindings([oldBinding, newBinding]);
    await startGateway();
    await until(revision, n => n === 5);
    const next = await signCapability(newBinding.id, nextKey.privateKey);
    expect(next.claim).toMatchObject({ format: 2, keyVersion: 2, capabilityVersion: 2, workload: newBinding.id });
    expect((await post('/call', next.request)).status).toBe(200);
    await until(() => requests, n => n === 2);
    const heldOld = await signCapability(oldBinding.id, f.regKey.privateKey);

    const revoked = await transition('revoke', mutation(newActive, oldTarget, 'revoke'));
    expect(revoked).toMatchObject({ state: 'Published', revision: 6 });
    await until(revision, n => n === 6);
    expect((await publication()).candidate.snapshot.keys).toMatchObject([
      { keyId: oldTarget.keyId, keyVersion: 1, status: 'revoked' },
      { keyId: newTarget.keyId, keyVersion: 2, status: 'active' },
    ]);
    expect((await post('/call', heldOld.request)).status).toBe(403);
    expect((await issue(oldBinding.id)).status).toBe(403);
    expect(requests).toBe(2);

    // Supplying the old key for an otherwise-current challenge cannot widen the new binding.
    const wrong = await signCapability(newBinding.id, f.regKey.privateKey);
    expect((await post('/call', wrong.request)).status).toBe(403);
    expect(requests).toBe(2);
    const allowed = await signCapability(newBinding.id, nextKey.privateKey);
    expect((await post('/call', allowed.request)).status).toBe(200);
    await until(() => requests, n => n === 3);
  }, 60_000);
});
