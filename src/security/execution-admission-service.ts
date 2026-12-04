import { randomBytes } from 'node:crypto';
import { createServer } from 'node:https';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { parseHybridPrivateKey } from './pq-documents.js';
import { ed25519PublicKey, parseMlDsaKey } from './pq.js';
import { trustId } from './trust-store.js';
import { bearerMatches, boundedBody, listenLocal, localEndpoint, protectedText, serverLimits, servicePort, serviceTls, tlsOptions,
  TrustHttpError, trustPath, trustRequest, trustResponse } from './trust-service-io.js';
import { digestHex, hash } from './witness-v2.js';
import {
  attestExecutionAdmission, executionAdmissionClaim, ExecutionAdmissionConflict, executionAdmissionFloor, executionAdmissionLookup,
  executionAdmissionNonce, executionAdmissionScope, executionAdmissionTransaction, initializeExecutionAdmission, inspectExecutionAdmission,
  executionAdmissionReceiptDigest, verifyExecutionAdmissionReceipt, verifyExecutionAdmissionResponse, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor, type ExecutionAdmissionLookup,
  type ExecutionAdmissionReceipt, type ExecutionAdmissionResult, type ExecutionAdmissionRoots,
} from './execution-admission.js';

const config = z.object({
  port: servicePort, tls: serviceTls, db: trustPath, signingKeyFile: trustPath,
  witnessId: trustId, stream: z.uuidv4(), witnessKeyDigest: digestHex,
  scopes: z.array(executionAdmissionScope).min(1).max(64), retainedReceiptFile: trustPath.optional(), claimTokenSha256: digestHex, readTokenSha256: digestHex,
}).strict();
const requestBase = { nonce: executionAdmissionNonce, floor: executionAdmissionFloor.optional() };
const claimRequest = z.object({ ...requestBase, input: executionAdmissionClaim }).strict();
const lookupRequest = z.object({ ...requestBase, input: executionAdmissionLookup }).strict();

function setup(file: string) {
  const c = config.parse(JSON.parse(protectedText(file, 64 * 1024, true)));
  const { privateKey, publicKey } = parseHybridPrivateKey(JSON.parse(protectedText(c.signingKeyFile, 16384, true)), 'native');
  if (c.claimTokenSha256 === c.readTokenSha256 || hash(publicKey) !== c.witnessKeyDigest || publicKey.mldsa.alg !== 'ml-dsa-65') {
    throw new Error('Invalid admission service provisioning');
  }
  const roots = { stream: c.stream, witnessId: c.witnessId, publicKey };
  const retainedFloor = c.retainedReceiptFile ? readRetainedExecutionAdmissionFloor(c.retainedReceiptFile, roots) : undefined;
  return { c, privateKey, store: { db: c.db, scopes: c.scopes, roots, retainedFloor } };
}

export function initExecutionAdmissionService(file: string) {
  const { store } = setup(file);
  initializeExecutionAdmission(store);
}

export async function startExecutionAdmissionService(file: string) {
  const { c, privateKey, store } = setup(file);
  inspectExecutionAdmission(store);
  let window = performance.now(), reads = 0, claims = 0;
  const server = createServer({ ...serverLimits, ...tlsOptions(c.tls) }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return trustResponse(res, 200, { ok: true });
      const claim = req.method === 'POST' && req.url === '/v1/claim';
      if (!claim && !(req.method === 'POST' && req.url === '/v1/status')) throw new TrustHttpError(404, 'NotFound');
      if (!bearerMatches(req.headers.authorization, claim ? c.claimTokenSha256 : c.readTokenSha256)) throw new TrustHttpError(401, 'Unauthorized');
      const now = performance.now();
      if (now - window >= 1000) { window = now; reads = 0; claims = 0; }
      if (claim ? ++claims > 8 : ++reads > 12) throw new TrustHttpError(429, 'Busy');
      const parsed = (claim ? claimRequest : lookupRequest).safeParse(await boundedBody(req, 4096));
      if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
      if (res.destroyed || req.socket.destroyed) return;
      const { nonce, floor, input } = parsed.data;
      const decision = executionAdmissionTransaction(store, input, floor, claim ? privateKey : undefined);
      // The ephemeral activation is signed after the durable commit, then emitted only on this response.
      // Loss of the response does not return dispatch eligibility to a later retry.
      return trustResponse(res, 200, attestExecutionAdmission(store.roots, privateKey, decision, nonce, claim ? 'claim' : 'lookup', input, floor));
    } catch (error) {
      if (!res.headersSent && !res.destroyed) trustResponse(res, error instanceof TrustHttpError ? error.status : error instanceof ExecutionAdmissionConflict ? 409 : 503,
        { problem: error instanceof TrustHttpError ? error.code : error instanceof ExecutionAdmissionConflict ? 'AdmissionConflict' : 'AdmissionUnavailable' });
    }
  });
  return listenLocal(server, c.port);
}

