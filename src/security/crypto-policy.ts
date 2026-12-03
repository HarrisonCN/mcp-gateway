import { createHash } from 'node:crypto';
import { CLASSICAL_TLS_GROUPS, HYBRID_TLS_GROUPS, tlsGroupName, tlsKeyExchange } from './algorithms.js';

export const CRYPTO_SCOPES = [
  'gatewayInstance', 'tenant', 'workload', 'client', 'upstream', 'federationPeer', 'a2aAgent',
  'edgeNode', 'transport', 'operation', 'keyPurpose', 'artifactType',
] as const;
export type CryptoScopeKey = (typeof CRYPTO_SCOPES)[number];
export type CryptoScopeSelector = Readonly<Partial<Record<CryptoScopeKey, string>>>;
export type CryptoProfile = 'classic' | 'hybrid-preferred' | 'hybrid-required' | 'pqc-native';

const PROFILES = ['classic', 'hybrid-preferred', 'hybrid-required', 'pqc-native'] as const;
const GROUPS = new Map(
  [...HYBRID_TLS_GROUPS, ...CLASSICAL_TLS_GROUPS].reverse().map((group) => [tlsGroupName(group), group]),
);
const SCOPES = new Set<string>(CRYPTO_SCOPES);
const trustedScopes = new WeakSet<TrustedCryptoScope>();
declare const trustedScopeBrand: unique symbol;

export interface TrustedCryptoScope {
  readonly values: CryptoScopeSelector;
  readonly [trustedScopeBrand]: true;
}

type PolicyErrorCode = 'invalid-policy' | 'untrusted-scope' | 'policy-conflict' | 'unsupported-profile';

export class CryptoPolicyError extends Error {
  constructor(readonly code: PolicyErrorCode, message: string) {
    super(message);
    this.name = 'CryptoPolicyError';
  }
}

function invalid(message: string): never {
  throw new CryptoPolicyError('invalid-policy', message);
}

function token(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function scopeOf(value: CryptoScopeSelector): CryptoScopeSelector {
  const clean: Partial<Record<CryptoScopeKey, string>> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Expected a scope object');
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    invalid('Expected a plain scope object');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !SCOPES.has(key)) invalid('Unknown crypto scope key');
    const scopeKey = key as CryptoScopeKey;
    const valueEntry = Object.getOwnPropertyDescriptor(value, key);
    if (!valueEntry || !Object.hasOwn(valueEntry, 'value') || !token(valueEntry.value) || valueEntry.value === '*') {
      invalid('Crypto scope requires an exact identifier');
    }
    clean[scopeKey] = valueEntry.value;
  }
  return Object.freeze(Object.fromEntries(CRYPTO_SCOPES.flatMap((key) => clean[key] === undefined ? [] : [[key, clean[key]]])));
}

/**
 * Construct only after resolving IDs from server configuration, authenticated principals, or the
 * local connection owner. The brand prevents accidental use of request bodies, not unsafe callers.
 */
export function createTrustedCryptoScope(values: CryptoScopeSelector): TrustedCryptoScope {
  const scope = Object.freeze({ values: scopeOf(values) }) as TrustedCryptoScope;
  trustedScopes.add(scope);
  return scope;
}

export interface CryptoPolicyLayer {
  readonly id: string;
  readonly version: number;
  /** Omit the selector (or use {}) for the single mandatory global layer. Multiple fields are ANDed. */
  readonly selector?: CryptoScopeSelector;
  readonly profile?: CryptoProfile;
  readonly allowedTlsGroups?: readonly string[];
  readonly approvedProviders?: readonly string[];
  readonly allowedPeerIdentities?: readonly string[];
  readonly requireVerifiedPeer?: boolean;
  readonly requireMutualAuthentication?: boolean;
  readonly minRsaBits?: number;
  readonly maxCertificateValidityDays?: number;
  readonly rejectSha1?: boolean;
}

