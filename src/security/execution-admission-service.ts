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
  executionAdmissionNonce, executionAdmissionOwner, executionAdmissionScope, executionAdmissionFloorV2, executionAdmissionTransaction, initializeExecutionAdmission, inspectExecutionAdmission,
  executionAdmissionReceiptDigest, verifyExecutionAdmissionReceipt, verifyExecutionAdmissionResponse, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor, type ExecutionAdmissionLookup,
  type ExecutionAdmissionDecision, type ExecutionAdmissionReceipt, type ExecutionAdmissionResult, type ExecutionAdmissionRoots,
} from './execution-admission.js';
import type { bindExecutionAdmissionRecoveryAnchor } from './execution-admission-recovery-anchor.js';
import { MAX_ADMISSION_V2_SEGMENTS, migrateExecutionAdmissionV2, openExecutionAdmissionV2, retainExecutionAdmissionV2Floor } from './execution-admission-v2.js';
import { openDetachedAdmissionV2History } from './execution-admission-v2-archive.js';

const config = z.object({
  port: servicePort, tls: serviceTls, db: trustPath, signingKeyFile: trustPath,
  witnessId: trustId, stream: z.uuidv4(), witnessKeyDigest: digestHex,
  v2: z.object({ migrationReceiptFile: trustPath, migrationDigest: digestHex.optional(),
    archivePins: z.array(z.object({ file: trustPath, digest: digestHex }).strict()).min(1).max(MAX_ADMISSION_V2_SEGMENTS).optional(),
    recoveryAnchor: z.object({ readerProfile: trustPath, submitProfile: trustPath,
      continuousCatchup: z.literal(true).optional(),
    }).strict().optional(),
  }).strict().refine(v => !(v.archivePins || v.recoveryAnchor) || !!v.migrationDigest).optional(),
  scopes: z.array(executionAdmissionScope).min(1).max(64), retainedReceiptFile: trustPath.optional(), claimTokenSha256: digestHex, readTokenSha256: digestHex,
}).strict();
function requests(format: 1 | 2) {
  const shape = { nonce: executionAdmissionNonce, floor: (format === 2 ? executionAdmissionFloorV2 : executionAdmissionFloor).optional() };
  return { claim: z.object({ ...shape, input: executionAdmissionClaim }).strict(),
    lookup: z.object({ ...shape, input: executionAdmissionLookup }).strict() };
}

function setup(file: string) {
  const c = config.parse(JSON.parse(protectedText(file, 64 * 1024, true)));
  const { privateKey, publicKey } = parseHybridPrivateKey(JSON.parse(protectedText(c.signingKeyFile, 16384, true)), 'native');
  if (c.claimTokenSha256 === c.readTokenSha256 || hash(publicKey) !== c.witnessKeyDigest || publicKey.mldsa.alg !== 'ml-dsa-65') {
    throw new Error('Invalid admission service provisioning');
  }
  const roots = { stream: c.stream, witnessId: c.witnessId, publicKey };
  const retainedFloor = c.retainedReceiptFile ? readRetainedExecutionAdmissionFloor(c.retainedReceiptFile, roots, c.v2 ? 2 : 1) : undefined;
  const store = { db: c.db, scopes: c.scopes, roots, retainedFloor };
  const v2 = c.v2 ? { ...store, expectedMigrationDigest: c.v2.migrationDigest, archivePins: c.v2.archivePins,
    migrationFloor: readRetainedExecutionAdmissionFloor(c.v2.migrationReceiptFile, roots) } : undefined;
  return { c, privateKey, store, v2 };
}

export function initExecutionAdmissionService(file: string) {
  const { store, v2 } = setup(file);
  if (v2) throw new Error('V2 requires explicit migration');
  initializeExecutionAdmission(store);
}

