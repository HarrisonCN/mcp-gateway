/**
 * Zero-trust upstream connections: mTLS with SPIFFE identities and certificate rotation (4.5).
 *
 * ```yaml
 * mtls:
 *   identity:                       # the gateway's own X.509-SVID (e.g. written by spiffe-helper / SPIRE agent)
 *     cert: /run/spire/svid.pem
 *     key: /run/spire/svid_key.pem
 *     bundle: /run/spire/bundle.pem # trust bundle (CA certificates) for upstream servers
 *   reloadIntervalSeconds: 60       # re-read the files; a changed certificate is rotated in without a restart
 * servers:
 *   - id: search
 *     url: https://search.internal:8443/mcp
 *     tls:
 *       spiffeId: spiffe://example.org/ns/tools/sa/search   # required peer identity (globs allowed)
 * ```
 *
 * Upstream HTTPS connections of a server with `tls` (or of every HTTPS server when `mtls.requireForAll`) present the
 * gateway's certificate and verify the peer against the trust bundle; with `spiffeId` the peer's URI SAN must match
 * (hostname checks are replaced by the workload identity). Files are re-read every `reloadIntervalSeconds`; a new
 * certificate replaces the connection pool so new connections use it, and the rotation is logged and reported.
 *
 * @module security/mtls
 */

