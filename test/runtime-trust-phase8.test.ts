import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initializeRuntimeTrust, RuntimeTrust } from '../src/security/runtime-trust.js';
import { verifyFreshness } from '../src/security/trust-freshness.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { startStreamableHttpServer, type RemoteServer } from './fixtures/remote-servers.js';
import { cli, deployment, port, seal, stop } from './helpers/witness-deployment.js';

let d: Awaited<ReturnType<typeof deployment>> | undefined;
let upstream: RemoteServer | undefined;
let runtime: RuntimeTrust | undefined;
const children: ChildProcess[] = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map(stop));
  runtime?.stop(); runtime = undefined;
  await upstream?.close(); upstream = undefined;
  await d?.close(); d = undefined;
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

describe.skipIf(process.platform === 'win32')('Phase VIII runtime witness enforcement on protected POSIX storage', () => {
  it('gates two Gateway processes, rechecks an existing MCP session and preserves the floor across restarts', async () => {
    const f = d = await deployment();
    // Distinct keys and TLS endpoints are provisioned by the production CLI fixture. This slice binds an API-key
    // principal to an independently registered agent-identity record; it does not claim per-request key possession.
    const scope = { ...f.scope, tenant: 'team', purpose: 'agent-identity' };
    const target = { ...f.target, ...scope };
    const acfg = { ...f.acfg, operators: f.acfg.operators.map(o => o.scope ? { ...o, scope } : o),
      independentWitness: { roots: f.roots, endpoint: f.endpoints.wsubmit } };
    seal(f.ac, acfg);
    cli('pq', 'authority', 'migrate', f.ac, '--commit', '--json');
    cli('pq', 'witness', 'init', f.wc, '--json');
    let witness = await f.start('witness');
    const authority = await f.start('authority');
    await expect(f.call('read', '/v2/published')).rejects.toThrow();
    const terminal = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    const initialPin = { revision: 1, receiptDigest: hash(terminal.receipt) };
    expect(await f.call('read', '/v2/published')).toEqual(initialPin);
    const nonce = randomBytes(32).toString('base64url');
    const observed = await f.call('wread', '/v2/freshness', { nonce });
    expect(verifyFreshness(observed.freshness, terminal, nonce, f.roots, Date.now(), 1000).expires).toBeGreaterThan(Date.now());
    expect(() => verifyFreshness(observed.freshness, terminal, randomBytes(32).toString('base64url'), f.roots, Date.now(), 1000)).toThrow();
    expect(() => verifyFreshness(observed.freshness, terminal, nonce, f.roots, Date.now() + 20000, 1000)).toThrow();
    const wrongProof = structuredClone(observed.freshness);
    delete wrongProof.signature.mldsa;
    expect(() => verifyFreshness(wrongProof, terminal, nonce, f.roots, Date.now(), 1000)).toThrow();

    const register = await f.call('register', '/v1/transition', { ...f.register(terminal.receipt.payload.snapshotDigest), target });
    expect(register.revision).toBe(2);

    const r = upstream = await startStreamableHttpServer();
    const key = randomBytes(32).toString('hex'), otherKey = randomBytes(32).toString('hex'), adminKey = randomBytes(32).toString('hex');
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + key };
    const replicas = await Promise.all([1, 2].map(async n => {
      const dir = f.directory('replica-' + n), settingsFile = join(dir, 'trust.json'), configFile = join(dir, 'gateway.json');
      const p = await port();
      const base = 'http://127.0.0.1:' + p;
      seal(settingsFile, { roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread, floorDb: join(dir, 'floor.sqlite'),
        initialPin, maxAgeMs: 4000, bindings: [{ client: 'key:integration', tenant: 'team', subject: target.subject, keyId: target.keyId, keyVersion: 1 },
          { client: 'key:unbound', tenant: 'other', subject: target.subject, keyId: target.keyId, keyVersion: 1 }] });
      expect(cli('pq', 'trust', 'init-runtime', settingsFile, '--json')).toEqual({ ok: true, revision: 1 });
      seal(configFile, { version: 13, host: '127.0.0.1', port: p, logLevel: 'error', monitor: { requestLog: false },
        auth: { strategy: 'api-key', apiKeys: [{ name: 'integration', key }, { name: 'unbound', key: otherKey }, { name: 'operator', key: adminKey }] },
        runtimeTrust: { settingsFile }, tenants: [
          { id: 'team', servers: ['target'], members: [{ client: 'key:integration', role: 'admin' }] },
          { id: 'other', servers: ['target'], members: [{ client: 'key:unbound', role: 'admin' }] },
        ], servers: [{ id: 'target', name: 'target', transport: 'streamable-http', url: r.url, maxConcurrency: 1 }],
        cache: { rules: [{ tools: ['echo'], ttlSeconds: 60, scope: 'shared' }] },
        features: { apiUpstreams: [{ id: 'alternate', kind: 'grpc', url: new URL(r.url).origin, destinationPolicy: 'loopback-only',
          methods: [{ name: 'lookup', service: 'example.Inventory', method: 'Lookup' }] }] } });
      const boot = async () => {
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'start', '--no-watch', '--config', configFile], { stdio: ['ignore', 'ignore', 'pipe'] });
        children.push(child);
        let err = '';
        child.stderr!.on('data', chunk => { err += chunk.toString(); });
        try { await until(() => fetch(base + '/api/v1/tools', { headers }), response => response.ok); }
        catch (e) { throw new Error(err, { cause: e }); }
        return child;
      };
      return { base, boot, floor: join(dir, 'floor.sqlite') };
    }));
    const first = await replicas[0]!.boot();
    await replicas[1]!.boot();
    const rest = (base: string, token = key) => fetch(base + '/api/v1/tools/call', { method: 'POST',
      headers: { ...headers, authorization: 'Bearer ' + token },
      body: JSON.stringify({ server: 'target', tool: 'echo', arguments: { msg: 'phase-eight' } }) });

    const before = r.seenHeaders.length;
    expect((await rest(replicas[0]!.base)).ok).toBe(false);
    expect(r.seenHeaders.length).toBe(before);
    const activate = await f.call('lifecycle', '/v1/transition', { action: 'activate', operationId: 'act', expectedRevision: 2,
      expectedSnapshotDigest: register.snapshotDigest, target });
    expect(activate.revision).toBe(3);
    await Promise.all(replicas.map(x => until(() => rest(x.base), x => x.ok)));
    expect((await rest(replicas[0]!.base, otherKey)).ok).toBe(false);
    const beforeAlternative = r.seenHeaders.length;
    const alternative = await fetch(replicas[0]!.base + '/api/v1/admin/api-upstreams/call', {
      method: 'POST', headers: { ...headers, authorization: 'Bearer ' + adminKey },
      body: JSON.stringify({ tool: 'alternate.lookup', arguments: {} }),
    });
    expect(alternative.status).toBe(403);
    expect(await alternative.text()).toContain('Strict runtime trust does not authorize API upstream dispatch');
    expect(r.seenHeaders.length).toBe(beforeAlternative);

    const rpc = (session: string | null, message: Record<string, unknown>) => fetch(replicas[1]!.base + '/mcp', {
      method: 'POST', headers: { ...headers, accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
    const init = await rpc(null, { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'phase8', version: '1' }, capabilities: {} } });
    const session = init.headers.get('mcp-session-id');
    expect(session).toBeTruthy();
    await init.text();
    await (await rpc(session, { method: 'notifications/initialized' })).text();
    const tools = await (await rpc(session, { id: 20, method: 'tools/list', params: {} })).text();
    const listed = JSON.parse(tools.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? tools);
    const toolName = listed.result.tools.find((t: { name: string }) => t.name.endsWith('echo')).name;
    const mcpCall = (id: number) => rpc(session, { id, method: 'tools/call', params: { name: toolName, arguments: { msg: 'phase-eight' } } }).then(x => x.text());
    expect(await mcpCall(2)).toContain('echo:phase-eight');
    await stop(witness);
    await until(async () => (await rest(replicas[0]!.base)).text(), body => body.includes('runtime-trust-unavailable') || body.includes('runtime-trust-expired'));
    const duringOutage = r.seenHeaders.length;
    expect((await rest(replicas[0]!.base)).ok).toBe(false);
    expect(r.seenHeaders.length).toBe(duringOutage);
    witness = await f.start('witness');
    await Promise.all(replicas.map(x => until(() => rest(x.base), x => x.ok)));

    const beforeSlow = r.seenHeaders.length;
    const slow = fetch(replicas[0]!.base + '/api/v1/tools/call', { method: 'POST', headers,
      body: JSON.stringify({ server: 'target', tool: 'slow', arguments: { ms: 4500 } }) });
    await until(async () => r.seenHeaders.length, count => count > beforeSlow);
    const queued = rest(replicas[0]!.base);
    await sleep(100);
    const revoked = await f.call('revoke', '/v1/transition', { action: 'revoke', operationId: 'rev', expectedRevision: 3,
      expectedSnapshotDigest: activate.snapshotDigest, target });
    expect(revoked.revision).toBe(4);
    await until(async () => (await rest(replicas[1]!.base)).text(), body => body.includes('runtime-trust-key-ineligible'));
    expect((await slow).ok).toBe(true);
    const deniedWhileQueued = await (await queued).text();
    expect(deniedWhileQueued).toContain('Runtime trust refused upstream dispatch');
    expect(deniedWhileQueued).toContain('runtime-trust-key-ineligible');
    const after = r.seenHeaders.length;
    expect((await rest(replicas[0]!.base)).ok).toBe(false);
    expect(await mcpCall(3)).toContain('Runtime trust refused');
    expect(r.seenHeaders.length).toBe(after);

    for (const replica of replicas) {
      const db = new (loadSqlite()!.DatabaseSync)(replica.floor);
      try { expect(db.prepare('SELECT revision FROM trust_floor').all()).toEqual([{ revision: 4 }]); } finally { db.close(); }
    }
    // Restart the replica reader against the existing persisted floor, not a new bootstrap.
    await stop(first);
    const settings = join(f.dir, 'replica-1', 'trust.json');
    expect(() => initializeRuntimeTrust(settings)).toThrow();
    runtime = new RuntimeTrust(settings);
    expect(runtime.refuse('key:integration', 'team', true)).toBe('runtime-trust-unavailable');
    expect(runtime.refuse('key:integration', 'other', true)).toBe('runtime-trust-binding-required');
    runtime.start();
    await until(async () => runtime?.status(), state => state?.fresh === true && state.revision === 4);
    expect(runtime.refuse('key:integration', 'team', true)).toBe('runtime-trust-key-ineligible');
    runtime.stop();
    await stop(witness);
    await replicas[0]!.boot();
    expect((await rest(replicas[0]!.base)).ok).toBe(false);
    await stop(authority);
    expect((await rest(replicas[1]!.base)).ok).toBe(false);
  }, 60000);
});