export function migrateExecutionAdmissionService(file: string, v1: string) {
  const { c, v2, privateKey } = setup(file);
  if (!v2 || v2.expectedMigrationDigest || c.v2?.recoveryAnchor) throw new Error('V2 migration requires a staging configuration');
  return migrateExecutionAdmissionV2(v2, v1, privateKey);
}

export async function startExecutionAdmissionService(file: string) {
  const { c, privateKey, store, v2 } = setup(file);
  const format = v2 ? 2 : 1, schemas = requests(format), serverTls = tlsOptions(c.tls);
  const archive = v2?.expectedMigrationDigest && c.v2?.archivePins
    ? openDetachedAdmissionV2History({ ...v2, expectedMigrationDigest: v2.expectedMigrationDigest }, c.v2.archivePins)
    : undefined;
  const segmentStore = v2 ? openExecutionAdmissionV2(v2, privateKey) : undefined;
  try {
    if (!segmentStore) inspectExecutionAdmission(store);
    if (archive && segmentStore) segmentStore.requireDetachedPrefix(archive.range.segments,
      { sequence: archive.range.last, digest: archive.range.receiptDigest }, archive.range.manifestDigest);
  } catch (error) { segmentStore?.close(); throw error; }
  const anchorPolicy = c.v2?.recoveryAnchor;
  let anchor: ReturnType<typeof bindExecutionAdmissionRecoveryAnchor> | undefined;
  let retainedAnchor: ExecutionAdmissionFloor | undefined;
  const continuous = anchorPolicy?.continuousCatchup === true;
  let anchoring = false, anchorReady = !anchorPolicy, stopped = false;
  let catchupTimer: NodeJS.Timeout | undefined;
  let backoffMs = 1000;
  function floorMatches(a: ExecutionAdmissionFloor, b: ExecutionAdmissionFloor) {
    return a.sequence === b.sequence && a.digest === b.digest;
  }
  async function synchronizeAnchor(maxBatches: number) {
    if (!anchor || !segmentStore || stopped) throw new Error('Admission recovery anchor unavailable');
    let witnessed: ExecutionAdmissionFloor = (await anchor.head(retainedAnchor)).payload.floor;
    if (stopped) throw new Error('Admission recovery anchor stopped');
    let local = segmentStore.recoveryHistory(witnessed, anchor.batchLimit);
    retainedAnchor = witnessed;
    for (let i = 0; local.receipts.length && i < maxBatches; i++) {
      const confirmed: ExecutionAdmissionFloor = (await anchor.advance(witnessed, local.receipts)).payload.floor;
      if (stopped) throw new Error('Admission recovery anchor stopped');
      local = segmentStore.recoveryHistory(confirmed, anchor.batchLimit);
      retainedAnchor = witnessed = confirmed;
    }
    return { floor: witnessed, complete: floorMatches(local.head, witnessed) };
  }
  function scheduleCatchup() {
    if (!continuous || stopped || anchorReady || catchupTimer) return;
    catchupTimer = setTimeout(async () => {
      catchupTimer = undefined;
      if (stopped || anchorReady) return;
      if (anchoring) { scheduleCatchup(); return; }
      anchoring = true;
      try {
        // Only a signed floor returned by the independent service advances between passes/restarts.
        // Partial results may be durable but do not grant any activation or ready state.
        anchorReady = (await synchronizeAnchor(2)).complete;
        backoffMs = 1000;
      } catch {
        anchorReady = false;
        backoffMs = Math.min(8000, backoffMs * 2);
      } finally {
        anchoring = false;
        scheduleCatchup();
      }
    }, backoffMs);
    catchupTimer.unref();
  }
  if (anchorPolicy) {
    try {
      if (!segmentStore || !v2?.expectedMigrationDigest) throw new Error('Recovery anchor requires a pinned V2 migration');
      const { bindExecutionAdmissionRecoveryAnchor } = await import('./execution-admission-recovery-anchor.js');
      anchor = bindExecutionAdmissionRecoveryAnchor(anchorPolicy.readerProfile, anchorPolicy.submitProfile,
        { ...v2, expectedMigrationDigest: v2.expectedMigrationDigest }, c.port);
      segmentStore.recoveryHistory(anchor.genesis, 1); // require the exact independently provisioned V2 genesis
      const initial = await synchronizeAnchor(2); // stale or mismatching local history never starts
      anchorReady = initial.complete;
      if (!anchorReady && !continuous) throw new Error('Bounded admission catch-up incomplete');
    } catch (error) { segmentStore?.close(); throw error; }
  }
  function crossCheckHistorical(input: ExecutionAdmissionClaim | ExecutionAdmissionLookup, decision: ExecutionAdmissionDecision): ExecutionAdmissionDecision {
    if (archive && decision.disposition === 'historical' && decision.receipt &&
        decision.receipt.payload.sequence >= archive.range.first && decision.receipt.payload.sequence <= archive.range.last) {
      // Hot store authenticates request scope, floor and any claim binding; the separately pinned
      // physical archive must agree before the recorded historical result can be returned.
      const historical = archive.lookup(executionAdmissionOwner(input));
      if (historical.status !== 'VerifiedHistorical' ||
          executionAdmissionReceiptDigest(historical.receipt) !== executionAdmissionReceiptDigest(decision.receipt)) {
        throw new Error('Detached admission history disagrees with local history');
      }
      return { disposition: 'historical', receipt: historical.receipt };
    }
    return decision;
  }
  let window = performance.now(), reads = 0, claims = 0;
  const server = createServer({ ...serverLimits, ...serverTls }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') {
        return anchorReady ? trustResponse(res, 200, { ok: true })
          : trustResponse(res, 503, { ok: false, problem: 'AdmissionAnchorNotReady' });
      }
      const claim = req.method === 'POST' && req.url === '/v' + format + '/claim';
      if (!claim && !(req.method === 'POST' && req.url === '/v' + format + '/status')) throw new TrustHttpError(404, 'NotFound');
      if (!bearerMatches(req.headers.authorization, claim ? c.claimTokenSha256 : c.readTokenSha256)) throw new TrustHttpError(401, 'Unauthorized');
      const now = performance.now();
      if (now - window >= 1000) { window = now; reads = 0; claims = 0; }
      if (claim ? ++claims > 8 : ++reads > 12) throw new TrustHttpError(429, 'Busy');
      const parsed = (claim ? schemas.claim : schemas.lookup).safeParse(await boundedBody(req, 4096));
      if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
      if (res.destroyed || req.socket.destroyed) return;
      const { nonce, floor, input } = parsed.data;
      if (claim && anchor && segmentStore) {
        // Do not queue waiting claims while performing network/SQLite operations. Anchor progress may catch
        // up durable historical claims, but can never convert them into a new authorization.
        if (anchoring && !continuous) throw new TrustHttpError(429, 'Busy');
        const historical = segmentStore.decide(input, floor, true, false);
        if (historical.disposition === 'historical') {
          return trustResponse(res, 200, attestExecutionAdmission(store.roots, privateKey, crossCheckHistorical(input, historical), nonce, 'claim',
            input, floor, format, v2?.expectedMigrationDigest));
        }
        if (!anchorReady) throw new TrustHttpError(503, 'AdmissionAnchorNotReady');
        if (anchoring) throw new TrustHttpError(429, 'Busy');
        anchoring = true;
        try {
          const before = await synchronizeAnchor(1);
          if (!before.complete) throw new Error('Bounded admission catch-up incomplete');
          const priorAnchor = before.floor;
          if (res.destroyed || req.socket.destroyed) return;
          const decision = segmentStore.decide(input, floor, true);
          if (decision.disposition !== 'new' || !decision.receipt) throw new Error('Serialized admission did not create an exact receipt');
          const expected = { sequence: decision.receipt.payload.sequence, digest: executionAdmissionReceiptDigest(decision.receipt) };
          // The local commit already consumed the opportunity to authorize. Any error or ambiguous response
          // below permanently denies activation for this operation. Retrying returns historical only.
          const confirmation = (await anchor.advance(priorAnchor, [decision.receipt])).payload;
          if (confirmation.disposition !== 'advanced' || !floorMatches(confirmation.floor, expected)) {
            throw new Error('Independent anchor did not acknowledge the exact new receipt');
          }
          const local = segmentStore.recoveryHistory(expected, 1);
          if (!floorMatches(local.head, expected)) throw new Error('Local admission head changed during anchoring');
          retainedAnchor = confirmation.floor;
          if (res.destroyed || req.socket.destroyed) return;
          return trustResponse(res, 200, attestExecutionAdmission(store.roots, privateKey, decision, nonce, 'claim', input,
            floor, format, v2?.expectedMigrationDigest));
        } catch (error) {
          if (continuous) {
            anchorReady = false;
            scheduleCatchup();
          }
          throw error;
        } finally { anchoring = false; }
      }
      const decision = crossCheckHistorical(input, segmentStore ? segmentStore.decide(input, floor, claim)
        : executionAdmissionTransaction(store, input, floor, claim ? privateKey : undefined));
      // Ephemeral activation is emitted only after the required durable boundaries.
      return trustResponse(res, 200, attestExecutionAdmission(store.roots, privateKey, decision, nonce, claim ? 'claim' : 'lookup', input, floor, format, v2?.expectedMigrationDigest));
    } catch (error) {
      if (!res.headersSent && !res.destroyed) trustResponse(res, error instanceof TrustHttpError ? error.status : error instanceof ExecutionAdmissionConflict ? 409 : 503,
        { problem: error instanceof TrustHttpError ? error.code : error instanceof ExecutionAdmissionConflict ? 'AdmissionConflict' : 'AdmissionUnavailable' });
    }
  });
  try {
    await listenLocal(server, c.port);
    if (segmentStore) server.once('close', () => {
      stopped = true;
      if (catchupTimer) clearTimeout(catchupTimer);
      segmentStore.close();
    });
    scheduleCatchup();
    return server;
  } catch (error) { segmentStore?.close(); throw error; }
}

