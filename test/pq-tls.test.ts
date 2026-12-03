import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerOptions } from 'node:https';
import { op, startFeatureGw, type FeatureGw } from './helpers/feature-gw.js';
import { mtlsFixtureDir } from './helpers/mtls-certs.js';
import { startSseServer, startStreamableHttpServer, startWebSocketServer, type RemoteServer } from './fixtures/remote-servers.js';
import { validateConfig } from '../src/config/loader.js';
import { certificateViolations, effectiveGroups, groupsSupported, probe, PqTlsSchema } from '../src/features/pq-tls.js';
import { X509Certificate } from 'node:crypto';
import type { GatewayConfig, McpServerConfig } from '../src/utils/types.js';

const GROUP = 'X25519MLKEM768';
const PQ = groupsSupported([GROUP]);
const gateways: FeatureGw[] = [];
const remotes: RemoteServer[] = [];

afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.stop()));
  await Promise.all(remotes.splice(0).map((r) => r.close()));
});

const pem = (name: string) => readFileSync(join(mtlsFixtureDir(), name), 'utf8');
const tlsOptions = (ecdhCurve: string, extra?: ServerOptions): ServerOptions => ({
  key: pem('srv.key'), cert: pem('srv.pem'), ecdhCurve, ...extra,
});
const cfg = (pq: GatewayConfig['postQuantumTls']) => ({ servers: [], postQuantumTls: pq }) as GatewayConfig;
const transports = { 'streamable-http': startStreamableHttpServer, sse: startSseServer, websocket: startWebSocketServer };
type Transport = keyof typeof transports;

async function remoteFor(transport: Transport, tls?: ServerOptions) {
  const r = await transports[transport]({ tls });
  remotes.push(r);
  return r;
}

const target = (transport: Transport, url: string): McpServerConfig => ({
  id: 'remote', name: 'Remote', transport, url, tls: { ca: pem('ca.pem') }, timeout: 2000, reconnect: { enabled: false },
});
async function gateway(server: McpServerConfig, policy: GatewayConfig['postQuantumTls'], extra: Partial<GatewayConfig> = {}) {
  const g = await startFeatureGw({ servers: [server], postQuantumTls: policy, ...extra });
  gateways.push(g);
  return g;
}

async function toolCount(g: FeatureGw): Promise<number> {
  const res = await fetch(`${g.base}/api/v1/tools`, { headers: op });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { total: number }).total;
}

async function echo(g: FeatureGw, signal?: AbortSignal): Promise<Response> {
  return fetch(`${g.base}/api/v1/tools/call`, {
    method: 'POST', headers: op, signal, body: JSON.stringify({ server: 'remote', tool: 'echo', arguments: { msg: 'verified' } }),
  });
}

