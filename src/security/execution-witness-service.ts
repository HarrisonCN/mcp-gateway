import { randomBytes } from 'node:crypto';
import { createServer } from 'node:https';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { parseHybridPrivateKey } from './pq-documents.js';
import { ed25519PublicKey, parseMlDsaKey } from './pq.js';
import { trustId } from './trust-store.js';
import { bearerMatches, boundedBody, listenLocal, localEndpoint, protectedText, serverLimits, servicePort, serviceTls, tlsOptions,
  TrustHttpError, trustPath, trustRequest, trustResponse } from './trust-service-io.js';
import type { CheckpointV2 } from './audit-checkpoints.js';
import { readBoundedJson } from './trusted-input.js';
import { digestHex, hash } from './witness-v2.js';
import { ExecutionWitnessSignerTrust } from './execution-witness-signer-trust.js';
import { ExecutionWitnessConflict, executionWitnessFloor, executionWitnessNonce, executionWitnessScope, initializeExecutionWitness,
  inspectExecutionWitness, readExecutionWitnessHead, verifyExecutionWitnessReceipt, verifyExecutionWitnessHead, verifyWitnessedExecutionCheckpoint, witnessExecutionCheckpoint } from './execution-witness.js';

const config = z.object({
  port: servicePort, tls: serviceTls, db: trustPath, signingKeyFile: trustPath,
  witnessId: trustId, signerTrustDigest: digestHex, auditSnapshotFile: trustPath, scope: executionWitnessScope,
  witnessKeyDigest: digestHex, submitTokenSha256: digestHex, readTokenSha256: digestHex,
  auditSignerRuntimeSettingsFile: trustPath.optional(), auditSignerAuthorityDigest: digestHex.optional(),
}).strict().refine(c => Boolean(c.auditSignerRuntimeSettingsFile) === Boolean(c.auditSignerAuthorityDigest));

function setup(path: string) {
  const c = config.parse(JSON.parse(protectedText(path, 16384, true)));
  const { privateKey, publicKey } = parseHybridPrivateKey(JSON.parse(protectedText(c.signingKeyFile, 16384, true)), 'native');
  const auditSnapshot = JSON.parse(protectedText(c.auditSnapshotFile, 65536, false));
  if (c.submitTokenSha256 === c.readTokenSha256 || hash(publicKey) !== c.witnessKeyDigest) throw new Error('Invalid execution witness provisioning');
  const signerTrust = c.auditSignerRuntimeSettingsFile ? new ExecutionWitnessSignerTrust(c.auditSignerRuntimeSettingsFile, c.scope, publicKey) : undefined;
  if (signerTrust && signerTrust.trustRootDigest !== c.auditSignerAuthorityDigest) throw new Error('Invalid audit signer authority pin');
  const store = { db: c.db, auditSnapshot, signerTrust, roots: {
    witnessId: c.witnessId, scope: c.scope, publicKey, signerTrustDigest: c.signerTrustDigest,
    signerAuthorityDigest: c.auditSignerAuthorityDigest,
  } };
  return { c, privateKey, store };
}

export function initExecutionWitnessService(file: string) {
  const { store } = setup(file);
  initializeExecutionWitness(store);
}