const clientConfig = z.object({
  endpoint: localEndpoint, witnessId: trustId, stream: z.uuidv4(), migrationDigest: digestHex.optional(),
  publicKey: z.object({ ed25519: z.string().max(256), mldsa: z.object({
    kty: z.literal('ML-DSA'), alg: z.literal('ml-dsa-65'), pub: z.string().max(3500),
  }).strict() }).strict(),
}).strict();

export function executionAdmissionClientRoots(file: string) {
  const { endpoint, publicKey: p, migrationDigest, ...expected } = clientConfig.parse(JSON.parse(protectedText(file, 16384, true)));
  const publicKey = { ed25519: ed25519PublicKey(p.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
    mldsa: parseMlDsaKey(p.mldsa, false, 'native') };
  return { endpoint, migrationDigest, roots: { ...expected, publicKey } };
}

export function readRetainedExecutionAdmissionFloor(file: string, roots: ExecutionAdmissionRoots, format: 1 | 2 = 1): ExecutionAdmissionFloor {
  const receipt = verifyExecutionAdmissionReceipt(JSON.parse(protectedText(file, 8192, false)), roots, format);
  return Object.freeze({ sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) });
}

export function readExecutionAdmissionInspectionInputs(readerProfile: string, scopesFile: string) {
  const { roots, migrationDigest } = executionAdmissionClientRoots(readerProfile);
  const scopes = z.array(executionAdmissionScope).min(1).max(64).parse(JSON.parse(protectedText(scopesFile, 64 * 1024, false)));
  return { roots, scopes, migrationDigest };
}

