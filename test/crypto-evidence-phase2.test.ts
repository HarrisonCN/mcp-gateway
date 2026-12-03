import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { MtlsManager } from '../src/security/mtls.js';
import { PqTlsSchema } from '../src/features/schemas/pq-tls.js';
import { compilePqTls } from '../src/security/pq-transport.js';
import { mtlsFixtureDir } from './helpers/mtls-certs.js';

const pem = (name: string) => readFileSync(join(mtlsFixtureDir(), name), 'utf8');
const policy = compilePqTls(PqTlsSchema.parse({ mode: 'prefer' }))!;

async function remote() {
  const instance = createServer({ cert: pem('srv.pem'), key: pem('srv.key'), ecdhCurve: 'X25519' }, (_req, res) => res.end('hello'));
  await new Promise<void>((done, fail) => {
    instance.once('error', fail);
    instance.listen(0, '127.0.0.1', done);
  });
  const server = { id: 'remote', url: `https://127.0.0.1:${(instance.address() as AddressInfo).port}/`, tls: { ca: pem('ca.pem') } };
  return {
    instance, server,
    close: () => new Promise<void>((done, fail) => {
      instance.close((err) => err ? fail(err) : done());
      instance.closeAllConnections();
    }),
  };
}

describe('live upstream TLS evidence', () => {
  it('records an authenticated connection, not a probe, and expires the observation', async () => {
    const r = await remote();
    let now = Date.now();
    const m = new MtlsManager(() => undefined, undefined, () => now, policy);
    try {
      const probe = await m.probeFor(r.server, policy(r.server)!);
      expect(probe.violations).toHaveLength(0);
      expect(m.observation(r.server)).toBeUndefined();
      const f = m.fetchFor(r.server);
      expect(await (await f(r.server.url)).text()).toBe('hello');
      const evidence = m.observation(r.server);
      expect(evidence).toMatchObject({
        origin: new URL(r.server.url).origin, status: 'Verified', policyMode: 'prefer', evidenceSource: 'live-upstream-tls',
        protocol: 'TLSv1.3', group: 'X25519', keyExchange: 'classical', certificateValidation: 'Verified',
        verifiedPeer: { kind: 'hostname', id: '127.0.0.1' }, sessionResumed: false, mutualAuthentication: 'Unknown',
      });
      expect(evidence?.connectionId).toBeTruthy();
      expect(evidence?.cipherSuite).toMatch(/^TLS_/);
      expect(m.observation({ ...r.server, tls: { ...r.server.tls, servername: 'localhost' } })).toBeUndefined();
      expect(m.observation({ ...r.server, tls: { ...r.server.tls, clientCert: false } })).toBeUndefined();
      const second = new MtlsManager(() => undefined, undefined, () => now, policy);
      expect(second.observation(r.server)).toBeUndefined();
      now = Date.parse(evidence!.expiresAt);
      expect(m.observation(r.server)).toBeUndefined();
    } finally {
      m.stop();
      await r.close();
    }
  });

  it('reports the actual verified SPIFFE URI rather than the configured matcher', async () => {
    const r = await remote();
    const m = new MtlsManager(() => undefined, undefined, undefined, policy);
    try {
      const server = { ...r.server, tls: { ...r.server.tls, spiffeId: 'spiffe://example.org/ns/tools/sa/*' } };
      expect(await (await m.fetchFor(server)(server.url)).text()).toBe('hello');
      expect(m.observation(server)?.verifiedPeer).toEqual({ kind: 'spiffe', id: 'spiffe://example.org/ns/tools/sa/search' });
    } finally {
      m.stop();
      await r.close();
    }
  });

  it('removes an observation when the corresponding socket closes', async () => {
    const r = await remote();
    const m = new MtlsManager(() => undefined, undefined, undefined, policy);
    try {
      expect(await (await m.fetchFor(r.server)(r.server.url)).text()).toBe('hello');
      expect(m.observation(r.server)?.connectionId).toBeTruthy();
      r.instance.closeAllConnections();
      await vi.waitFor(() => expect(m.observation(r.server)).toBeUndefined());
    } finally {
      m.stop();
      await r.close();
    }
  });

  it('invalidates observations on identity rotation and records a new connection independently', async () => {
    const r = await remote();
    const material = (name: string) => ({ cert: pem(name + '.pem'), key: pem(name + '.key'), bundle: pem('ca.pem') });
    let identity = material('cli');
    const m = new MtlsManager(() => ({ identity }), undefined, undefined, policy);
    try {
      const f = m.fetchFor(r.server);
      await (await f(r.server.url)).text();
      const previous = m.observation(r.server)?.connectionId;
      expect(previous).toBeTruthy();
      identity = material('cli2');
      expect(m.reload()).toBe(true);
      expect(m.observation(r.server)).toBeUndefined();
      await (await f(r.server.url)).text();
      const current = m.observation(r.server)?.connectionId;
      expect(current).toBeTruthy();
      expect(current).not.toBe(previous);
      m.stop();
      expect(m.observation(r.server)).toBeUndefined();
    } finally {
      m.stop();
      await r.close();
    }
  });
});
