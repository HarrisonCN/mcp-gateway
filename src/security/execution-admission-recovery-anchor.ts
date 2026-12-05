/** An independently held Admission V2 recovery floor, not admission, dispatch or consensus. */
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { createServer } from 'node:https';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { loadSqlite } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import {
  admissionScopeAllowed, admissionV1Root, executionAdmissionFloor, executionAdmissionFloorV2, executionAdmissionNonce, executionAdmissionReceiptDigest,
  executionAdmissionScope, MAX_V2_ADMISSIONS, prepareExecutionAdmissionReceiptVerifier, verifyExecutionAdmissionReceipt,
  type ExecutionAdmissionFloor, type ExecutionAdmissionReceipt, type ExecutionAdmissionStore,
} from './execution-admission.js';
import { canonical, parseHybridPrivateKey } from './pq-documents.js';
import { ed25519PublicKey, hybridSign, hybridVerify, parseMlDsaKey, type HybridPublicKey } from './pq.js';
import { bearerMatches, bindTrustRequest, boundedBody, listenLocal, localEndpoint, protectedText, serverLimits, servicePort, serviceTls,
  tlsOptions, TrustHttpError, trustPath, trustResponse } from './trust-service-io.js';
import { trustId, trustTime } from './trust-store.js';
import { digestHex, hash } from './witness-v2.js';

export const ADMISSION_ANCHOR_BATCH = 8;
const REQUEST_BYTES = 64 * 1024;
const MAX_DB_BYTES = 24 * 1024 * 1024;
const FRESH_MS = 5000;
const DOMAIN = 'sigilrail-execution-admission-recovery-anchor:v1\n';
const DDL = [
  'CREATE TABLE admission_anchor_root (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL CHECK(length(digest)=64)) STRICT',
  'CREATE TABLE admission_anchor_history (seq INTEGER PRIMARY KEY CHECK(seq BETWEEN 1 AND 2560), body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=8192)) STRICT',
] as const;

const hybridPin = z.object({ ed25519: z.string().max(256), mldsa: z.object({
  kty: z.literal('ML-DSA'), alg: z.literal('ml-dsa-65'), pub: z.string().max(2800),
}).strict() }).strict();
const pinSchema = z.object({ anchorId: trustId, anchorPublicKey: hybridPin, migrationDigest: digestHex,
  migrationFloor: executionAdmissionFloor, genesis: executionAdmissionFloorV2, admission: z.object({ stream: z.uuidv4(), witnessId: trustId, publicKey: hybridPin }).strict(),
  scopes: z.array(executionAdmissionScope).min(1).max(64),
}).strict();
const serviceSchema = z.object({ pin: pinSchema, db: trustPath, port: servicePort, tls: serviceTls,
  signingKeyFile: trustPath, genesisReceiptFile: trustPath, submitTokenSha256: digestHex, readTokenSha256: digestHex,
}).strict();
const clientSchema = z.object({ pin: pinSchema, endpoint: localEndpoint }).strict();
type Pin = z.infer<typeof pinSchema>;
const signature = z.object({ alg: z.literal('ed25519+ml-dsa-65'), ed25519: z.string().length(88), mldsa: z.string().length(4412) }).strict();
const body = z.object({ format: z.literal(1), anchorId: trustId, rootDigest: digestHex, nonce: executionAdmissionNonce,
  requestDigest: digestHex, kind: z.enum(['head', 'advance']), disposition: z.enum(['current', 'advanced', 'historical']),
  floor: executionAdmissionFloorV2, observedAt: trustTime,
}).strict();
const responseSchema = z.object({ payload: body, signature }).strict();
export type AdmissionRecoveryAnchorResponse = z.infer<typeof responseSchema>;

