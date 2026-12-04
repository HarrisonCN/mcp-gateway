/** Public pins only. Bootstrap inputs and revision floors must come from an independent trusted channel. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ML_DSA_LEVELS } from './algorithms.js';
import { canonical } from './pq-documents.js';
import { ed25519PublicKey, parseMlDsaKey, type HybridPublicKey } from './pq.js';

export const trustId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/);
export const trustVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const trustTime = z.number().int().nonnegative().max(8_640_000_000_000_000);
const purposes = ['gateway-identity', 'agent-identity', 'workload-identity', 'audit-signer', 'plugin-signer', 'gitops-signer',
  'configuration-signer', 'release-signer', 'federation-peer', 'edge-node'] as const;
const keySelector = z.object({
  domain: trustId, subject: trustId, purpose: z.enum(purposes), tenant: trustId.nullable(),
  keyId: trustId, keyVersion: trustVersion,
});
const record = keySelector.extend({
  publicKey: z.object({ ed25519: z.string().max(256), mldsa: z.object({
    kty: z.literal('ML-DSA'), alg: z.enum(ML_DSA_LEVELS), pub: z.string().max(3500),
  }).strict() }).strict(),
  validFrom: trustTime, validUntil: trustTime,
  status: z.enum(['pending', 'active', 'retiring', 'retired', 'revoked', 'compromised', 'expired']),
  issuer: trustId, source: trustId, policyVersion: trustVersion,
  statusChangedAt: trustTime,
}).strict();
const snapshot = z.object({ format: z.literal(1), revision: trustVersion, keys: z.array(record).max(2048) }).strict();

export type KeySelector = z.infer<typeof keySelector>;
export type TrustSnapshot = z.infer<typeof snapshot>;
type Record = z.infer<typeof record>;
type Status = Record['status'];
type TrustRefusal = 'UnknownSigner' | 'RevokedSigner' | 'CompromisedSigner' | 'InactiveSigner' | 'UntrustedSigningTime';
export type TrustDecision = { ok: true; key: HybridPublicKey; fingerprint: string } | { ok: false; reason: TrustRefusal };

const transitions: { [K in Status]: readonly Status[] } = {
  pending: ['active', 'expired', 'revoked', 'compromised'],
  active: ['retiring', 'expired', 'revoked', 'compromised'],
  retiring: ['retired', 'expired', 'revoked', 'compromised'],
  retired: ['expired', 'revoked', 'compromised'],
  expired: ['revoked', 'compromised'],
  revoked: ['compromised'],
  compromised: [],
};
const idOf = (k: KeySelector) => JSON.stringify([k.domain, k.subject, k.purpose, k.tenant, k.keyId, k.keyVersion]);
const fingerprint = (k: HybridPublicKey) => createHash('sha256').update(canonical(k)).digest('hex');
const immutable = ({ status: _s, statusChangedAt: _t, ...k }: Record) => canonical(k);

function parseSnapshot(input: unknown) {
  const data = snapshot.parse(input);
  const keys = new Map<string, Record>();
  const components = new Set<string>();
  for (const k of data.keys) {
    if (k.validFrom >= k.validUntil) throw new Error('Invalid validity window');
    k.publicKey = {
      ed25519: ed25519PublicKey(k.publicKey.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
      mldsa: parseMlDsaKey(k.publicKey.mldsa, false),
    };
    const id = idOf(k);
    const ed = k.publicKey.ed25519;
    const ml = k.publicKey.mldsa.alg + ':' + k.publicKey.mldsa.pub;
    if (keys.has(id) || components.has(ed) || components.has(ml)) throw new Error('Duplicate key reference or reused key component');
    components.add(ed);
    components.add(ml);
    keys.set(id, k);
  }
  return { data, keys };
}

/** Normalize a public-only snapshot before an independently witnessed digest is computed. */
export function normalizeTrustSnapshot(input: unknown): TrustSnapshot {
  const { data } = parseSnapshot(input);
  data.keys.sort((a, b) => { const x = idOf(a), y = idOf(b); return x < y ? -1 : x > y ? 1 : 0; });
  return data;
}