export async function startExecutionWitnessService(file: string) {
  const { c, privateKey, store } = setup(file);
  inspectExecutionWitness(store);
  let window = performance.now(), reads = 0, writes = 0;
  const server = createServer({ ...serverLimits, ...tlsOptions(c.tls) }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return trustResponse(res, 200, { ok: true });
      const submit = req.method === 'POST' && req.url === '/v1/checkpoints';
      if (!submit && !(req.method === 'POST' && req.url === '/v1/head')) throw new TrustHttpError(404, 'NotFound');
      if (!bearerMatches(req.headers.authorization, submit ? c.submitTokenSha256 : c.readTokenSha256)) throw new TrustHttpError(401, 'Unauthorized');
      const now = performance.now();
      if (now - window >= 1000) { window = now; reads = 0; writes = 0; }
      if (submit ? ++writes > 8 : ++reads > 12) throw new TrustHttpError(429, 'Busy');
      if (submit) {
        const input = await boundedBody(req, 8192);
        return trustResponse(res, 200, witnessExecutionCheckpoint(store, input, privateKey));
      }
      const parsed = z.object({ nonce: executionWitnessNonce, floor: executionWitnessFloor.optional() }).strict().safeParse(await boundedBody(req, 256));
      if (!parsed.success) throw new TrustHttpError(400, 'InvalidChallenge');
      return trustResponse(res, 200, readExecutionWitnessHead(store, parsed.data.nonce, privateKey, parsed.data.floor));
    } catch (error) {
      if (!res.headersSent && !res.destroyed) trustResponse(res, error instanceof TrustHttpError ? error.status : error instanceof ExecutionWitnessConflict ? 409 : 503,
        { problem: error instanceof TrustHttpError ? error.code : error instanceof ExecutionWitnessConflict ? 'CheckpointRejected' : 'WitnessUnavailable' });
    }
  });
  store.signerTrust?.start();
  server.once('close', () => store.signerTrust?.stop());
  try { return await listenLocal(server, c.port); }
  catch (error) { store.signerTrust?.stop(); throw error; }
}

const readerConfig = z.object({
  endpoint: localEndpoint, witnessId: trustId, scope: executionWitnessScope, signerTrustDigest: digestHex, signerAuthorityDigest: digestHex.optional(),
  publicKey: z.object({ ed25519: z.string().max(256), mldsa: z.object({
    kty: z.literal('ML-DSA'), alg: z.string().max(20), pub: z.string().max(3500),
  }).strict() }).strict(),
}).strict();
function clientRoots(file: string) {
  const { endpoint, publicKey: p, ...expected } = readerConfig.parse(JSON.parse(protectedText(file, 16384, true)));
  const publicKey = { ed25519: ed25519PublicKey(p.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
    mldsa: parseMlDsaKey(p.mldsa, false) };
  return { endpoint, roots: { ...expected, publicKey } };
}

/** New random challenge per request, pinned endpoint certificate and pinned independent signing roots. */
export async function fetchExecutionWitnessHead(file: string, previous?: unknown) {
  const { endpoint, roots } = clientRoots(file);
  const nonce = randomBytes(32).toString('base64url');
  const floor = previous === undefined ? undefined : verifyExecutionWitnessReceipt(previous, roots);
  // The maximum receipt suffix is 256 x 8192 bytes, including final head; freshness adds less than 16 KiB.
  const input = floor ? { nonce, floor: { sequence: floor.payload.sequence, digest: hash(floor) } } : { nonce };
  const max = floor ? 256 * 8192 + 16384 : 16384;
  return verifyExecutionWitnessHead(await trustRequest(endpoint, '/v1/head', max, input), roots, nonce, floor);
}

export async function checkExecutionWitnessCoverage(file: string, checkpoints: readonly CheckpointV2[], previous?: unknown) {
  const { roots } = clientRoots(file);
  const receipt = await fetchExecutionWitnessHead(file, previous);
  const checkpoint = checkpoints.find(c => c.payload.sequence === receipt.payload.sequence);
  if (!checkpoint) throw new Error('Ledger missing independently witnessed checkpoint');
  return verifyWitnessedExecutionCheckpoint(receipt, checkpoint, roots);
}

export async function submitExecutionWitnessCheckpointObject(file: string, checkpoint: CheckpointV2) {
  const { endpoint, roots } = clientRoots(file);
  return verifyWitnessedExecutionCheckpoint(await trustRequest(endpoint, '/v1/checkpoints', 8192, checkpoint), checkpoint, roots);
}
export async function submitExecutionWitnessCheckpoint(file: string, checkpointFile: string) {
  // The verifier runs the actual Checkpoint V2 codec before accessing fields.
  return submitExecutionWitnessCheckpointObject(file, readBoundedJson(checkpointFile, 8192) as CheckpointV2);
}
