/** Authorize a newly observed checkpoint using the independently witnessed current trust publication only. */
import { z } from 'zod';
import { auditContext, verifyAuditCheckpointSuccessor, type CheckpointV2 } from './audit-checkpoints.js';
import { ed25519PublicKey, parseMlDsaKey, type HybridPublicKey } from './pq.js';
import { RuntimeTrust } from './runtime-trust.js';
import { TrustStore, trustId, trustTime, trustVersion } from './trust-store.js';

const selector = z.object({
  payload: z.object({ ...auditContext.shape, keyId: trustId, keyVersion: trustVersion,
    issuedAt: trustTime, algorithm: z.literal('ml-dsa-65'),
  }),
});
type Scope = z.infer<typeof auditContext>;
export interface ExecutionWitnessTrustDecision {
  readonly checkpoint: CheckpointV2;
  readonly trustRevision: number;
  readonly trustReceiptDigest: string;
}

export class ExecutionWitnessSignerTrust {
  readonly #runtime: RuntimeTrust;
  readonly #scope: Readonly<Scope>;
  readonly #witnessKey: HybridPublicKey;
  readonly trustRootDigest: string;

  constructor(settingsFile: string, expected: Scope, executionWitnessPublicKey: HybridPublicKey) {
    this.#scope = Object.freeze(auditContext.parse(expected));
    if (this.#scope.tenant !== null || this.#scope.instance !== this.#scope.stream) {
      throw new Error('Unsupported execution witness scope');
    }
    this.#witnessKey = {
      ed25519: ed25519PublicKey(executionWitnessPublicKey.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
      mldsa: parseMlDsaKey(executionWitnessPublicKey.mldsa, false, 'native'),
    };
    this.#runtime = new RuntimeTrust(settingsFile, { auditWitnessOnly: true });
    this.trustRootDigest = this.#runtime.auditWitnessTrustRoot(this.#scope.domain, this.#witnessKey);
  }

  start() { this.#runtime.start(); }
  stop() { this.#runtime.stop(); }

  verify(input: unknown, prior: { sequence: number; digest: string } | undefined, now = Date.now()): ExecutionWitnessTrustDecision {
    const { payload } = selector.parse(input);
    if (Object.entries(this.#scope).some(([field, value]) => payload[field as keyof Scope] !== value)) {
      throw new Error('Invalid audit checkpoint scope');
    }
    const current = this.#runtime.auditWitnessCurrentSigner(payload);
    if (!current) throw new Error('No current witnessed audit signer');
    const key = current.key;
    if (key.publicKey.ed25519 === this.#witnessKey.ed25519 || key.publicKey.mldsa.pub === this.#witnessKey.mldsa.pub ||
        payload.issuedAt < Math.max(key.validFrom, key.statusChangedAt) || payload.issuedAt >= key.validUntil) {
      throw new Error('Audit checkpoint signer independence or issuance policy failed');
    }

    // Project this authenticated active record into the existing checkpoint verifier. Never read or
    // supplement it with static trust if the witnessed source is unavailable or the key was revoked.
    const trust = new TrustStore({ format: 1, revision: current.revision, keys: [key] }, current.revision,
      { requireKnownActivation: true });
    const checkpoint = verifyAuditCheckpointSuccessor(input, trust, this.#scope, prior, now, 'native');
    const latest = this.#runtime.auditWitnessCurrentSigner(payload);
    if (latest?.revision !== current.revision || latest.receiptDigest !== current.receiptDigest) {
      throw new Error('Audit signer trust observation expired');
    }
    return { checkpoint, trustRevision: current.revision, trustReceiptDigest: current.receiptDigest };
  }
}