import { createHash, createPrivateKey, randomUUID, X509Certificate } from 'crypto';
import { readFileSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { checkServerIdentity, connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import type { ClientOptions as WebSocketOptions } from 'ws';
import type { Agent, buildConnector } from 'undici';
// 13.0: undici (~95 modules) is required on first use — only gateways with mTLS / PQ-TLS upstreams pay for it.
let undiciMod: typeof import('undici') | undefined;
const undici = (): typeof import('undici') => (undiciMod ??= createRequire(import.meta.url)('undici') as typeof import('undici'));
import { globToRegExp } from '../utils/tool-filter.js';
import { logger } from '../utils/logger.js';
import { inspectHandshake, type ActivePqTlsPolicy } from './pq-transport.js';

export interface MtlsIdentityConfig {
  /** PEM certificate chain (path, or inline PEM). */
  cert: string;
  /** PEM private key (path, or inline PEM). */
  key: string;
  /** PEM CA bundle used to verify upstream servers (path, or inline PEM). */
  bundle?: string;
}

export interface MtlsConfig {
  identity?: MtlsIdentityConfig;
  /** Re-read identity files this often (default 60; 0 disables). */
  reloadIntervalSeconds?: number;
  /** Use mTLS for every HTTPS upstream, not only servers with `tls`. */
  requireForAll?: boolean;
  /** Warn when the identity certificate expires within this many hours (default 24). */
  expiryWarningHours?: number;
}

export interface ServerTlsConfig {
  /** Expected SPIFFE ID of the upstream (URI SAN); globs allowed. */
  spiffeId?: string;
  /** Override the CA bundle for this server. */
  ca?: string;
  /** SNI / hostname to verify when no `spiffeId` is set. */
  servername?: string;
  /** Present the gateway identity (default true when `mtls.identity` is set). */
  clientCert?: boolean;
}

export type FetchLike = typeof globalThis.fetch;
type Upstream = { transport?: import('../utils/types.js').ServerTransport; id: string; replicaOf?: string; url?: string; tls?: ServerTlsConfig; timeout?: number };
type Handshake = ReturnType<typeof inspectHandshake>;
type TlsObservation = {
  origin: string;
  at: string;
  expiresAt: string;
  evidenceSource: 'live-upstream-tls';
  policyMode: ActivePqTlsPolicy['mode'];
  policyFingerprint?: string;
  tlsPolicyRevision?: number;
  effectiveProfile?: NonNullable<ActivePqTlsPolicy['runtime']>['profile'];
  connectionId?: string;
  cipherSuite?: string;
  verifiedPeer?: { kind: 'hostname' | 'spiffe'; id: string };
  certificateValidation?: 'Verified';
  sessionResumed?: boolean;
  // Node's client-side socket cannot prove the server required or accepted a client identity.
  mutualAuthentication?: 'Unknown';
  status: 'Verified' | 'Unknown' | 'Failed';
  protocol: Handshake['protocol'];
  group: Handshake['group'];
  keyExchange: Handshake['keyExchange'];
  certificate?: Pick<NonNullable<Handshake['certificate']>, 'keyType' | 'signature' | 'validTo'>;
  reason?: 'classical-fallback' | 'group-unavailable' | 'handshake-failed' | 'policy-rejected';
};
const OBSERVATION_TTL_MS = 5 * 60_000;
const OBSERVATION_MAX = 1024;
type ObservationEntry = { observedAt: number; expiresAt: number; binding: string; value: TlsObservation };
type HandshakeObservation = Omit<TlsObservation, 'origin' | 'at' | 'expiresAt' | 'evidenceSource' | 'policyMode'>;

/** URL hostname for dialing and certificate verification, including IPv6 literals. */
const hostnameOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');
const encrypted = (url: URL) => url.protocol === 'https:' || url.protocol === 'wss:';

/** Load a PEM from inline text or a file path. */
export function loadPem(v: string, baseDir: string): string {
  if (v.includes('-----BEGIN')) return v;
  return readFileSync(isAbsolute(v) ? v : resolve(baseDir, v), 'utf8');
}

/** SPIFFE IDs (URI SANs starting with `spiffe://`) of a certificate. */
export function spiffeIdsOf(cert: X509Certificate | { subjectaltname?: string }): string[] {
  const san = cert instanceof X509Certificate ? (cert.subjectAltName ?? '') : (cert.subjectaltname ?? '');
  return splitSan(san)
    .filter((p) => p.startsWith('URI:spiffe://'))
    .map((p) => p.slice(4));
}

/**
 * Split a Node `subjectaltname` string into entries. Node JSON-quotes values that contain `,` / `"`
 * (`URI:"spiffe://a, URI:spiffe://b"`); a naive split on `, ` would turn such a single value into a
 * forged second entry (10.1 hardening). Quoted entries are kept whole and, since a SPIFFE ID can
 * never contain those characters, never yield a SPIFFE ID.
 */
export function splitSan(san: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < san.length; i++) {
    const ch = san[i]!;
    if (quoted) {
      cur += ch;
      if (ch === '\\') cur += san[++i] ?? '';
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

export function spiffeMatches(pattern: string, ids: string[]): boolean {
  const re = globToRegExp(pattern);
  return ids.some((id) => re.test(id));
}

export interface IdentityStatus {
  spiffeId?: string;
  subject: string;
  notAfter: string;
  fingerprint: string;
  expiresInHours: number;
  loadedAt: string;
  rotations: number;
  error?: string;
}

export class MtlsManager {
  private material?: { cert: string; key: string; bundle?: string; hash: string; x509: X509Certificate };
  private agents = new Map<string, Agent>();
  private rotations = 0;
  private loadedAt = 0;
  private error?: string;
  private timer?: NodeJS.Timeout;
  private readonly peers = new Map<string, { spiffeIds: string[]; at: string }>();
  private readonly observations = new Map<string, ObservationEntry>();
  private materialRevision = 0;
  private stopped = false;

  constructor(
    private readonly config: () => MtlsConfig | undefined,
    private readonly baseDir: () => string = () => process.cwd(),
    private readonly now: () => number = Date.now,
    private readonly pqPolicy?: (server: Upstream) => ActivePqTlsPolicy | undefined,
  ) {}

  get enabled(): boolean {
    return !!this.config()?.identity;
  }

  /** (Re)load the identity; returns true when the certificate changed. */
  reload(): boolean {
    const id = this.config()?.identity;
    if (!id) {
      if (this.material) this.invalidateObservations();
      this.material = undefined;
      return false;
    }
    try {
      const cert = loadPem(id.cert, this.baseDir());
      const key = loadPem(id.key, this.baseDir());
      const bundle = id.bundle ? loadPem(id.bundle, this.baseDir()) : undefined;
      const hash = createHash('sha256').update(cert).update(key).update(bundle ?? '').digest('hex');
      if (this.material?.hash === hash) {
        this.error = undefined;
        return false;
      }
      const x509 = new X509Certificate(cert);
      if (!x509.checkPrivateKey(createPrivateKeyFromPem(key))) throw new Error('identity key does not match the certificate');
      const first = !this.material;
      this.invalidateObservations();
      this.material = { cert, key, bundle, hash, x509 };
      this.loadedAt = this.now();
      this.error = undefined;
      const old = this.agents;
      this.agents = new Map();
      for (const a of old.values()) void a.close().catch(() => undefined);
      if (!first) {
        this.rotations++;
        logger.info(`mTLS identity rotated (${spiffeIdsOf(x509)[0] ?? x509.subject}, valid until ${x509.validTo})`);
      }
      const hours = (Date.parse(x509.validTo) - this.now()) / 3_600_000;
      if (hours < (this.config()?.expiryWarningHours ?? 24)) logger.warn(`mTLS identity certificate expires in ${Math.max(0, Math.round(hours))}h`);
      return !first;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      logger.error(`mTLS identity not loaded: ${this.error}`);
      return false;
    }
  }

  start(): void {
    this.stopped = false;
    this.reload();
    const s = this.config()?.reloadIntervalSeconds ?? 60;
    if (this.timer || !this.enabled || s <= 0) return;
    this.timer = setInterval(() => this.reload(), s * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.stopped = true;
    for (const a of this.agents.values()) void a.destroy().catch(() => undefined);
    this.agents.clear();
    this.material = undefined;
    this.error = undefined;
    this.peers.clear();
    this.invalidateObservations();
  }

  /** Does this upstream have an mTLS or peer certificate configuration? */
  applies(server: Upstream): boolean {
    return !!server.url && encrypted(new URL(server.url)) && (!!server.tls || !!this.config()?.requireForAll);
  }

  private transportPolicy(server: Upstream, url: URL): ActivePqTlsPolicy | undefined {
    const policy = this.pqPolicy?.(server);
    if (!encrypted(url)) {
      if (policy?.runtime || policy?.mode === 'require' || server.tls) throw new Error(`TLS is required for upstream "${server.id}"`);
      return undefined;
    }
    if (policy && !policy.groups) throw new Error(`No approved TLS groups are available for upstream "${server.id}"`);
    return policy;
  }

  private connectionOptions(server: Upstream, url: URL, policy?: ActivePqTlsPolicy, recordPeer = true): ConnectionOptions {
    const tls = server.tls ?? {};
    const mtls = this.applies(server);
    if (mtls && !this.material && this.enabled) this.reload();
    const m = mtls ? this.material : undefined;
    const required = !!this.config()?.requireForAll;
    if ((mtls && this.enabled && !m) || (required && (!m || tls.clientCert === false))) {
      throw new Error(`mTLS identity is not loaded or enabled for "${server.id}"`);
    }
    const ca = tls.ca ? loadPem(tls.ca, this.baseDir()) : m?.bundle;
    const servername = tls.servername ?? hostnameOf(url);
    return {
      ...(ca ? { ca } : {}),
      ...(m && tls.clientCert !== false ? { cert: m.cert, key: m.key } : {}),
      ...(isIP(servername) ? {} : { servername }),
      ...(policy ? { minVersion: 'TLSv1.3', ecdhCurve: policy.groups } : {}),
      rejectUnauthorized: true,
      checkServerIdentity: (_host, peer) => {
        const verifyExpectedPeer = (id: string) => {
          const identities = policy?.runtime?.peerIdentities;
          return identities && !identities.includes(id) ? new Error('Peer identity is outside the configured crypto policy') : undefined;
        };
        if (!tls.spiffeId) return checkServerIdentity(servername, peer) ?? verifyExpectedPeer(servername);
        const ids = spiffeIdsOf(peer);
        if (ids.length !== 1) return new Error(`peer certificate must carry exactly one SPIFFE ID (found ${ids.length})`);
        if (!spiffeMatches(tls.spiffeId, ids)) return new Error('peer SPIFFE ID does not match the configured identity');
        const expected = verifyExpectedPeer(ids[0]!);
        if (expected) return expected;
        if (recordPeer) this.peers.set(server.id, { spiffeIds: ids, at: new Date(this.now()).toISOString() });
        return undefined;
      },
    };
  }

  private invalidateObservations(): void {
    this.materialRevision++;
    this.observations.clear();
  }

  private observationBinding(server: Upstream, url: URL, policy: ActivePqTlsPolicy): string {
    return createHash('sha256').update(JSON.stringify([
      server.id, server.replicaOf, url.origin, server.tls?.ca, server.tls?.servername, server.tls?.spiffeId,
      server.tls?.clientCert, policy, this.materialRevision,
    ])).digest('hex');
  }

  private observe(server: Upstream, url: URL, policy: ActivePqTlsPolicy, binding: string, info: HandshakeObservation): void {
    const previous = this.observations.get(server.id)?.value;
    const observedAt = this.now();
    const expiresAt = Math.min(observedAt + OBSERVATION_TTL_MS, info.certificate ? Date.parse(info.certificate.validTo) : Infinity);
    this.observations.delete(server.id);
    this.observations.set(server.id, {
      observedAt, expiresAt, binding,
      value: {
        origin: url.origin, at: new Date(observedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
        evidenceSource: 'live-upstream-tls', policyMode: policy.mode,
        ...(policy.runtime ? { policyFingerprint: policy.runtime.fingerprint, tlsPolicyRevision: policy.runtime.revision,
          effectiveProfile: policy.runtime.profile } : {}),
        ...info,
      },
    });
    if (this.observations.size > OBSERVATION_MAX) this.observations.delete(this.observations.keys().next().value!);
    if (info.reason && (previous?.origin !== url.origin || previous?.reason !== info.reason || previous?.group !== info.group)) {
      logger.warn(`[${server.id}] upstream PQ TLS: ${info.reason}${info.group ? ` (${info.group})` : ''}`);
    }
  }

  /** Local eligibility only. It never substitutes for a real connection observation. */
  describeRuntimePolicy(server: Upstream) {
    if (!server.url) return null;
    try {
      const url = new URL(server.url);
      const policy = this.pqPolicy?.(server);
      if (!policy?.runtime) return null;
      const { peerIdentities: _allowedPeers, ...identity } = policy.runtime;
      return { ...identity, state: encrypted(url) && policy.groups ? 'Configured' : 'Unsupported' };
    } catch {
      return { state: 'Rejected' };
    }
  }

  observation(server: Upstream): TlsObservation | undefined {
    const record = this.observations.get(server.id);
    if (!server.url || !record) return undefined;
    let policy: ActivePqTlsPolicy | undefined;
    try { policy = this.pqPolicy?.(server); } catch { return undefined; }
    if (!policy) return undefined;
    const now = this.now();
    if (now < record.observedAt || now >= record.expiresAt) {
      this.observations.delete(server.id);
      return undefined;
    }
    return record.binding === this.observationBinding(server, new URL(server.url), policy) ? record.value : undefined;
  }

  private connector(server: Upstream, url: URL, policy?: ActivePqTlsPolicy): buildConnector.connector {
    const options = this.connectionOptions(server, url, policy);
    const dial = undici().buildConnector({ ...options, maxCachedSessions: 0, timeout: server.timeout ?? 10_000 });
    const revision = this.materialRevision;
    const binding = policy ? this.observationBinding(server, url, policy) : undefined;
    const observe = (info: HandshakeObservation) => {
      if (policy && binding && !this.stopped && revision === this.materialRevision) this.observe(server, url, policy, binding, info);
    };
    return (target, callback) => dial({ ...target, servername: options.servername }, (err, socket) => {
      if (err || !socket) {
        observe({ status: 'Failed', protocol: null, group: null, keyExchange: 'unknown', reason: 'handshake-failed' });
        return callback(err ?? new Error('upstream TLS connection failed'), null);
      }
      if (this.stopped) {
        socket.destroy();
        return callback(new Error('upstream TLS manager stopped'), null);
      }
      if (policy) {
        let evidence: Handshake;
        try {
          evidence = inspectHandshake(socket as TLSSocket, policy);
        } catch {
          observe({ status: 'Failed', protocol: null, group: null, keyExchange: 'unknown', reason: 'policy-rejected' });
          socket.destroy();
          return callback(new Error('upstream TLS handshake evidence could not be verified'), null);
        }
        const { protocol, group, keyExchange, certificate, violations } = evidence;
        if (violations.length) {
          observe({ status: 'Failed', protocol, group, keyExchange, reason: 'policy-rejected' });
          socket.destroy();
          return callback(new Error(`upstream TLS policy: ${violations.join('; ')}`), null);
        }
        const tlsSocket = socket as TLSSocket;
        const connectionId = randomUUID();
        // Keep only the newest live observation for an upstream; an old socket close cannot erase a newer one.
        socket.once('close', () => {
          if (this.observations.get(server.id)?.value.connectionId === connectionId) this.observations.delete(server.id);
        });
        const spiffeId = server.tls?.spiffeId && spiffeIdsOf(tlsSocket.getPeerCertificate())[0];
        const verifiedPeer: TlsObservation['verifiedPeer'] = server.tls?.spiffeId
          ? (spiffeId ? { kind: 'spiffe', id: spiffeId } : undefined)
          : { kind: 'hostname', id: server.tls?.servername ?? hostnameOf(url) };
        observe({
          connectionId,
          cipherSuite: tlsSocket.getCipher().standardName,
          verifiedPeer,
          certificateValidation: 'Verified', sessionResumed: tlsSocket.isSessionReused(), mutualAuthentication: 'Unknown',
          status: keyExchange === 'unknown' ? 'Unknown' : 'Verified', protocol, group, keyExchange,
          ...(certificate ? { certificate: { keyType: certificate.keyType, signature: certificate.signature, validTo: certificate.validTo } } : {}),
          ...(keyExchange === 'classical' ? { reason: 'classical-fallback' } : {}),
          ...(keyExchange === 'unknown' ? { reason: 'group-unavailable' } : {}),
        });
      }
      callback(null, socket);
    });
  }

  /** Each managed pool is limited to one gateway instance, upstream id, origin, and TLS policy. */
  fetchFor(server: Upstream): FetchLike {
    if (!server.url) return globalThis.fetch;
    const url = new URL(server.url);
    const policy = this.transportPolicy(server, url);
    if (!policy && !this.applies(server)) return globalThis.fetch;
    const key = JSON.stringify([server.id, url.origin, server.tls, server.timeout, policy]);
    return async (input, init) => {
      if (this.stopped) throw new Error('upstream TLS manager stopped');
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.origin !== url.origin) throw new Error('upstream TLS request changed origin');
      let agent = this.agents.get(key);
      if (!agent) {
        agent = new (undici().Agent)({ connect: this.connector(server, url, policy) });
        this.agents.set(key, agent);
      }
      return undici().fetch(input as string, { ...init, redirect: 'error', dispatcher: agent } as never) as unknown as Promise<Response>;
    };
  }

  websocketOptions(server: Upstream): WebSocketOptions | undefined {
    if (!server.url) return undefined;
    const url = new URL(server.url);
    const policy = this.transportPolicy(server, url);
    if (!policy && !this.applies(server)) return undefined;
    if (this.stopped) throw new Error('upstream TLS manager stopped');
    const dial = this.connector(server, url, policy);
    return {
      followRedirects: false,
      // Hand the socket to HTTP only after the handshake passes the same checks as HTTP/SSE.
      createConnection: (_options: unknown, callback: buildConnector.Callback) => {
        dial({ hostname: hostnameOf(url), port: url.port || '443', protocol: 'https:' }, callback);
      },
    } as WebSocketOptions;
  }

  /** Probe uses the same trust roots and endpoint identity as the live transport, without HTTP credentials. */
  async probeFor(server: Upstream, policy: ActivePqTlsPolicy): Promise<Handshake> {
    if (!server.url || !policy.groups || this.stopped) throw new Error('TLS probe is unavailable');
    const url = new URL(server.url);
    if (!encrypted(url)) throw new Error('TLS probe requires an encrypted URL');
    const options = this.connectionOptions(server, url, policy, false);
    return new Promise((resolve, reject) => {
      const socket = connect({ ...options, host: hostnameOf(url), port: Number(url.port || 443) });
      const timer = setTimeout(() => socket.destroy(new Error('TLS probe timed out')), 5000);
      timer.unref();
      socket.once('error', reject);
      socket.once('close', () => {
        clearTimeout(timer);
        reject(new Error('TLS probe connection closed'));
      });
      socket.once('secureConnect', () => {
        try {
          resolve(inspectHandshake(socket, policy));
        } catch (error) {
          reject(error);
        } finally {
          socket.destroy();
        }
      });
    });
  }

  status(): { enabled: boolean; identity?: IdentityStatus; peers: Array<{ server: string; spiffeIds: string[]; at: string }> } {
    const m = this.material;
    return {
      enabled: this.enabled,
      ...(m || this.error
        ? {
            identity: m
              ? {
                  spiffeId: spiffeIdsOf(m.x509)[0],
                  subject: m.x509.subject,
                  notAfter: new Date(m.x509.validTo).toISOString(),
                  fingerprint: m.x509.fingerprint256,
                  expiresInHours: Math.round((Date.parse(m.x509.validTo) - this.now()) / 3_600_000),
                  loadedAt: new Date(this.loadedAt).toISOString(),
                  rotations: this.rotations,
                  ...(this.error ? { error: this.error } : {}),
                }
              : ({ subject: '', notAfter: '', fingerprint: '', expiresInHours: 0, loadedAt: '', rotations: this.rotations, error: this.error } as IdentityStatus),
          }
        : {}),
      peers: [...this.peers].map(([server, p]) => ({ server, ...p })),
    };
  }
}

function createPrivateKeyFromPem(pem: string) {
  return createPrivateKey(pem);
}