export interface CryptoPolicySnapshot {
  /** SHA-256 over deterministic versioned snapshot fields; not a signature or authorization token. */
  readonly fingerprint: string;
  readonly schemaVersion: 1;
  readonly configGeneration: number;
  readonly profile: Exclude<CryptoProfile, 'pqc-native'>;
  readonly downgradePolicy: 'approved-classical' | 'forbidden';
  readonly scope: CryptoScopeSelector;
  readonly layers: ReadonlyArray<Readonly<{ id: string; version: number; selector: CryptoScopeSelector }>>;
  readonly allowedTlsGroups: readonly string[];
  readonly approvedProviders: readonly string[] | null;
  readonly allowedPeerIdentities: readonly string[] | null;
  readonly requireVerifiedPeer: boolean;
  readonly requireMutualAuthentication: boolean;
  readonly certificate: Readonly<{
    minRsaBits: number | null;
    maxValidityDays: number | null;
    rejectSha1: boolean;
  }>;
}

function sortedTokens(values: readonly string[] | undefined, field: string): readonly string[] | null {
  if (values === undefined) return null;
  if (!Array.isArray(values) || !values.length) invalid('Invalid ' + field + ' restriction');
  const unique = new Set<string>();
  for (const value of values) {
    if (!token(value)) invalid('Invalid ' + field + ' restriction');
    unique.add(value);
  }
  return Object.freeze([...unique].sort());
}

function intersects(first: readonly string[] | null, next: readonly string[] | null): readonly string[] | null {
  if (first === null) return next;
  if (next === null) return first;
  const set = new Set(next);
  return Object.freeze(first.filter((value) => set.has(value)));
}

function safeInteger(value: number, lower: number): boolean {
  return Number.isSafeInteger(value) && value >= lower;
}

function readLayer(layer: CryptoPolicyLayer) {
  if (!layer || !token(layer.id) || !safeInteger(layer.version, 1)) invalid('Invalid crypto policy identity or version');
  if (layer.profile !== undefined && !PROFILES.includes(layer.profile)) invalid('Unknown crypto profile');
  for (const flag of [layer.requireVerifiedPeer, layer.requireMutualAuthentication, layer.rejectSha1]) {
    if (flag !== undefined && typeof flag !== 'boolean') invalid('Invalid crypto policy boolean setting');
  }
  if (layer.minRsaBits !== undefined && !safeInteger(layer.minRsaBits, 1024)) invalid('Invalid RSA minimum size');
  if (layer.maxCertificateValidityDays !== undefined && !safeInteger(layer.maxCertificateValidityDays, 1)) {
    invalid('Invalid maximum certificate validity');
  }
  const allowedGroups = sortedTokens(layer.allowedTlsGroups, 'TLS group');
  const groups = allowedGroups && Object.freeze([...new Set(allowedGroups.map((group) => {
    const registered = GROUPS.get(tlsGroupName(group));
    if (registered === undefined) invalid('Unregistered TLS group in crypto policy');
    return registered;
  }))].sort());

  return {
    layer, selector: scopeOf(layer.selector === undefined ? {} : layer.selector), groups,
    providers: sortedTokens(layer.approvedProviders, 'provider'),
    peerIdentities: sortedTokens(layer.allowedPeerIdentities, 'peer identity'),
  };
}

function checkConflict<T extends readonly string[] | null>(restriction: T, field: string): T {
  if (restriction?.length === 0) throw new CryptoPolicyError('policy-conflict', 'No permitted ' + field + ' remains');
  return restriction;
}

/**
 * Combine all matching trusted config layers. The global layer is compulsory. Match exact IDs
 * across dimensions; precedence cannot relax a mandatory requirement because maxima, intersections,
 * and boolean OR are used. Native-only is recognized but not qualified by this implementation.
 * This resolver does not assert runtime support, negotiate TLS, or enforce application permissions.
 */
