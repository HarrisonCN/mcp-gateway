import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { localPublication, readDurableTrustHead, recordPublication } from './durable-trust.js';
import { MAX_PUBLICATION } from './witness-log.js';
import { localEndpoint, trustRequest } from './trust-service-io.js';
import { checkWitnessTransition, hash, makeCandidate, verifyPublication, witnessRoots, type Publication } from './witness-v2.js';
import type { TrustWitnessPin } from './trust-witness.js';

export const independentWitness = z.object({ roots: witnessRoots, endpoint: localEndpoint }).strict();
export type IndependentWitness = z.infer<typeof independentWitness>;
const reply = z.object({ publication: z.unknown() }).strict();
export async function witnessHead(config: IndependentWitness, path = '/v2/head') {
  const { publication } = reply.parse(await trustRequest(config.endpoint, path, MAX_PUBLICATION + 512));
  return publication === null ? undefined : verifyPublication(publication, config.roots);
}

/** Authority and witness commit independently. Reconciliation never replaces a conflicting signed observation. */
export function authorityPublisher(db: string, pin: TrustWitnessPin, key: KeyObject, config: IndependentWitness) {
  const roots = config.roots, rootHash = hash(roots);
  let inFlight: Promise<Publication> | undefined;
  async function synchronize() {
    const current = readDurableTrustHead(db, pin, rootHash);
    const saved = localPublication(db, rootHash, current.snapshot.revision);
    const prior = await witnessHead(config);
    let publication: Publication;
    if (prior?.candidate.snapshot.revision === current.snapshot.revision) {
      if (hash(current.receipt) !== prior.receipt.payload.authorityReceiptDigest) throw new Error('Authority history conflict');
      publication = prior;
    } else {
      if (saved !== null || (prior && prior.receipt.payload.authorityReceiptDigest !== hash(current.previousReceipt))) {
        throw new Error('Authority or witness rollback');
      }
      const candidate = makeCandidate(current.snapshot, current.receipt, prior ? hash(prior.receipt) : null, roots, key);
      checkWitnessTransition(prior, candidate, roots);
      const response = reply.parse(await trustRequest(config.endpoint, '/v2/approve', MAX_PUBLICATION + 512, candidate));
      publication = verifyPublication(response.publication, roots);
      if (publication.receipt.payload.candidateDigest !== hash(candidate.proof)) throw new Error('Wrong witness decision');
    }
    const proof = { proof: publication.candidate.proof, receipt: publication.receipt };
    if (saved === null) recordPublication(db, rootHash, current.snapshot.revision, hash(current.receipt), proof);
    else if (hash(saved) !== hash(proof)) throw new Error('Published decision changed');
    return publication;
  }
  return () => inFlight ??= synchronize().finally(() => { inFlight = undefined; });
}