/** A local CAS adapter. Restart/replica rollback protection requires an independently maintained pin or store. */
export class TrustStore {
  #state: ReturnType<typeof parseSnapshot>;
  readonly #activatedAt = new Map<string, number>();
  readonly #requireKnownActivation: boolean;

  constructor(trusted: unknown, minimumRevision: number, options: { requireKnownActivation?: boolean } = {}) {
    const floor = trustVersion.parse(minimumRevision);
    const state = parseSnapshot(trusted);
    if (state.data.revision < floor) throw new Error('Trust snapshot is below the trusted revision floor');
    this.#state = state;
    this.#requireKnownActivation = options.requireKnownActivation === true;
    for (const [id, key] of state.keys) if (key.status === 'active') this.#activatedAt.set(id, key.statusChangedAt);
  }

  get revision(): number { return this.#state.data.revision; }

  /** Sources are authenticated out of band by the operator; never pass self-asserted identities here. */
  replace(trusted: unknown, expectedRevision: number): void {
    if (expectedRevision !== this.revision) throw new Error('Trust revision conflict');
    const next = parseSnapshot(trusted);
    if (next.data.revision !== expectedRevision + 1) throw new Error('Trust revision must advance by one');
    for (const [id, before] of this.#state.keys) {
      const after = next.keys.get(id);
      if (!after || immutable(before) !== immutable(after)) throw new Error('Key history cannot be removed or rewritten');
      if (before.status === after.status) {
        if (before.statusChangedAt !== after.statusChangedAt) throw new Error('Key status history cannot be rewritten');
      } else if (after.statusChangedAt <= before.statusChangedAt || !transitions[before.status].includes(after.status)) {
        throw new Error('Invalid key status transition');
      }
    }
    for (const [id, entry] of next.keys) {
      if (!this.#state.keys.has(id) && entry.status !== 'pending') throw new Error('New public pins must enter as pending');
    }
    for (const [id, key] of next.keys) {
      if (key.status === 'active' && !this.#activatedAt.has(id)) this.#activatedAt.set(id, key.statusChangedAt);
    }
    this.#state = next;
  }

  /** A retired key requires independent time evidence. Revoked or compromised keys never authenticate. */
  resolve(selector: KeySelector, now: number, independentlyObservedAt?: number): TrustDecision {
    if (!trustTime.safeParse(now).success) return { ok: false, reason: 'UntrustedSigningTime' };
    const id = idOf(keySelector.parse(selector));
    const key = this.#state.keys.get(id);
    if (!key) return { ok: false, reason: 'UnknownSigner' };
    if (key.status === 'compromised') return { ok: false, reason: 'CompromisedSigner' };
    if (key.status === 'revoked') return { ok: false, reason: 'RevokedSigner' };
    if (key.status === 'pending') return { ok: false, reason: 'InactiveSigner' };
    const historicalOnly = key.status === 'retired' || key.status === 'expired' || now >= key.validUntil;
    if (historicalOnly && independentlyObservedAt === undefined) return { ok: false, reason: 'UntrustedSigningTime' };
    const at = independentlyObservedAt ?? now;
    const activation = this.#activatedAt.get(id);
    if (this.#requireKnownActivation && (activation === undefined || at < activation)) {
      return { ok: false, reason: 'UntrustedSigningTime' };
    }
    if (!trustTime.safeParse(at).success || at > now || at < key.validFrom || at >= key.validUntil ||
      ((key.status === 'retired' || key.status === 'expired') && at >= key.statusChangedAt)) {
      return { ok: false, reason: 'UntrustedSigningTime' };
    }
    return { ok: true, key: structuredClone(key.publicKey), fingerprint: fingerprint(key.publicKey) };
  }
}