const headRequest = z.object({ nonce: executionAdmissionNonce, retained: executionAdmissionFloorV2.optional() }).strict();
const advanceRequest = z.object({ nonce: executionAdmissionNonce, expected: executionAdmissionFloorV2,
  receipts: z.array(z.unknown()).min(1).max(ADMISSION_ANCHOR_BATCH),
}).strict();
type Entry = { readonly floor: ExecutionAdmissionFloor; readonly receipt: ExecutionAdmissionReceipt };
class AnchorConflict extends Error {}
function publicKey(key: HybridPublicKey) {
  return hybridPin.parse({
    ed25519: ed25519PublicKey(key.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
    mldsa: parseMlDsaKey(key.mldsa, false, 'native'),
  });
}

function pinOf(raw: Pin): Pin {
  if (raw.genesis.sequence !== raw.migrationFloor.sequence + 1) throw new Error('V2 genesis does not immediately follow the pinned V1 migration terminal');
  const anchorPublicKey = publicKey(raw.anchorPublicKey), admission = { ...raw.admission, publicKey: publicKey(raw.admission.publicKey) };
  if (anchorPublicKey.ed25519 === admission.publicKey.ed25519 || anchorPublicKey.mldsa.pub === admission.publicKey.mldsa.pub) {
    throw new Error('Recovery anchor must use distinct signing key components');
  }
  const normalized = { ...raw, anchorPublicKey, admission, scopes: [...raw.scopes].sort((a, b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0) };
  if (normalized.scopes.some(rule => rule.stream !== admission.stream)
    || new Set(normalized.scopes.map(rule => canonical(rule))).size !== normalized.scopes.length) throw new Error('Invalid recovery anchor scopes');
  return normalized;
}

const requestDigest = (kind: 'head' | 'advance', floor: ExecutionAdmissionFloor | undefined, digests: readonly string[] = []) =>
  hash({ kind, floor: floor ?? null, receipts: digests });
const floorMatches = (a: ExecutionAdmissionFloor, b: ExecutionAdmissionFloor) => a.sequence === b.sequence && a.digest === b.digest;
const admissionConfig = (pin: Pin): ExecutionAdmissionStore => ({ db: '', roots: pin.admission, scopes: pin.scopes });

function verifiedEntry(input: unknown, pin: Pin, now: number, verify?: ReturnType<typeof prepareExecutionAdmissionReceiptVerifier>): Entry {
  const r = verify ? verify(input, 2) : verifyExecutionAdmissionReceipt(input, pin.admission, 2);
  if (r.payload.format !== 2 || r.payload.migrationDigest !== pin.migrationDigest ||
      r.payload.observedAt > now || r.payload.previousReceiptDigest === null || !admissionScopeAllowed(admissionConfig(pin), r.payload)) {
    throw new AnchorConflict('Receipt is not inside the pinned Admission V2 scope');
  }
  return { floor: { sequence: r.payload.sequence, digest: executionAdmissionReceiptDigest(r) }, receipt: r };
}
function successor(before: Entry, next: Entry) {
  if (next.floor.sequence !== before.floor.sequence + 1 || next.receipt.payload.previousReceiptDigest !== before.floor.digest
    || next.receipt.payload.observedAt < before.receipt.payload.observedAt) throw new AnchorConflict('Receipt continuity conflict');
}

function open(pathname: string, create: boolean) {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite unavailable');
  const path = databasePath(pathname, create), initial = lstatSync(path);
  if (initial.size > MAX_DB_BYTES) throw new Error('Recovery anchor capacity exceeded');
  const db = new sqlite.DatabaseSync(path);
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA locking_mode = EXCLUSIVE; PRAGMA busy_timeout = 1000');
    const pageSize = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
    if (!Number.isSafeInteger(pageSize) || pageSize < 512 || pageSize > 65_536) throw new Error('Invalid SQLite page size');
    db.exec('PRAGMA max_page_count = ' + Math.floor(MAX_DB_BYTES / pageSize));
    return { db, checkIdentity() {
      const current = lstatSync(databasePath(path, false));
      if (current.dev !== initial.dev || current.ino !== initial.ino || current.size > MAX_DB_BYTES) throw new Error('Recovery anchor store changed');
    } };
  } catch (error) { db.close(); throw error; }
}

function setup(file: string) {
  const c = serviceSchema.parse(JSON.parse(protectedText(file, REQUEST_BYTES, true)));
  const pin = pinOf(c.pin);
  const keys = parseHybridPrivateKey(JSON.parse(protectedText(c.signingKeyFile, 16384, true)), 'native');
  if (c.submitTokenSha256 === c.readTokenSha256 || canonical(publicKey(keys.publicKey)) !== canonical(pin.anchorPublicKey)) {
    throw new Error('Invalid independent recovery anchor provisioning');
  }
  return { c, pin, key: keys.privateKey, rootDigest: hash(pin) };
}

export function initializeExecutionAdmissionRecoveryAnchor(file: string) {
  const { c, pin, rootDigest } = setup(file);
  const entry = verifiedEntry(JSON.parse(protectedText(c.genesisReceiptFile, 8192, false)), pin, Date.now());
  if (!floorMatches(pin.genesis, entry.floor) || entry.receipt.payload.previousReceiptDigest !== pin.migrationFloor.digest) {
    throw new AnchorConflict('Genesis does not match the independent pin');
  }
  const { db } = open(c.db, true);
  try {
    db.exec('BEGIN EXCLUSIVE');
    DDL.forEach(ddl => db.exec(ddl));
    db.prepare('INSERT INTO admission_anchor_root VALUES (1, ?)').run(rootDigest);
    db.prepare('INSERT INTO admission_anchor_history VALUES (?, ?)').run(entry.floor.sequence, canonical(entry.receipt));
    db.exec('COMMIT');
    return entry.floor;
  } finally { db.close(); }
}

function recover(file: string) {
  const { c, pin, key, rootDigest } = setup(file);
  // Reuse only imported public material from this immutable provisioning. Every receipt
  // still verifies both signatures and the original scope, time, migration and predecessor.
  const verify = prepareExecutionAdmissionReceiptVerifier(pin.admission);
  const { db, checkIdentity } = open(c.db, false);
  const history = new Map<number, Entry>(), operations = new Set<string>();
  let current: Entry | undefined;
  try {
    db.exec('BEGIN EXCLUSIVE');
    checkIdentity();
    const integrity = db.prepare('PRAGMA quick_check(1)').all();
    const layout = db.prepare('SELECT type, CASE WHEN length(sql)<1024 THEN sql END AS sql FROM sqlite_schema ORDER BY name LIMIT 3').all();
    if (integrity.length !== 1 || integrity[0]?.quick_check !== 'ok' || layout.length !== DDL.length ||
      layout.some((row, i) => row.type !== 'table' || row.sql !== [...DDL].reverse()[i])) throw new Error('Invalid recovery anchor storage');
    if (db.prepare('SELECT CASE WHEN length(digest)=64 THEN digest END AS digest FROM admission_anchor_root WHERE id=1').all()[0]?.digest
      !== rootDigest) throw new Error('Recovery anchor roots changed');
    const rows = db.prepare('SELECT seq,CASE WHEN length(CAST(body AS BLOB))<=8192 THEN body END AS body FROM admission_anchor_history ORDER BY seq LIMIT ?')
      .all(MAX_V2_ADMISSIONS + 1);
    if (!rows.length || rows.length > MAX_V2_ADMISSIONS) throw new Error('Recovery anchor history is incomplete');
    const now = Date.now();
    for (const row of rows) {
      if (typeof row.body !== 'string') throw new Error('Missing bounded recovery anchor record');
      const entry = verifiedEntry(JSON.parse(row.body), pin, now, verify);
      if (entry.floor.sequence !== row.seq || row.body !== canonical(entry.receipt)
        || operations.has(entry.receipt.payload.operationKey)) throw new Error('Invalid canonical recovery anchor history');
      if (current) successor(current, entry);
      else if (!floorMatches(pin.genesis, entry.floor) || entry.receipt.payload.previousReceiptDigest !== pin.migrationFloor.digest) {
        throw new Error('Recovery anchor genesis changed');
      }
      history.set(entry.floor.sequence, entry);
      operations.add(entry.receipt.payload.operationKey);
      current = entry;
    }
    db.exec('COMMIT');
  } catch (error) { db.close(); throw error; }
  let tip = current!, fault = false;
  function checkedFloor(floor?: ExecutionAdmissionFloor) {
    if (fault) throw new Error('Recovery anchor requires restart');
    try { checkIdentity(); } catch (error) { fault = true; throw error; }
    if (floor && history.get(floor.sequence)?.floor.digest !== floor.digest) throw new AnchorConflict('Retained recovery floor not in history');
    if (Date.now() < tip.receipt.payload.observedAt) throw new Error('Clock is behind retained recovery floor');
  }
  function attest(nonce: string, kind: 'head' | 'advance', disposition: AdmissionRecoveryAnchorResponse['payload']['disposition'], request: string) {
    const payload = body.parse({ format: 1, anchorId: pin.anchorId, rootDigest, nonce, kind, disposition,
      requestDigest: request, floor: tip.floor, observedAt: Date.now() });
    return { payload, signature: hybridSign(key, DOMAIN + canonical(payload), 'native') };
  }
  return {
    c,
    close() { db.close(); },
    head(req: z.infer<typeof headRequest>) {
      checkedFloor(req.retained);
      return attest(req.nonce, 'head', 'current', requestDigest('head', req.retained));
    },
    advance(req: z.infer<typeof advanceRequest>) {
      checkedFloor(req.expected);
      const now = Date.now();
      let previous = history.get(req.expected.sequence)!;
      const batch = new Set<string>();
      const entries = req.receipts.map(input => {
        const entry = verifiedEntry(input, pin, now, verify);
        successor(previous, entry);
        previous = entry;
        const operation = entry.receipt.payload.operationKey;
        if (batch.has(operation)) throw new AnchorConflict('Repeated operation in recovery batch');
        batch.add(operation);
        return entry;
      });
      const digest = requestDigest('advance', req.expected, entries.map(e => e.floor.digest));
      if (req.expected.sequence !== tip.floor.sequence) {
        if (entries.every(e => history.get(e.floor.sequence)?.floor.digest === e.floor.digest)) {
          return attest(req.nonce, 'advance', 'historical', digest);
        }
        throw new AnchorConflict('Recovery batch does not extend the current floor');
      }
      if (entries.some(e => operations.has(e.receipt.payload.operationKey))) throw new AnchorConflict('Repeated operation in recovery history');
      try {
        db.exec('BEGIN EXCLUSIVE');
        const insert = db.prepare('INSERT INTO admission_anchor_history VALUES (?, ?)');
        for (const e of entries) insert.run(e.floor.sequence, canonical(e.receipt));
        db.exec('COMMIT');
        checkIdentity();
      } catch (error) {
        fault = true;
        try { db.exec('ROLLBACK'); } catch { /* No success or retry on ambiguous commit. */ }
        throw error;
      }
      for (const e of entries) {
        history.set(e.floor.sequence, e);
        operations.add(e.receipt.payload.operationKey);
        tip = e;
      }
      return attest(req.nonce, 'advance', 'advanced', digest);
    },
  };
}

export async function startExecutionAdmissionRecoveryAnchor(file: string) {
  const state = recover(file), { c } = state;
  try {
    let window = performance.now(), reads = 0, writes = 0;
    const server = createServer({ ...serverLimits, ...tlsOptions(c.tls) }, async (req, res) => {
      try {
        const advance = req.method === 'POST' && req.url === '/v1/advance';
        if (!advance && !(req.method === 'POST' && req.url === '/v1/head')) throw new TrustHttpError(404, 'NotFound');
        if (!bearerMatches(req.headers.authorization, advance ? c.submitTokenSha256 : c.readTokenSha256)) throw new TrustHttpError(401, 'Unauthorized');
        const now = performance.now();
        if (now - window >= 1000) { window = now; reads = 0; writes = 0; }
        if (advance ? ++writes > 4 : ++reads > 12) throw new TrustHttpError(429, 'Busy');
        if (advance) {
          const parsed = advanceRequest.safeParse(await boundedBody(req, REQUEST_BYTES));
          if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
          if (!res.destroyed && !req.socket.destroyed) trustResponse(res, 200, state.advance(parsed.data));
        } else {
          const parsed = headRequest.safeParse(await boundedBody(req, 1024));
          if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
          if (!res.destroyed && !req.socket.destroyed) trustResponse(res, 200, state.head(parsed.data));
        }
      } catch (error) {
        if (!res.headersSent && !res.destroyed) trustResponse(res, error instanceof TrustHttpError ? error.status : error instanceof AnchorConflict ? 409 : 503,
          { problem: error instanceof TrustHttpError ? error.code : error instanceof AnchorConflict ? 'RecoveryAnchorConflict' : 'RecoveryAnchorUnavailable' });
      }
    });
    await listenLocal(server, c.port);
    server.once('close', () => state.close());
    return server;
  } catch (error) { state.close(); throw error; }
}

function verifiedResponse(input: unknown, pin: Pin, nonce: string, kind: 'head' | 'advance', request: string,
  minimum: ExecutionAdmissionFloor) {
  const response = responseSchema.parse(input), p = response.payload;
  if (p.anchorId !== pin.anchorId || p.rootDigest !== hash(pin) || p.nonce !== nonce || p.kind !== kind || p.requestDigest !== request ||
    (kind === 'head' ? p.disposition !== 'current' : p.disposition === 'current') ||
    (p.disposition === 'advanced' && !floorMatches(p.floor, minimum)) ||
    Math.abs(Date.now() - p.observedAt) > FRESH_MS || p.floor.sequence < minimum.sequence ||
    (p.floor.sequence === minimum.sequence && p.floor.digest !== minimum.digest) ||
    !hybridVerify(pin.anchorPublicKey, DOMAIN + canonical(p), response.signature, 'native').ok) {
    throw new Error('Untrusted recovery anchor head');
  }
  return response;
}
function clientOf(file: string) {
  const { endpoint, pin } = clientSchema.parse(JSON.parse(protectedText(file, REQUEST_BYTES, true)));
  return { pin: pinOf(pin), transport: bindTrustRequest(endpoint) };
}
type Client = ReturnType<typeof clientOf>;
async function headAt({ pin, transport }: Client, retained?: ExecutionAdmissionFloor) {
  const nonce = randomBytes(32).toString('base64url');
  const req = headRequest.parse({ nonce, retained });
  return verifiedResponse(await transport.call('/v1/head', 8192, req), pin, nonce, 'head',
    requestDigest('head', req.retained), req.retained ?? pin.genesis);
}

async function advanceAt({ pin, transport }: Client, expected: ExecutionAdmissionFloor, receipts: unknown[]) {
  const nonce = randomBytes(32).toString('base64url');
  const req = advanceRequest.parse({ nonce, expected, receipts });
  const entries = req.receipts.map(item => verifiedEntry(item, pin, Date.now()));
  return verifiedResponse(await transport.call('/v1/advance', REQUEST_BYTES, req), pin, nonce, 'advance',
    requestDigest('advance', req.expected, entries.map(e => e.floor.digest)), entries.at(-1)!.floor);
}

/** Pin the exact independent stream, roots and transport credentials for the Admission process lifetime. */
export function bindExecutionAdmissionRecoveryAnchor(readerFile: string, submitFile: string,
  local: ExecutionAdmissionStore & { migrationFloor: ExecutionAdmissionFloor; expectedMigrationDigest: string }, servicePort: number) {
  const read = clientOf(readerFile), submit = clientOf(submitFile), pin = read.pin;
  if (hash(pin) !== hash(submit.pin) || read.transport.port !== submit.transport.port || read.transport.port === servicePort ||
      read.transport.certificateFingerprint !== submit.transport.certificateFingerprint ||
      read.transport.credentialDigest === submit.transport.credentialDigest ||
      admissionV1Root(admissionConfig(pin)) !== admissionV1Root(local) ||
      !floorMatches(pin.migrationFloor, local.migrationFloor) || pin.migrationDigest !== local.expectedMigrationDigest) {
    throw new Error('Admission and independent recovery anchor pins differ');
  }
  return Object.freeze({
    genesis: Object.freeze({ ...pin.genesis }),
    batchLimit: ADMISSION_ANCHOR_BATCH,
    head: (retained?: ExecutionAdmissionFloor) => headAt(read, retained),
    advance: (expected: ExecutionAdmissionFloor, receipts: unknown[]) => advanceAt(submit, expected, receipts),
  });
}

/** Supplying a previously retained independent floor detects server rollback below that floor. */
export const fetchExecutionAdmissionRecoveryAnchor = async (file: string, retained?: ExecutionAdmissionFloor) => headAt(clientOf(file), retained);
export const advanceExecutionAdmissionRecoveryAnchor = async (file: string, expected: ExecutionAdmissionFloor, receipts: unknown[]) =>
  advanceAt(clientOf(file), expected, receipts);