/** Offline inspection: no service network calls, daemon signing key, or repair. */
export function inspectExecutionAdmissionFiles(db: string, readerProfile: string, scopesFile: string, retainedReceiptFile?: string) {
  const { roots, scopes } = readExecutionAdmissionInspectionInputs(readerProfile, scopesFile);
  const retainedFloor = retainedReceiptFile ? readRetainedExecutionAdmissionFloor(retainedReceiptFile, roots) : undefined;
  const verified = inspectExecutionAdmission({ db, roots, scopes, retainedFloor });
  return { ...verified, history: 'verified-v1-local-prefix', independentFloor: retainedFloor ? 'matched' : 'not-provided' };
}

export function retainExecutionAdmissionV2FloorFiles(db: string, readerProfile: string, scopesFile: string,
  migrationReceiptFile: string, currentReceiptFile: string, candidateReceiptFile: string, output: string) {
  const { roots, migrationDigest } = executionAdmissionClientRoots(readerProfile);
  const scopes = z.array(executionAdmissionScope).min(1).max(64).parse(JSON.parse(protectedText(scopesFile, 64 * 1024, false)));
  const migrationFloor = readRetainedExecutionAdmissionFloor(migrationReceiptFile, roots);
  const retainedFloor = readRetainedExecutionAdmissionFloor(currentReceiptFile, roots, 2);
  const candidate = verifyExecutionAdmissionReceipt(JSON.parse(protectedText(candidateReceiptFile, 8192, false)), roots, 2);
  return retainExecutionAdmissionV2Floor({ db, roots, scopes, migrationFloor, retainedFloor,
    expectedMigrationDigest: migrationDigest }, candidate, output);
}