export function resolveCryptoPolicy(
  layers: readonly CryptoPolicyLayer[],
  scope: TrustedCryptoScope,
  configGeneration: number,
): CryptoPolicySnapshot {
  if (!trustedScopes.has(scope)) throw new CryptoPolicyError('untrusted-scope', 'Missing trusted crypto scope');
  if (!safeInteger(configGeneration, 0)) invalid('Invalid config generation');
  const parsed = layers.map(readLayer);
  const ids = new Set(parsed.map(({ layer }) => layer.id));
  if (ids.size !== parsed.length) invalid('Duplicate crypto policy ID');
  const global = parsed.filter(({ selector }) => Object.keys(selector).length === 0);
  if (global.length !== 1 || global[0]?.layer.profile === undefined) invalid('Exactly one global profile is required');

  const applicable = parsed.filter(({ selector }) =>
    CRYPTO_SCOPES.every((key) => selector[key] === undefined || selector[key] === scope.values[key]));
  applicable.sort((a, b) => Object.keys(a.selector).length - Object.keys(b.selector).length
    || (a.layer.id < b.layer.id ? -1 : a.layer.id > b.layer.id ? 1 : 0));
  let profile: CryptoProfile = 'classic';
  let groups: readonly string[] | null = Object.freeze([...new Set(GROUPS.values())].sort());
  let providers: readonly string[] | null = null;
  let peerIdentities: readonly string[] | null = null;
  let requireVerifiedPeer = false;
  let requireMutualAuthentication = false;
  let rejectSha1 = false;
  let minRsaBits: number | null = null;
  let maxValidityDays: number | null = null;

  for (const { layer, groups: narrowedGroups, providers: narrowedProviders, peerIdentities: narrowedPeers } of applicable) {
    if (layer.profile !== undefined && PROFILES.indexOf(layer.profile) > PROFILES.indexOf(profile)) profile = layer.profile;
    groups = intersects(groups, narrowedGroups);
    providers = intersects(providers, narrowedProviders);
    peerIdentities = intersects(peerIdentities, narrowedPeers);
    requireVerifiedPeer ||= layer.requireVerifiedPeer === true;
    requireMutualAuthentication ||= layer.requireMutualAuthentication === true;
    rejectSha1 ||= layer.rejectSha1 === true;
    if (layer.minRsaBits !== undefined) minRsaBits = Math.max(minRsaBits ?? 0, layer.minRsaBits);
    if (layer.maxCertificateValidityDays !== undefined) {
      maxValidityDays = Math.min(maxValidityDays ?? Infinity, layer.maxCertificateValidityDays);
    }
  }

  if (profile === 'pqc-native') throw new CryptoPolicyError('unsupported-profile', 'Native-only profile is not qualified');
  const availableGroups = checkConflict(groups ?? [], 'TLS group');
  const hybrid = availableGroups.filter((group) => tlsKeyExchange(group) === 'hybrid');
  if (profile !== 'classic') checkConflict(hybrid, 'hybrid TLS group');
  const approvedProviders = checkConflict(providers, 'provider');
  const allowedPeerIdentities = checkConflict(peerIdentities, 'peer identity');

  const fields = {
    schemaVersion: 1 as const,
    configGeneration,
    profile,
    downgradePolicy: profile === 'hybrid-required' ? 'forbidden' as const : 'approved-classical' as const,
    scope: scope.values,
    layers: Object.freeze(applicable.map(({ layer, selector }) => Object.freeze({
      id: layer.id, version: layer.version, selector,
    }))),
    // Strength does not imply support: every actual connection still needs trustworthy evidence.
    allowedTlsGroups: Object.freeze(profile === 'hybrid-required' ? hybrid : [...availableGroups]),
    approvedProviders,
    allowedPeerIdentities,
    requireVerifiedPeer: requireVerifiedPeer || requireMutualAuthentication || allowedPeerIdentities !== null
      || profile !== 'classic',
    requireMutualAuthentication,
    certificate: Object.freeze({ minRsaBits, maxValidityDays, rejectSha1 }),
  };
  return Object.freeze({ ...fields, fingerprint: createHash('sha256').update(JSON.stringify(fields)).digest('hex') });
}