const clientConfig = z.object({
  endpoint: localEndpoint, witnessId: trustId, stream: z.uuidv4(),
  publicKey: z.object({ ed25519: z.string().max(256), mldsa: z.object({
    kty: z.literal('ML-DSA'), alg: z.literal('ml-dsa-65'), pub: z.string().max(3500),
  }).strict() }).strict(),
}).strict();

export function executionAdmissionClientRoots(file: string) {
  const { endpoint, publicKey: p, ...expected } = clientConfig.parse(JSON.parse(protectedText(file, 16384, true)));
  const publicKey = { ed25519: ed25519PublicKey(p.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
    mldsa: parseMlDsaKey(p.mldsa, false, 'native') };
  return { endpoint, roots: { ...expected, publicKey } };
}

export function readRetainedExecutionAdmissionFloor(file: string, roots: ExecutionAdmissionRoots): ExecutionAdmissionFloor {
  const receipt = verifyExecutionAdmissionReceipt(JSON.parse(protectedText(file, 8192, false)), roots);
  return Object.freeze({ sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) });
}

export function readExecutionAdmissionInspectionInputs(readerProfile: string, scopesFile: string) {
  const { roots } = executionAdmissionClientRoots(readerProfile);
  const scopes = z.array(executionAdmissionScope).min(1).max(64).parse(JSON.parse(protectedText(scopesFile, 64 * 1024, false)));
  return { roots, scopes };
}

/** Offline inspection: no service network calls, daemon signing key, or repair. */
export function inspectExecutionAdmissionFiles(db: string, readerProfile: string, scopesFile: string, retainedReceiptFile?: string) {
  const { roots, scopes } = readExecutionAdmissionInspectionInputs(readerProfile, scopesFile);
  const retainedFloor = retainedReceiptFile ? readRetainedExecutionAdmissionFloor(retainedReceiptFile, roots) : undefined;
  const verified = inspectExecutionAdmission({ db, roots, scopes, retainedFloor });
  return { ...verified, history: 'verified-v1-local-prefix', independentFloor: retainedFloor ? 'matched' : 'not-provided' };
}

type AdmissionEndpoint = ReturnType<typeof executionAdmissionClientRoots>;
async function claimAt({ endpoint, roots }: AdmissionEndpoint, q: ExecutionAdmissionClaim,
  prior?: ExecutionAdmissionFloor): Promise<ExecutionAdmissionResult> {
  const input = executionAdmissionClaim.parse(q);
  if (input.stream !== roots.stream) throw new Error('Admission claim stream mismatch');
  const nonce = randomBytes(32).toString('base64url');
  const floor = prior === undefined ? undefined : executionAdmissionFloor.parse(prior);
  const result = verifyExecutionAdmissionResponse(await trustRequest(endpoint, '/v1/claim', 16384, { nonce, input, floor }),
    roots, nonce, 'claim', input, floor);
  if (!result.receipt || result.disposition === 'unknown') throw new Error('Invalid admission claim response');
  return { receipt: result.receipt, disposition: result.disposition };
}

async function lookupAt({ endpoint, roots }: AdmissionEndpoint, q: ExecutionAdmissionLookup,
  prior?: ExecutionAdmissionFloor): Promise<ExecutionAdmissionReceipt | undefined> {
  const input = executionAdmissionLookup.parse(q);
  if (input.stream !== roots.stream) throw new Error('Admission lookup stream mismatch');
  const nonce = randomBytes(32).toString('base64url');
  const floor = prior === undefined ? undefined : executionAdmissionFloor.parse(prior);
  const result = verifyExecutionAdmissionResponse(await trustRequest(endpoint, '/v1/status', 16384, { nonce, input, floor }),
    roots, nonce, 'lookup', input, floor);
  return result.receipt ?? undefined;
}


/** Pin the trusted signing roots and remote configuration for the whole Gateway process generation. */
export function bindExecutionAdmissionClients(writer: AdmissionEndpoint, reader: AdmissionEndpoint) {
  const claimed = structuredClone(writer), queried = structuredClone(reader);
  return Object.freeze({
    claim: (q: ExecutionAdmissionClaim, prior?: ExecutionAdmissionFloor) => claimAt(claimed, q, prior),
    lookup: (q: ExecutionAdmissionLookup, prior?: ExecutionAdmissionFloor) => lookupAt(queried, q, prior),
  });
}

export const claimExecutionAdmission = (file: string, q: ExecutionAdmissionClaim, prior?: ExecutionAdmissionFloor) =>
  claimAt(executionAdmissionClientRoots(file), q, prior);
export const lookupExecutionAdmission = (file: string, q: ExecutionAdmissionLookup, prior?: ExecutionAdmissionFloor) =>
  lookupAt(executionAdmissionClientRoots(file), q, prior);
