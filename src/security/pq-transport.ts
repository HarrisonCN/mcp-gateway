import { X509Certificate } from 'node:crypto';
import { createSecureContext, type TLSSocket } from 'node:tls';
import type { z } from 'zod';
import type { PqTlsSchema } from '../features/schemas/pq-tls.js';
import { globToRegExp } from '../utils/tool-filter.js';
import { tlsGroupName, tlsKeyExchange } from './algorithms.js';

export type PqTlsSettings = z.output<typeof PqTlsSchema>;

/** Whether the local TLS provider accepts this group list. Successful handshakes are observed separately. */
export function groupsSupported(groups: readonly string[]): boolean {
  if (!groups.length) return false;
  try {
    createSecureContext({ minVersion: 'TLSv1.3', ecdhCurve: groups.join(':') });
    return true;
  } catch {
    return false;
  }
}

export function effectiveGroups(p: PqTlsSettings): string | undefined {
  if (p.mode === 'off') return undefined;
  const hybrid = p.groups.filter((group) => groupsSupported([group]));
  const classical = p.mode === 'prefer' ? p.classicalGroups.filter((group) => groupsSupported([group])) : [];
  // A nonempty policy with unsupported groups must never become OpenSSL defaults.
  return [...new Set([...hybrid, ...classical])].join(':') || undefined;
}

export interface ActivePqTlsPolicy {
  mode: 'prefer' | 'require';
  groups: string | undefined;
  certificatePolicy: PqTlsSettings['certificatePolicy'];
  runtime?: {
    fingerprint: string;
    revision: number;
    profile: 'classic' | 'hybrid-preferred' | 'hybrid-required';
    peerIdentities: readonly string[] | null;
  };
}

export function compilePqTls(p: PqTlsSettings | undefined) {
  if (!p || p.mode === 'off') return undefined;
  const patterns = p.servers.map(globToRegExp);
  const policy: ActivePqTlsPolicy = { mode: p.mode, groups: effectiveGroups(p), certificatePolicy: p.certificatePolicy };
  return ({ id, replicaOf }: { id: string; replicaOf?: string }) =>
    patterns.some((pattern) => pattern.test(id) || (replicaOf !== undefined && pattern.test(replicaOf))) ? policy : undefined;
}

const DAY_MS = 86_400_000;

export function certificateViolations(raw: Buffer | undefined, policy: PqTlsSettings['certificatePolicy'], now = Date.now()) {
  if (!raw?.length) return { info: null, violations: ['no peer certificate'] };
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(raw);
  } catch {
    return { info: null, violations: ['invalid peer certificate'] };
  }
  const key = cert.publicKey;
  const keyType = String(key.asymmetricKeyType ?? 'unknown');
  const bits = key.asymmetricKeyDetails?.modulusLength ?? null;
  const signature = (cert as X509Certificate & { signatureAlgorithm?: string }).signatureAlgorithm ?? null;
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  const days = (to - from) / DAY_MS;
  const violations: string[] = [];
  const allowedType = keyType.startsWith('ml-dsa') ? 'ml-dsa' : keyType;
  if (!policy.allowedKeyTypes.some((type) => type === allowedType)) violations.push(`key type ${keyType} is not allowed`);
  if (keyType === 'rsa' || keyType === 'rsa-pss') {
    if (bits === null) violations.push('RSA key size is unavailable');
    else if (bits < policy.minRsaBits) violations.push(`RSA key of ${bits} bits < ${policy.minRsaBits}`);
  }
  if (policy.maxValidityDays !== undefined && days > policy.maxValidityDays) {
    violations.push(`validity ${Math.ceil(days)} days > ${policy.maxValidityDays}`);
  }
  if (policy.rejectSha1 && !signature) violations.push('certificate signature algorithm is unavailable');
  if (policy.rejectSha1 && signature && /sha-?1(?!\d)/i.test(signature)) violations.push('SHA-1 certificate signature');
  if (now < from) violations.push('certificate is not yet valid');
  if (to <= now) violations.push('certificate expired');
  return {
    info: { subject: cert.subject.replace(/\n/g, ', '), keyType, bits, signature, validTo: new Date(to).toISOString(), validityDays: Math.ceil(days) },
    violations,
  };
}

export function inspectHandshake(socket: TLSSocket, policy: ActivePqTlsPolicy) {
  const protocol = socket.getProtocol();
  const ephemeral = socket.getEphemeralKeyInfo() as { name?: string } | null;
  const group = ephemeral?.name ?? null;
  const keyExchange = tlsKeyExchange(group);
  const { info: certificate, violations } = certificateViolations(socket.getPeerCertificate()?.raw, policy.certificatePolicy);
  if (!socket.authorized) violations.push('peer certificate was not authenticated');
  if (protocol !== 'TLSv1.3') violations.push('TLS 1.3 required');
  if (socket.isSessionReused()) violations.push('fresh TLS handshake required');
  if (group && !policy.groups?.split(':').some((allowed) => tlsGroupName(allowed) === tlsGroupName(group))) {
    violations.push('negotiated TLS group is outside policy');
  }
  if (policy.runtime && keyExchange === 'unknown') violations.push('negotiated TLS group could not be verified');
  if (policy.mode === 'require' && keyExchange !== 'hybrid') violations.push('verified hybrid TLS group required');
  return { protocol, group, keyExchange, certificate, violations };
}
