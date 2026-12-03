import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerOptions } from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';
import { PqTlsSchema } from '../src/features/schemas/pq-tls.js';
import { groupsSupported } from '../src/security/pq-transport.js';
import type { GatewayConfig, McpServerConfig } from '../src/utils/types.js';
import { op, startFeatureGw, type FeatureGw } from './helpers/feature-gw.js';
import { mtlsFixtureDir } from './helpers/mtls-certs.js';
import { startStreamableHttpServer, type RemoteServer } from './fixtures/remote-servers.js';

const GROUP = 'X25519MLKEM768';
const PQ = groupsSupported([GROUP]);
const remotes: RemoteServer[] = [];
const gateways: FeatureGw[] = [];

afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.stop()));
  await Promise.all(remotes.splice(0).map((r) => r.close()));
});

const pem = (name: string) => readFileSync(join(mtlsFixtureDir(), name), 'utf8');

async function remote(ecdhCurve?: string) {
  const tls: ServerOptions | undefined = ecdhCurve
    ? { key: pem('srv.key'), cert: pem('srv.pem'), ecdhCurve, minVersion: 'TLSv1.3' }
    : undefined;
  const r = await startStreamableHttpServer({ tls });
  remotes.push(r);
  return r;
}

function target(r: RemoteServer): McpServerConfig {
  return {
    id: 'remote', name: 'Remote', transport: 'streamable-http', url: r.url,
    ...(r.url.startsWith('https:') ? { tls: { ca: pem('ca.pem') } } : {}),
    timeout: 2000, reconnect: { enabled: false },
  };
}

function settings(mode: 'off' | 'require' = 'off', profile: 'hybrid-required' | 'classic' = 'hybrid-required'): NonNullable<GatewayConfig['postQuantumTls']> {
  return {
    mode,
    runtimePolicy: {
      layers: [
        { id: 'global', version: 1, profile },
        { id: 'remote-classic', version: 1, selector: { upstream: 'remote' }, profile: 'classic' },
      ],
    },
  };
}

async function start(server: McpServerConfig, config: GatewayConfig['postQuantumTls']) {
  const g = await startFeatureGw({ servers: [server], postQuantumTls: config });
  gateways.push(g);
  return g;
}

async function toolCount(g: FeatureGw) {
  const res = await fetch(`${g.base}/api/v1/tools`, { headers: op });
  expect(res.ok).toBe(true);
  return (await res.json() as { total: number }).total;
}

async function echo(g: FeatureGw) {
  return fetch(`${g.base}/api/v1/tools/call`, {
    method: 'POST', headers: op,
    body: JSON.stringify({ server: 'remote', tool: 'echo', arguments: { msg: 'trusted' } }),
  });
}

describe('Phase III upstream crypto policy integration', () => {
  it('does not let a narrower Classic selector weaken global Hybrid Required on a live TLS connection', async () => {
    const peer = await remote('X25519');
    const g = await start(target(peer), settings());
    expect(await toolCount(g)).toBe(0);
    expect((await echo(g)).ok).toBe(false);
    expect(peer.seenHeaders).toHaveLength(0);
  });

  it.skipIf(!PQ)('serves a real tool through a verified hybrid upstream', async () => {
    const peer = await remote(GROUP);
    const server = target(peer);
    const g = await start(server, settings());
    expect(await toolCount(g)).toBeGreaterThan(0);
    const response = await echo(g);
    expect(response.ok).toBe(true);
    expect(JSON.stringify(await response.json())).toContain('trusted');
    const observation = g.gw.mtls.observation(server);
    expect(observation).toMatchObject({
      status: 'Verified', group: GROUP, keyExchange: 'hybrid', policyMode: 'require',
      effectiveProfile: 'hybrid-required', tlsPolicyRevision: 0,
    });
    expect(observation?.policyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const diag = await fetch(`${g.base}/api/v1/admin/pq-tls`, { headers: op });
    expect(diag.ok).toBe(true);
    expect(await diag.json()).toMatchObject({ runtimePolicyConfigured: true, servers: [{
      runtimePolicy: { state: 'Configured', fingerprint: observation?.policyFingerprint },
      lastConnection: { status: 'Verified' },
    }] });
  });

  it('applies Hybrid Required even when the legacy mode is off and the upstream URL is plaintext', async () => {
    const peer = await remote();
    const g = await start(target(peer), settings());
    expect(await toolCount(g)).toBe(0);
    expect(peer.seenHeaders).toHaveLength(0);
  });

  it('does not let a Classic runtime layer weaken existing legacy require', async () => {
    const peer = await remote('X25519');
    const g = await start(target(peer), settings('require', 'classic'));
    expect(await toolCount(g)).toBe(0);
    expect(peer.seenHeaders).toHaveLength(0);
  });

  it.skipIf(!PQ)('applies the primary TLS policy to a replica with a distinct configured origin', async () => {
    const peer = await remote(GROUP);
    const replica = await remote('X25519');
    const config = PqTlsSchema.parse({ mode: 'off', runtimePolicy: { layers: [
      { id: 'global', version: 1, profile: 'classic' },
      { id: 'primary', version: 1, profile: 'hybrid-required', selector: { upstream: 'remote' } },
    ] } });
    const g = await start({ ...target(peer), replicas: [{ url: replica.url }] }, config);
    expect((await echo(g)).ok).toBe(true);
    expect(replica.seenHeaders).toHaveLength(0);
  });

  it('pins the authenticated hostname before sending any MCP request', async () => {
    const peer = await remote('X25519');
    const config = { mode: 'off', runtimePolicy: { layers: [
      { id: 'global', version: 1, profile: 'classic', allowedPeerIdentities: ['not-the-peer.example'] },
    ] } } as const;
    const g = await start(target(peer), PqTlsSchema.parse(config));
    expect(await toolCount(g)).toBe(0);
    expect(peer.seenHeaders).toHaveLength(0);
  });

  it('fails schema validation for policy scopes and providers this adapter cannot enforce', () => {
    const global = { id: 'global', version: 1, profile: 'classic' };
    const valid = { mode: 'off', runtimePolicy: { layers: [global] } };
    expect(PqTlsSchema.safeParse(valid).success).toBe(true);
    for (const invalid of [
      { ...global, approvedProviders: ['unknown-provider'] },
      { ...global, requireMutualAuthentication: true },
      { ...global, profile: 'pqc-native' },
    ]) expect(PqTlsSchema.safeParse({ ...valid, runtimePolicy: { layers: [invalid] } }).success).toBe(false);
    expect(PqTlsSchema.safeParse({ ...valid, runtimePolicy: { layers: [global, { ...global, id: 'tenant', selector: { tenant: 'org' } }] } }).success).toBe(false);
  });

  it('keeps the generation and serving session when an incompatible runtime-policy reload is rejected', async () => {
    const peer = await remote('X25519');
    const server = target(peer);
    const g = await start(server, { mode: 'prefer' });
    const old = g.gw.generation;
    expect((await echo(g)).ok).toBe(true);
    await expect(g.gw.reload({
      servers: [server], postQuantumTls: settings(), auth: { strategy: 'api-key', apiKeys: ['op'] },
    })).rejects.toThrow();
    expect(g.gw.generation.id).toBe(old.id);
    expect(g.gw.generation.upstreamTlsRevision).toBe(old.upstreamTlsRevision);
    expect((await echo(g)).ok).toBe(true);
  });
});
