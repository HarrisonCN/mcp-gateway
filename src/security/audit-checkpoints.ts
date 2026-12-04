import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ML_DSA_LEVELS } from './algorithms.js';
import { canonical } from './pq-documents.js';
import { hybridSign, hybridVerify, type HybridPrivateKey, type MlDsaBackendPolicy } from './pq.js';
import { TrustStore, trustId, trustTime, trustVersion } from './trust-store.js';

const DOMAIN = 'mcp-gateway-audit-checkpoint:v2';
const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
export const auditContext = z.object({
  stream: trustId, instance: trustId, tenant: trustId.nullable(), domain: trustId, subject: trustId,
}).strict();
const payload = auditContext.extend({
  format: z.literal(2), sequence: trustVersion, head: SHA256, previous: SHA256.nullable(),
  keyId: trustId, keyVersion: trustVersion, algorithm: z.enum(ML_DSA_LEVELS), issuedAt: trustTime,
}).strict();
const sig = z.object({ alg: z.string().max(40), ed25519: z.string().max(88), mldsa: z.string().max(6172) }).strict();
const checkpoint = z.object({ payload, signature: sig }).strict();
const stream = z.array(checkpoint).min(1).max(256);
const anchor = z.object({ sequence: trustVersion, digest: SHA256, observedAt: trustTime }).strict();
const anchors = z.array(anchor).max(256);
type Context = z.infer<typeof auditContext>;
export type CheckpointV2 = { payload: z.infer<typeof payload>; signature: ReturnType<typeof hybridSign> };
const message = (p: z.infer<typeof payload>) => DOMAIN + '\n' + canonical(p);
export const checkpointDigest = (c: unknown) => createHash('sha256').update(canonical(checkpoint.parse(c))).digest('hex');

export function signCheckpointV2(input: z.input<typeof payload>, privateKey: HybridPrivateKey, backend?: MlDsaBackendPolicy): CheckpointV2 {
  const p = payload.parse(input);
  if (p.algorithm !== privateKey.mldsa.alg) throw new Error('Checkpoint signature algorithm does not match the key');
  return { payload: p, signature: hybridSign(privateKey, message(p), backend) };
}

type Problem = 'InvalidInput' | 'WrongScope' | 'BrokenCheckpointChain' | 'InvalidSignature' |
  'UnknownSigner' | 'RevokedSigner' | 'CompromisedSigner' | 'InactiveSigner' | 'UntrustedSigningTime' |
  'AnchorMismatch' | 'MissingCheckpoint';

function verifyCheckpointSignature(c: z.infer<typeof checkpoint>, trust: TrustStore, now: number,
  observedAt?: number, backend?: MlDsaBackendPolicy): Problem | undefined {
  const p = c.payload;
  if (p.issuedAt > (observedAt ?? now)) return 'UntrustedSigningTime';
  const key = trust.resolve({
    domain: p.domain, subject: p.subject, tenant: p.tenant, purpose: 'audit-signer', keyId: p.keyId, keyVersion: p.keyVersion,
  }, now, observedAt);
  if (!key.ok) return key.reason;
  if (p.algorithm !== key.key.mldsa.alg || !hybridVerify(key.key, message(p), c.signature, backend).ok) return 'InvalidSignature';
}

/** Check one successor against an independently retained predecessor and the current signer policy. */
export function verifyAuditCheckpointSuccessor(input: unknown, trust: TrustStore, expected: Context,
  previous: { sequence: number; digest: string } | undefined, now: number, backend?: MlDsaBackendPolicy): CheckpointV2 {
  const c = checkpoint.parse(input);
  const scope = auditContext.parse(expected);
  if (!trustTime.safeParse(now).success || Object.entries(scope).some(([k, v]) => c.payload[k as keyof Context] !== v)
    || c.payload.previous !== (previous?.digest ?? null) || c.payload.sequence <= (previous?.sequence ?? 0)) {
    throw new Error('Invalid audit checkpoint scope or continuity');
  }
  const problem = verifyCheckpointSignature(c, trust, now, undefined, backend);
  if (problem) throw new Error(problem);
  return c as CheckpointV2; // hybridVerify checked the algorithm against the trusted hybrid key.
}

/**
 * Verify a standalone v2 checkpoint sequence, not the underlying call records. Anchors must be independent
 * observations obtained through an authenticated channel. The result never certifies completeness of a log.
 */
export function verifyCheckpointsV2(input: unknown, trust: TrustStore, expected: Context, options: {
  independentlyWitnessed?: unknown; now?: number; backend?: MlDsaBackendPolicy;
} = {}) {
  const parsed = stream.safeParse(input);
  const scope = auditContext.safeParse(expected);
  const observed = anchors.safeParse(options.independentlyWitnessed ?? []);
  const now = trustTime.safeParse(options.now ?? Date.now());
  const refuse = (problem: Problem, sequence?: number) => ({ ok: false as const, problem, sequence,
    logCompleteness: 'Unknown' as const });
  if (!parsed.success || !scope.success || !observed.success || !now.success) return refuse('InvalidInput');
  const witness = new Map<number, (typeof observed.data)[number]>();
  for (const a of observed.data) {
    if (witness.has(a.sequence) || a.observedAt > now.data) return refuse('InvalidInput');
    witness.set(a.sequence, a);
  }
  let previous: string | null = null;
  let last = 0;
  let anchoredThrough = 0;
  for (const c of parsed.data) {
    const p = c.payload;
    if (Object.entries(scope.data).some(([k, v]) => p[k as keyof Context] !== v)) return refuse('WrongScope', p.sequence);
    if (p.previous !== previous || p.sequence <= last) return refuse('BrokenCheckpointChain', p.sequence);
    const digest = checkpointDigest(c);
    const w = witness.get(p.sequence);
    if (w && w.digest !== digest) return refuse('AnchorMismatch', p.sequence);
    const problem = verifyCheckpointSignature(c, trust, now.data, w?.observedAt, options.backend);
    if (problem) return refuse(problem, p.sequence);
    if (w) {
      witness.delete(p.sequence);
      anchoredThrough = p.sequence;
    }
    previous = digest;
    last = p.sequence;
  }
  if (witness.size) return refuse('MissingCheckpoint', Math.min(...witness.keys()));
  return { ok: true as const, signatureAndCheckpointChain: 'Verified' as const, verifiedThrough: last, anchoredThrough,
    logCompleteness: 'Unknown' as const };
}
