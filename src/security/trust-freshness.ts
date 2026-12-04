import { z } from 'zod';
import { signDocument, verifyDocument } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { trustId, trustVersion } from './trust-store.js';
import { digestHex, hash, type Publication, type WitnessRoots } from './witness-v2.js';

const DOMAIN = 'sigilrail-trust-freshness:v1';
export const freshnessNonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const instant = z.iso.datetime({ precision: 3 });
export const freshnessLifetimeMs = 10_000;
const signedSuite = z.literal('ed25519+ml-dsa-65');
const proof = z.object({ keyId: trustId, payload: z.object({ format: z.literal(1), authorityId: trustId,
  witnessId: trustId, domain: trustId, storeId: trustId, epoch: trustId, revision: trustVersion.max(128),
  snapshotDigest: digestHex, receiptDigest: digestHex, policyDigest: digestHex, nonce: freshnessNonce,
  observedAt: instant, expiresAt: instant, witnessKeyVersion: trustVersion, keyId: trustId, signatureAlgorithm: signedSuite }).strict(),
  signature: z.object({ alg: z.literal('ed25519+ml-dsa-65'), ed25519: z.string().length(88), mldsa: z.string().length(4412) }).strict() }).strict();

function payload(publication: Publication, nonce: string, now: number) {
  const r = publication.receipt.payload;
  return { format: 1, authorityId: r.authorityId, witnessId: r.witnessId, domain: r.domain, storeId: r.storeId,
    epoch: r.epoch, revision: r.revision, snapshotDigest: r.snapshotDigest, receiptDigest: hash(publication.receipt),
    policyDigest: hash({ version: r.policyVersion, terminalRevision: r.terminalRevision, terminalDigest: r.terminalDigest, suite: r.signatureAlgorithm }),
    nonce: freshnessNonce.parse(nonce), observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + freshnessLifetimeMs).toISOString(), witnessKeyVersion: r.keyVersion,
    keyId: r.keyId, signatureAlgorithm: r.signatureAlgorithm };
}

export function attestFreshness(publication: Publication, nonce: string, roots: WitnessRoots, key: HybridPrivateKey) {
  const now = Date.now();
  if (now < Date.parse(publication.receipt.payload.observedAt)) throw new Error('Witness clock regressed');
  return signDocument(payload(publication, nonce, now), roots.keyId, key, DOMAIN, 'native');
}

export function verifyFreshness(input: unknown, publication: Publication, nonce: string, roots: WitnessRoots, now: number, skewMs: number) {
  const doc = proof.parse(input);
  const observed = Date.parse(doc.payload.observedAt);
  const expires = Date.parse(doc.payload.expiresAt);
  const expected = payload(publication, nonce, observed);
  if (observed > now + skewMs || observed < now - freshnessLifetimeMs || expires <= now ||
      observed < Date.parse(publication.receipt.payload.observedAt) || hash(expected) !== hash(doc.payload) ||
      !verifyDocument({ ...doc, payload: expected }, roots.publicKey, DOMAIN, { keyId: roots.keyId, backend: 'native' }).ok) {
    throw new Error('Untrusted freshness observation');
  }
  return { observed, expires };
}
