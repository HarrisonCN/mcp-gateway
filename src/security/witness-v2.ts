/** A V1 terminal is explicitly approved by both custodians. Only V2 receipts authorize subsequent publication. */
import { createHash, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { bindTrustSnapshot, checkTrustSuccessor } from './durable-trust.js';
import { canonical, signDocument, verifyDocument } from './pq-documents.js';
import { ed25519PublicKey, ed25519Verify, parseMlDsaKey, type HybridPrivateKey } from './pq.js';
import { TrustStore, trustId, trustVersion, type TrustSnapshot } from './trust-store.js';
import { verifyTrustReceipt, type TrustReceipt } from './trust-witness.js';

export const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
export const digestHex = z.string().regex(/^[0-9a-f]{64}$/);
export const terminalPin = z.object({ revision: trustVersion.max(128), receiptDigest: digestHex }).strict();
export const witnessRoots = z.object({
  domain: trustId, storeId: trustId, epoch: trustId, authorityId: trustId, authorityPublicKey: z.string().max(256),
  witnessId: trustId, keyId: trustId, keyVersion: trustVersion,
  publicKey: z.object({ ed25519: z.string().max(256), mldsa: z.object({
    kty: z.literal('ML-DSA'), alg: z.literal('ml-dsa-65'), pub: z.string().max(2800),
  }).strict() }).strict(),
  terminal: terminalPin,
}).strict().superRefine((r, ctx) => {
  try {
    const authority = ed25519PublicKey(r.authorityPublicKey), witness = ed25519PublicKey(r.publicKey.ed25519);
    parseMlDsaKey(r.publicKey.mldsa, false, 'native');
    if (r.authorityId !== r.witnessId && !authority.equals(witness)) return;
  } catch { /* Report only the public configuration category. */ }
  ctx.addIssue({ code: 'custom', message: 'Invalid or shared witness and authority roots' });
});
export type WitnessRoots = z.infer<typeof witnessRoots>;
const CANDIDATE = 'sigilrail-trust-authority-candidate:v2';
const RECEIPT = 'sigilrail-trust-witness-receipt:v2';
const suite = 'ed25519+ml-dsa-65' as const;
const boundFields = {
  format: z.literal(2), policyVersion: z.literal(1), domain: trustId, storeId: trustId, epoch: trustId,
  authorityId: trustId, authorityKeyDigest: digestHex, witnessId: trustId, keyId: trustId, keyVersion: trustVersion,
  witnessKeyDigest: digestHex, terminalDigest: digestHex, terminalRevision: trustVersion,
  revision: trustVersion.max(128), snapshotDigest: digestHex, previousSnapshotDigest: digestHex.nullable(),
  authorityReceiptDigest: digestHex, previousReceiptDigest: digestHex.nullable(),
};
const candidatePayload = z.object({ ...boundFields, requiredSuite: z.literal(suite) }).strict();
const candidateProof = z.object({ payload: candidatePayload, signature: z.string().length(88) }).strict();
const signedPayload = z.object({ ...boundFields, signatureAlgorithm: z.literal(suite), candidateDigest: digestHex,
  observedAt: z.iso.datetime({ precision: 3 }) }).strict();
const signedReceipt = z.object({ keyId: trustId, payload: signedPayload,
  signature: z.object({ alg: z.literal(suite), ed25519: z.string().length(88), mldsa: z.string().length(4412) }).strict(),
}).strict();
const candidateEnvelope = z.object({ snapshot: z.unknown(), authorityReceipt: z.unknown(), proof: candidateProof }).strict();

export type WitnessReceiptV2 = z.infer<typeof signedReceipt>;
export interface Candidate { snapshot: TrustSnapshot; authorityReceipt: TrustReceipt; proof: z.infer<typeof candidateProof> }
export interface Publication { candidate: Candidate; receipt: WitnessReceiptV2 }

function bindings(r: WitnessRoots, a: TrustReceipt, previous: string | null) {
  return { format: 2 as const, policyVersion: 1 as const, domain: r.domain, storeId: r.storeId, epoch: r.epoch,
    authorityId: r.authorityId, authorityKeyDigest: hash(r.authorityPublicKey), witnessId: r.witnessId,
    keyId: r.keyId, keyVersion: r.keyVersion, witnessKeyDigest: hash(r.publicKey),
    terminalDigest: r.terminal.receiptDigest, terminalRevision: r.terminal.revision, revision: a.payload.revision,
    snapshotDigest: a.payload.snapshotDigest, previousSnapshotDigest: a.payload.previousSnapshotDigest,
    authorityReceiptDigest: hash(a), previousReceiptDigest: previous };
}
export function makeCandidate(snapshot: TrustSnapshot, authorityReceipt: TrustReceipt, previous: string | null,
  roots: WitnessRoots, key: KeyObject): Candidate {
  const payload = { ...bindings(roots, authorityReceipt, previous), requiredSuite: suite };
  const signature = sign(null, Buffer.from(CANDIDATE + '\n' + canonical(payload)), key).toString('base64');
  return { snapshot, authorityReceipt, proof: { payload, signature } };
}

export function verifyCandidate(input: unknown, roots: WitnessRoots, now = Date.now()): Candidate {
  const c = candidateEnvelope.parse(input);
  const a = verifyTrustReceipt(c.authorityReceipt, { domain: roots.domain, storeId: roots.storeId,
    witnessId: roots.authorityId, publicKey: roots.authorityPublicKey }, now);
  const before = c.proof.payload.previousReceiptDigest;
  const expected = { ...bindings(roots, a, before), requiredSuite: suite };
  if (canonical(c.proof.payload) !== canonical(expected) || a.payload.revision < roots.terminal.revision ||
      (a.payload.revision === roots.terminal.revision ? before !== null || hash(a) !== roots.terminal.receiptDigest : before === null) ||
      !ed25519Verify(roots.authorityPublicKey, Buffer.from(CANDIDATE + '\n' + canonical(expected)), c.proof.signature)) {
    throw new Error('Untrusted authority candidate');
  }
  const { snapshot } = bindTrustSnapshot(c.snapshot, a);
  return { snapshot, authorityReceipt: a, proof: c.proof };
}

/** Verify an individual decision. Continuity requires a separately retained predecessor or the pinned terminal. */
export function verifyPublication(input: unknown, roots: WitnessRoots, now = Date.now()): Publication {
  const doc = z.object({ candidate: z.unknown(), receipt: signedReceipt }).strict().parse(input);
  const candidate = verifyCandidate(doc.candidate, roots, now);
  const p = doc.receipt.payload;
  const time = Date.parse(p.observedAt);
  const expected = { ...bindings(roots, candidate.authorityReceipt, candidate.proof.payload.previousReceiptDigest),
    candidateDigest: hash(candidate.proof), observedAt: p.observedAt, signatureAlgorithm: suite };
  if (!Number.isFinite(now) || time > now || time < Date.parse(candidate.authorityReceipt.payload.observedAt) ||
      canonical(p) !== canonical(expected) || !verifyDocument(doc.receipt, roots.publicKey, RECEIPT,
        { keyId: roots.keyId, backend: 'native' }).ok) throw new Error('Untrusted hybrid witness receipt');
  return { candidate, receipt: doc.receipt };
}
export function checkWitnessTransition(previous: Publication | undefined, candidate: Candidate, roots: WitnessRoots) {
  if (!previous) {
    if (candidate.snapshot.revision !== roots.terminal.revision || hash(candidate.authorityReceipt) !== roots.terminal.receiptDigest ||
        candidate.proof.payload.previousReceiptDigest !== null) throw new Error('Independent terminal pin required');
    return;
  }
  if (candidate.proof.payload.previousReceiptDigest !== hash(previous.receipt)) throw new Error('Witness predecessor conflict');
  // Reuse the authority history rules, including component tombstones and the lower bound on status-change time.
  const snapshot = previous.candidate.snapshot;
  const identity = (k: TrustSnapshot['keys'][number]) => canonical([k.domain, k.tenant, k.subject, k.purpose, k.keyId, k.keyVersion]);
  const existing = new Map(snapshot.keys.map(k => [identity(k), k.status]));
  const changed = candidate.snapshot.keys.filter(k => existing.get(identity(k)) !== k.status);
  if (changed.length !== 1 || changed.some(k => k.status === 'active' && (k.statusChangedAt < k.validFrom || k.statusChangedAt >= k.validUntil))) {
    throw new Error('Expected one valid authority operation');
  }
  checkTrustSuccessor({ snapshot, store: new TrustStore(snapshot, snapshot.revision), receipt: previous.candidate.authorityReceipt },
    candidate.snapshot, candidate.authorityReceipt);
}
export function witnessDecision(candidate: Candidate, previous: Publication | undefined, roots: WitnessRoots, key: HybridPrivateKey) {
  checkWitnessTransition(previous, candidate, roots);
  const observedAt = new Date().toISOString();
  if (previous && observedAt < previous.receipt.payload.observedAt) throw new Error('Witness clock regressed');
  const payload = { ...bindings(roots, candidate.authorityReceipt, candidate.proof.payload.previousReceiptDigest),
    candidateDigest: hash(candidate.proof), observedAt };
  return verifyPublication({ candidate, receipt: signDocument(payload, roots.keyId, key, RECEIPT, 'native') }, roots);
}