describe('post-quantum upstream TLS', () => {
  it('validates group families and computes runtime-supported groups', () => {
    if (process.env.MGW_TEST_REQUIRE_NATIVE_PQ === '1') expect(PQ).toBe(true);
    for (const pqTls of [{ mode: 'always' }, { groups: ['bad group'] }, { mode: 'require', groups: ['X25519'] }, { classicalGroups: [GROUP] }]) {
      expect(() => validateConfig({ version: 13, servers: [], features: { pqTls } })).toThrow();
    }
    expect(groupsSupported(['X25519'])).toBe(true);
    expect(groupsSupported(['NOPE-KEM'])).toBe(false);
    expect(effectiveGroups(PqTlsSchema.parse({}))).toBe(PQ ? `${GROUP}:X25519:P-256` : 'X25519:P-256');
    expect(effectiveGroups(PqTlsSchema.parse({ mode: 'require' }))).toBe(PQ ? GROUP : undefined);
    expect(effectiveGroups(PqTlsSchema.parse({ mode: 'off' }))).toBeUndefined();
  });

  it('probes authenticated hybrid and classical peers, and checks certificate validity', async () => {
    const hybrid = await remoteFor('streamable-http', tlsOptions(PQ ? `${GROUP}:X25519` : 'X25519'));
    const classic = await remoteFor('streamable-http', tlsOptions('X25519:P-256'));
    const a = await probe(cfg({ mode: 'require' }), { ...target('streamable-http', hybrid.url), url: hybrid.url });
    const server = { ...target('streamable-http', classic.url), url: classic.url };
    const b = await probe(cfg({ mode: 'require', certificatePolicy: { maxValidityDays: 398 } }), server);
    expect(a.pq).toBe(PQ);
    expect(a.pqGroup).toBe(PQ ? GROUP : null);
    expect(b.pq).toBe(false);
    expect(b.pqError).toBeTruthy();
    expect(b.protocol).toBe('TLSv1.3');
    expect(b.classicalGroup).toBe('X25519');
    expect(b.certificate).toMatchObject({ keyType: 'ec', subject: expect.stringContaining('CN=srv') });
    expect(b.violations).toContain('upstream did not verify a hybrid handshake (mode: require)');
    expect(b.violations.some((v) => /validity \d+ days > 398/.test(v))).toBe(true);
    expect((await probe(cfg({ mode: 'prefer' }), server)).violations).toEqual([]);

    const leaf = new X509Certificate(pem('srv.pem'));
    const options = PqTlsSchema.parse({}).certificatePolicy;
    expect(certificateViolations(leaf.raw, options, Date.parse(leaf.validFrom) - 1).violations).toContain('certificate is not yet valid');
    expect(certificateViolations(leaf.raw, options, Date.parse(leaf.validTo)).violations).toContain('certificate expired');
  });

  it('rejects untrusted and wrong-name certificates in probes and on the live path', async () => {
    const r = await remoteFor('streamable-http', tlsOptions(PQ ? `${GROUP}:X25519` : 'X25519'));
    for (const tls of [undefined, { ca: pem('ca.pem'), servername: 'other.example' }]) {
      const server = { ...target('streamable-http', r.url), url: r.url, tls };
      const g = await gateway(server, { mode: 'prefer' });
      expect(await toolCount(g)).toBe(0);
      const status = await g.admin('pq-tls/probe', { server: server.id });
      expect(status.body.results[0]).toMatchObject({ pq: false, certificate: null, protocol: null });
    }
    expect(r.seenHeaders).toHaveLength(0);
  });

  it.each(Object.keys(transports) as Transport[])('enforces require and observes permitted fallback on %s', async (transport) => {
    const r = await remoteFor(transport, tlsOptions('X25519'));
    const server = target(transport, r.url);
    const strict = await gateway(server, { mode: 'require' });
    expect(await toolCount(strict)).toBe(0);
    expect(r.seenHeaders).toHaveLength(0);

    const compatible = await gateway(server, { mode: 'prefer' });
    expect(await toolCount(compatible)).toBeGreaterThan(0);
    expect((await echo(compatible)).status).toBe(200);
    await expect(strict.gw.mtls.fetchFor(server)(server.url!)).rejects.toThrow();
    expect((await compatible.admin('pq-tls')).body).toMatchObject({
      configured: true, mode: 'prefer', supported: PQ, openssl: process.versions.openssl,
      servers: [{ id: server.id, lastProbe: null, lastConnection: {
        status: 'Verified', protocol: 'TLSv1.3', group: 'X25519', keyExchange: 'classical', reason: 'classical-fallback',
      } }],
    });

    await strict.stop();
    expect((await echo(compatible)).status).toBe(200);
    expect((await compatible.admin('pq-tls/probe', { server: 'nope' })).status).toBe(404);
  });

  it.skipIf(!PQ).each(Object.keys(transports) as Transport[])('negotiates authenticated hybrid TLS on %s', async (transport) => {
    const ca = pem('ca.pem');
    const r = await remoteFor(transport, tlsOptions(GROUP, { ca, requestCert: true, rejectUnauthorized: true }));
    const server = target(transport, r.url);
    const g = await gateway(server, { mode: 'require' }, {
      mtls: { identity: { bundle: ca, cert: pem('cli.pem'), key: pem('cli.key') }, requireForAll: true },
    });
    expect(await toolCount(g)).toBeGreaterThan(0);
    expect((await echo(g)).status).toBe(200);
    expect((await g.admin('pq-tls')).body.servers[0].lastConnection).toMatchObject({
      status: 'Verified', protocol: 'TLSv1.3', group: GROUP, keyExchange: 'hybrid',
    });
    expect((await g.admin('pq-tls/probe', { server: server.id })).body).toMatchObject({ probed: 1, pq: 1 });
  });

  it('rejects a matching plaintext target, a TLS 1.2 peer and a certificate that fails live policy', async () => {
    const plain = await remoteFor('streamable-http');
    const old = await remoteFor('streamable-http', tlsOptions('X25519', { maxVersion: 'TLSv1.2' }));
    const longLived = await remoteFor('streamable-http', tlsOptions('X25519'));
    for (const [server, policy] of [
      [{ ...target('streamable-http', plain.url), tls: undefined }, { mode: 'require' }],
      [target('streamable-http', old.url), { mode: 'prefer' }],
      [target('streamable-http', longLived.url), { mode: 'prefer', certificatePolicy: { allowedKeyTypes: ['ed25519'] } }],
    ] as const) {
      const g = await gateway(server, PqTlsSchema.parse(policy));
      expect(await toolCount(g)).toBe(0);
    }
    for (const r of [plain, old, longLived]) expect(r.seenHeaders).toHaveLength(0);
  });

  it('applies the primary requirement to its configured replicas', async () => {
    const r = await remoteFor('streamable-http', tlsOptions('X25519'));
    const server = { ...target('streamable-http', r.url), replicas: [{ url: r.url }] };
    const g = await gateway(server, { mode: 'require', servers: [server.id] });
    expect(await toolCount(g)).toBe(0);
    expect(r.seenHeaders).toHaveLength(0);
    expect((await g.admin('pq-tls')).body.servers.map((s: { id: string }) => s.id)).toEqual(['remote', 'remote~1']);
  });

  it('rolls back an incompatible live policy change and keeps the previously committed session', async () => {
    const r = await remoteFor('streamable-http', tlsOptions('X25519'));
    const server = target('streamable-http', r.url);
    const g = await gateway(server, { mode: 'prefer' });
    const current = (await g.admin('pq-tls')).body;
    await expect(g.gw.reload({
      ...cfg({ mode: 'require' }), servers: [server], auth: { strategy: 'api-key', apiKeys: ['op'] },
    })).rejects.toThrow(/new config could not be connected/);
    expect((await g.admin('pq-tls')).body.mode).toBe(current.mode);
    expect(await toolCount(g)).toBeGreaterThan(0);
  });

  it.skipIf(!PQ).each(Object.keys(transports) as Transport[])('publishes a validated hybrid session on a %s policy reload', async (transport) => {
    const r = await remoteFor(transport, tlsOptions(`${GROUP}:X25519`));
    const server = target(transport, r.url);
    const g = await gateway(server, { mode: 'off' });
    const old = g.gw.generation;
    const auth = { strategy: 'api-key', apiKeys: ['op'] } as const;
    const next = { ...cfg({ mode: 'require' }), servers: [server], auth: { ...auth, apiKeys: [...auth.apiKeys] } };
    g.gw.faults = { 'commit:final': () => { throw new Error('rollback test'); } };
    await expect(g.gw.reload(next)).rejects.toThrow('rollback test');
    expect(g.gw.generation.id).toBe(old.id);
    expect((await echo(g)).status).toBe(200);

    g.gw.faults = undefined;
    await g.gw.reload(next);
    expect(g.gw.generation.id).toBeGreaterThan(old.id);
    expect(g.gw.generation.upstreamTlsRevision).not.toBe(old.upstreamTlsRevision);
    expect((await echo(g)).status).toBe(200);
    expect((await g.admin('pq-tls')).body).toMatchObject({
      mode: 'require', servers: [{ lastConnection: { status: 'Verified', group: GROUP } }],
    });
  });

  it.skipIf(!PQ)('lets earlier pinned generations finish before closing their TLS pools', async () => {
    const r = await remoteFor('streamable-http', tlsOptions(`${GROUP}:X25519`));
    const server = target('streamable-http', r.url);
    const auth = { strategy: 'api-key' as const, apiKeys: ['op', 'tls-approver'] };
    const g = await gateway(server, { mode: 'prefer' }, {
      auth,
      policy: { rules: [{ name: 'approve-echo', effect: 'approve', tools: ['echo'] }], approval: { timeoutSeconds: 30 } },
    });
    const original = g.gw.generation;
    const oldManager = g.gw.mtls;
    const controller = new AbortController();
    const held = echo(g, controller.signal);
    try {
      let approvalId: string | undefined;
      await expect.poll(async () => {
        const res = await fetch(`${g.base}/api/v1/approvals`, { headers: op });
        const body = await res.json() as { pending: { id: string }[] };
        approvalId = body.pending[0]?.id;
        return approvalId;
      }).toBeDefined();
      await g.gw.reload({ ...cfg({ mode: 'prefer' }), servers: [server], auth });
      expect(g.gw.mtls).toBe(oldManager);
      expect(g.gw.generation.id).toBeGreaterThan(original.id);
      await g.gw.reload({ ...cfg({ mode: 'require' }), servers: [server], auth });
      expect(g.gw.mtls).not.toBe(oldManager);
      const approve = await fetch(`${g.base}/api/v1/approvals/${approvalId!}/approve`, {
        method: 'POST', headers: { ...op, authorization: 'Bearer tls-approver' }, body: '{}',
      });
      expect(approve.status).toBe(200);
      expect((await held).status).toBe(200);
      expect((await echo(g)).status).toBe(200);
    } finally {
      controller.abort();
      await held.catch(() => undefined);
    }
  });
});