type AdmissionEndpoint = ReturnType<typeof executionAdmissionClientRoots>;
async function claimAt({ endpoint, roots, migrationDigest }: AdmissionEndpoint, q: ExecutionAdmissionClaim,
  prior?: ExecutionAdmissionFloor): Promise<ExecutionAdmissionResult> {
  const input = executionAdmissionClaim.parse(q);
  if (input.stream !== roots.stream) throw new Error('Admission claim stream mismatch');
  const nonce = randomBytes(32).toString('base64url');
  const format = migrationDigest === undefined ? 1 : 2;
  const floor = prior === undefined ? undefined : (format === 2 ? executionAdmissionFloorV2 : executionAdmissionFloor).parse(prior);
  const result = verifyExecutionAdmissionResponse(await trustRequest(endpoint, '/v' + format + '/claim', 16384, { nonce, input, floor }),
    roots, nonce, 'claim', input, floor, format, migrationDigest);
  if (!result.receipt || result.disposition === 'unknown') throw new Error('Invalid admission claim response');
  return { receipt: result.receipt, disposition: result.disposition };
}

async function lookupAt({ endpoint, roots, migrationDigest }: AdmissionEndpoint, q: ExecutionAdmissionLookup,
  prior?: ExecutionAdmissionFloor): Promise<ExecutionAdmissionReceipt | undefined> {
  const input = executionAdmissionLookup.parse(q);
  if (input.stream !== roots.stream) throw new Error('Admission lookup stream mismatch');
  const nonce = randomBytes(32).toString('base64url');
  const format = migrationDigest === undefined ? 1 : 2;
  const floor = prior === undefined ? undefined : (format === 2 ? executionAdmissionFloorV2 : executionAdmissionFloor).parse(prior);
  const result = verifyExecutionAdmissionResponse(await trustRequest(endpoint, '/v' + format + '/status', 16384, { nonce, input, floor }),
    roots, nonce, 'lookup', input, floor, format, migrationDigest);
  return result.receipt ?? undefined;
}


/** Pin the trusted signing roots and remote configuration for the whole Gateway process generation. */
export function bindExecutionAdmissionClients(writer: AdmissionEndpoint, reader: AdmissionEndpoint) {
  if (writer.migrationDigest !== reader.migrationDigest) throw new Error('Admission reader and writer migration pins differ');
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
