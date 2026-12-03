import { tlsKeyExchange } from './algorithms.js';
import { createTrustedCryptoScope, resolveCryptoPolicy, type CryptoPolicyLayer } from './crypto-policy.js';
import { compilePqTls, groupsSupported, type ActivePqTlsPolicy, type PqTlsSettings } from './pq-transport.js';
import { globToRegExp } from '../utils/tool-filter.js';
import type { McpServerConfig } from '../utils/types.js';

type ScopeSource = Pick<McpServerConfig, 'id' | 'replicaOf'> & Partial<Pick<McpServerConfig, 'transport'>>;
const remoteTransports = ['streamable-http', 'sse', 'websocket'] as const;

/** Only consumes registry/server configuration, never request fields or caller-supplied crypto claims. */
export function compileRuntimeUpstreamPolicy(p: PqTlsSettings | undefined, tlsRevision: number) {
  const ordinary = compilePqTls(p);
  const runtime = p?.runtimePolicy;
  if (!p || !runtime) return ordinary;
  const legacyMatches = p.servers.map(globToRegExp);
  return (server: ScopeSource): ActivePqTlsPolicy | undefined => {
    if (server.transport === 'stdio') return undefined;
    if (!remoteTransports.some((transport) => transport === server.transport)) {
      throw new Error('Configured upstream crypto policy requires a registered network transport');
    }
    const primary = server.replicaOf;
    const layers: CryptoPolicyLayer[] = runtime.layers.map((layer) => {
      // The primary's restriction also applies to its replicas. A replica rule can tighten it further.
      if (primary && layer.selector && 'upstream' in layer.selector && layer.selector.upstream === primary) {
        return { ...layer, selector: { ...layer.selector, upstream: server.id } };
      }
      return layer;
    });
    const legacy = p.mode !== 'off' && legacyMatches.some((m) => m.test(server.id) || (!!primary && m.test(primary)));
    if (legacy) {
      layers.push({
        id: '@legacy-pq-tls', version: 1, selector: { upstream: server.id },
        profile: p.mode === 'require' ? 'hybrid-required' : 'hybrid-preferred',
        allowedTlsGroups: p.mode === 'require' ? p.groups : [...p.groups, ...p.classicalGroups],
      });
    }
    const snapshot = resolveCryptoPolicy(layers, createTrustedCryptoScope({
      upstream: server.id, transport: server.transport!,
    }), tlsRevision);
    const approved = snapshot.allowedTlsGroups.filter((group) => groupsSupported([group]));
    const hybrid = approved.filter((group) => tlsKeyExchange(group) === 'hybrid');
    const classical = approved.filter((group) => tlsKeyExchange(group) === 'classical');
    const groups = snapshot.profile === 'classic' ? classical : [...hybrid, ...classical];
    const max = snapshot.certificate.maxValidityDays;
    const baseMax = p.certificatePolicy.maxValidityDays;
    return {
      mode: snapshot.profile === 'hybrid-required' ? 'require' : 'prefer',
      groups: groups.join(':') || undefined,
      certificatePolicy: {
        ...p.certificatePolicy,
        minRsaBits: Math.max(snapshot.certificate.minRsaBits ?? 1024, p.certificatePolicy.minRsaBits),
        maxValidityDays: max === null ? baseMax : Math.min(max, baseMax ?? Infinity),
        rejectSha1: snapshot.certificate.rejectSha1 || p.certificatePolicy.rejectSha1,
      },
      runtime: {
        fingerprint: snapshot.fingerprint, revision: tlsRevision,
        profile: snapshot.profile, peerIdentities: snapshot.allowedPeerIdentities,
      },
    };
  };
}
