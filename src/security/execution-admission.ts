/** Independently persisted one-shot eligibility. A claim is not proof of dispatch or remote execution. */
import { lstatSync } from 'node:fs';
import { z } from 'zod';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { canonical } from './pq-documents.js';
import { hybridSign, hybridVerify, prepareNativeHybridVerifier, type HybridPrivateKey, type HybridPublicKey } from './pq.js';
import { trustId, trustTime, trustVersion } from './trust-store.js';
import { digestHex, hash } from './witness-v2.js';

export const MAX_ADMISSIONS = 512;
export const MAX_V2_ADMISSIONS = MAX_ADMISSIONS + 4 * 512;
export const MAX_DB_BYTES = 8 * 1024 * 1024;
const FROZEN_V1 = 14701;
const MAX_FRESH_SKEW = 5_000;
const DDL = `CREATE TABLE admissions (seq INTEGER PRIMARY KEY CHECK(seq BETWEEN 0 AND 512),
operation_key TEXT NOT NULL UNIQUE CHECK(length(operation_key) IN (0,64)),
evidence TEXT NOT NULL CHECK(length(evidence) <= 8192)) STRICT`;
const scope = {
  stream: z.uuidv4(), domain: trustId, tenant: trustId, subject: trustId, workload: trustId,
  operation: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/),
};
export const executionAdmissionScope = z.object({ ...scope, protocol: z.enum(['connect', 'graphql']) }).strict();
export const executionAdmissionLookup = z.object({ ...scope, operationKey: digestHex }).strict();
export const executionAdmissionClaim = executionAdmissionScope.extend({
  operationKey: digestHex, requestDigest: digestHex, executionId: z.uuidv4(),
}).strict();
export const executionAdmissionFloor = z.object({ sequence: trustVersion.max(MAX_ADMISSIONS), digest: digestHex }).strict();
export const executionAdmissionNonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const receiptBody = executionAdmissionClaim.extend({
  format: z.literal(1), witnessId: trustId, sequence: trustVersion.max(MAX_ADMISSIONS),
  previousReceiptDigest: digestHex.nullable(), observedAt: trustTime,
}).strict();
export const executionAdmissionFloorV2 = executionAdmissionFloor.extend({ sequence: trustVersion.max(MAX_V2_ADMISSIONS) });
const receiptBodyV2 = receiptBody.extend({
  format: z.literal(2), sequence: trustVersion.max(MAX_V2_ADMISSIONS),
  migrationDigest: digestHex, sealedSegmentDigest: digestHex.nullable(),
}).strict();
const signature = z.object({ alg: z.literal('ed25519+ml-dsa-65'), ed25519: z.string().max(88), mldsa: z.string().max(4412) }).strict();
const receipt = z.object({ payload: receiptBody, signature }).strict();
const receiptV2 = z.object({ payload: receiptBodyV2, signature }).strict();
const anyReceipt = z.union([receipt, receiptV2]);
const responseBody = z.object({
  format: z.literal(1), nonce: executionAdmissionNonce, request: digestHex,
  kind: z.enum(['claim', 'lookup']), disposition: z.enum(['new', 'historical', 'unknown']),
  receiptDigest: digestHex.nullable(), observedAt: trustTime,
}).strict();
const responseBodyV2 = responseBody.extend({ format: z.literal(2), migrationDigest: digestHex }).strict();
const responseV2 = z.object({ receipt: anyReceipt.nullable(), activation: z.object({ payload: responseBodyV2, signature }).strict() }).strict();
const response = z.object({ receipt: receipt.nullable(), activation: z.object({ payload: responseBody, signature }).strict() }).strict();
export type ExecutionAdmissionScope = z.infer<typeof executionAdmissionScope>;
export type ExecutionAdmissionClaim = z.infer<typeof executionAdmissionClaim>;
export type ExecutionAdmissionLookup = z.infer<typeof executionAdmissionLookup>;
export type ExecutionAdmissionFloor = z.infer<typeof executionAdmissionFloor>;
export type ExecutionAdmissionReceipt = z.infer<typeof anyReceipt>;
export type ExecutionAdmissionReceiptV2Body = z.infer<typeof receiptBodyV2>;
export type ExecutionAdmissionResult = { receipt: ExecutionAdmissionReceipt; disposition: 'new' | 'historical' };
export type ExecutionAdmissionDecision = { receipt: ExecutionAdmissionReceipt | null; disposition: 'new' | 'historical' | 'unknown' };
export type ExecutionAdmissionRoots = { witnessId: string; stream: string; publicKey: HybridPublicKey };
export type ExecutionAdmissionStore = { db: string; roots: ExecutionAdmissionRoots; scopes: readonly ExecutionAdmissionScope[]; retainedFloor?: Readonly<ExecutionAdmissionFloor> };
export class ExecutionAdmissionConflict extends Error {}
const signedReceipt = (input: ExecutionAdmissionReceipt['payload']) => 'sigilrail-execution-admission-receipt:v' + input.format + '\n' + canonical(input);
const signedResponse = (input: z.infer<typeof responseBody> | z.infer<typeof responseBodyV2>) => 'sigilrail-execution-admission-response:v' + input.format + '\n' + canonical(input);
export const executionAdmissionReceiptDigest = (r: ExecutionAdmissionReceipt): string => hash(anyReceipt.parse(r));
const queryHash = (input: ExecutionAdmissionClaim | ExecutionAdmissionLookup, floor?: ExecutionAdmissionFloor) =>
  hash({ input, floor: floor ?? null });

function verifyReceiptForRoot(input: unknown, root: Pick<ExecutionAdmissionRoots, 'stream' | 'witnessId'>, format: 1 | 2,
  verify: (message: string, signature: ExecutionAdmissionReceipt['signature']) => boolean): ExecutionAdmissionReceipt {
  const r = (format === 1 ? receipt : anyReceipt).parse(input);
  if (r.payload.witnessId !== root.witnessId || r.payload.stream !== root.stream ||
      !verify(signedReceipt(r.payload), r.signature)) throw new Error('Invalid admission receipt');
  return r;
}

export function verifyExecutionAdmissionReceipt(input: unknown, roots: ExecutionAdmissionRoots, format: 1 | 2 = 1): ExecutionAdmissionReceipt {
  return verifyReceiptForRoot(input, roots, format, (message, signature) =>
    roots.publicKey.mldsa.alg === 'ml-dsa-65' && hybridVerify(roots.publicKey, message, signature, 'native').ok);
}

/** Bound to the exact admission service root, never to request-provided or dynamic trust data. */
export function prepareExecutionAdmissionReceiptVerifier(roots: ExecutionAdmissionRoots) {
  const { witnessId, stream, publicKey } = roots;
  if (publicKey.mldsa.alg !== 'ml-dsa-65') throw new Error('Invalid admission root algorithm');
  const verify = prepareNativeHybridVerifier(publicKey), pin = { witnessId, stream };
  return (input: unknown, format: 1 | 2): ExecutionAdmissionReceipt => verifyReceiptForRoot(input, pin, format, verify);
}

export function issueExecutionAdmissionReceiptV2(input: ExecutionAdmissionReceiptV2Body, roots: ExecutionAdmissionRoots, key: HybridPrivateKey) {
  const payload = receiptBodyV2.parse(input);
  return verifyExecutionAdmissionReceipt({ payload, signature: hybridSign(key, signedReceipt(payload), 'native') }, roots, 2);
}

export const executionAdmissionOwner = (x: ExecutionAdmissionLookup) => ({
  stream: x.stream, domain: x.domain, tenant: x.tenant, subject: x.subject, workload: x.workload,
  operation: x.operation, operationKey: x.operationKey,
});
const claimScope = (x: ExecutionAdmissionClaim): ExecutionAdmissionScope => ({
  stream: x.stream, domain: x.domain, tenant: x.tenant, subject: x.subject, workload: x.workload, operation: x.operation, protocol: x.protocol,
});
const scopedOwner = ({ protocol: _protocol, ...rest }: ExecutionAdmissionScope) => rest;
const lookupScope = ({ operationKey: _key, ...rest }: ExecutionAdmissionLookup) => rest;

export function verifyExecutionAdmissionResponse(input: unknown, roots: ExecutionAdmissionRoots, nonce: string,
  kind: 'claim' | 'lookup', q: ExecutionAdmissionClaim | ExecutionAdmissionLookup, floor?: ExecutionAdmissionFloor, format: 1 | 2 = 1, migrationDigest?: string): ExecutionAdmissionDecision {
  executionAdmissionNonce.parse(nonce);
  const dec = (format === 1 ? response : responseV2).parse(input);
  const a = dec.activation.payload;
  const r = dec.receipt ? verifyExecutionAdmissionReceipt(dec.receipt, roots, format) : null;
  if ((a.format === 2 && (a.migrationDigest !== migrationDigest || (r?.payload.format === 2 && r.payload.migrationDigest !== migrationDigest))) ||
    a.nonce !== nonce || a.kind !== kind || q.stream !== roots.stream || a.request !== queryHash(q, floor) ||
    a.receiptDigest !== (r ? executionAdmissionReceiptDigest(r) : null) || Math.abs(Date.now() - a.observedAt) > MAX_FRESH_SKEW ||
    !hybridVerify(roots.publicKey, signedResponse(a), dec.activation.signature, 'native').ok ||
    (r && (a.observedAt < r.payload.observedAt || canonical(executionAdmissionOwner(r.payload)) !== canonical(executionAdmissionOwner(q)))) ||
    (a.disposition === 'unknown' && (kind !== 'lookup' || r !== null)) ||
    (a.disposition !== 'unknown' && !r) || (kind === 'lookup' && a.disposition === 'new')) throw new Error('Invalid admission response');
  if (kind === 'claim') {
    const claim = executionAdmissionClaim.parse(q);
    if (!r || r.payload.protocol !== claim.protocol || r.payload.requestDigest !== claim.requestDigest ||
      (a.disposition === 'new' && (r.payload.format !== format || r.payload.executionId !== claim.executionId || r.payload.sequence <= (floor?.sequence ?? 0)))) {
      throw new Error('Admission response does not match the authorized claim');
    }
  }
  return { receipt: r, disposition: a.disposition };
}

export function attestExecutionAdmission(roots: ExecutionAdmissionRoots, key: HybridPrivateKey, decision: ExecutionAdmissionDecision,
  nonce: string, kind: 'claim' | 'lookup', q: ExecutionAdmissionClaim | ExecutionAdmissionLookup, floor?: ExecutionAdmissionFloor, format: 1 | 2 = 1, migrationDigest?: string) {
  const payload = (format === 1 ? responseBody : responseBodyV2).parse({ format, ...(format === 2 ? { migrationDigest } : {}), nonce, kind, disposition: decision.disposition, request: queryHash(q, floor),
    receiptDigest: decision.receipt ? executionAdmissionReceiptDigest(decision.receipt) : null, observedAt: Date.now() });
  const result = (format === 1 ? response : responseV2).parse({ receipt: decision.receipt, activation: { payload, signature: hybridSign(key, signedResponse(payload), 'native') } });
  verifyExecutionAdmissionResponse(result, roots, nonce, kind, q, floor, format, migrationDigest);
  return result;
}

export function admissionScopeAllowed(cfg: Pick<ExecutionAdmissionStore, 'roots' | 'scopes'>, input: ExecutionAdmissionClaim | ExecutionAdmissionLookup): boolean {
  return cfg.roots.stream === input.stream && cfg.scopes.some(rule => 'protocol' in input
    ? canonical(rule) === canonical(claimScope(input)) : canonical(scopedOwner(rule)) === canonical(lookupScope(input)));
}
export function admissionV1Root(cfg: ExecutionAdmissionStore) {
  const scopes = cfg.scopes.map(rule => {
    const s = executionAdmissionScope.parse(rule);
    if (s.stream !== cfg.roots.stream) throw new Error('Admission scope crosses stream');
    return canonical(s);
  }).sort();
  if (!scopes.length || scopes.length > 64 || new Set(scopes).size !== scopes.length || cfg.roots.publicKey.mldsa.alg !== 'ml-dsa-65') {
    throw new Error('Invalid independently configured admission roots');
  }
  return hash({ purpose: 'sigilrail-execution-admission-store:v1', roots: cfg.roots, scopes });
}

function open(path: string, create: boolean, readOnly = false) {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite unavailable');
  const canonicalPath = databasePath(path, create);
  if (lstatSync(canonicalPath).size > MAX_DB_BYTES) throw new Error('Admission database too large');
  const db = new sqlite.DatabaseSync(canonicalPath, { readOnly });
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 1000');
    const pageSize = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
    if (!Number.isSafeInteger(pageSize) || pageSize < 512 || pageSize > 65_536) throw new Error('Invalid admission database page size');
    if (!readOnly) db.exec('PRAGMA max_page_count = ' + Math.floor(MAX_DB_BYTES / pageSize));
    if (!create) {
      const defs = db.prepare('SELECT type, name, tbl_name, CASE WHEN length(sql) < 1024 THEN sql END AS sql FROM sqlite_schema ORDER BY name LIMIT 3').all();
      if (defs.length !== 2 || defs[0]?.type !== 'table' || defs[0]?.name !== 'admissions' || defs[0]?.sql !== DDL ||
        defs[1]?.type !== 'index' || defs[1]?.name !== 'sqlite_autoindex_admissions_1' || defs[1]?.tbl_name !== 'admissions' || defs[1]?.sql !== null) {
        throw new Error('Unexpected admission database schema');
      }
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

const rowFields = 'seq, operation_key, CASE WHEN length(CAST(evidence AS BLOB)) <= 8192 THEN evidence END AS evidence';
function countHead(db: SqliteDatabase, cfg: ExecutionAdmissionStore): number {
  const root = db.prepare('SELECT operation_key, evidence FROM admissions WHERE seq = 0 AND length(CAST(evidence AS BLOB)) = 64').all()[0];
  const count = db.prepare('SELECT MAX(seq) AS latest, COUNT(*) AS n FROM admissions').all()[0];
  const latest = count?.latest;
  if (root?.operation_key !== '' || root?.evidence !== admissionV1Root(cfg) || typeof latest !== 'number' || latest < 0 ||
    latest > MAX_ADMISSIONS || count?.n !== latest + 1) throw new Error('Admission history or roots unavailable');
  return latest;
}
function decodeRow(row: Record<string, unknown> | undefined, cfg: ExecutionAdmissionStore): ExecutionAdmissionReceipt {
  if (typeof row?.evidence !== 'string') throw new Error('Missing admission evidence');
  const r = verifyExecutionAdmissionReceipt(JSON.parse(row.evidence), cfg.roots);
  if (row.seq !== r.payload.sequence || row.operation_key !== r.payload.operationKey || !admissionScopeAllowed(cfg, r.payload)) {
    throw new Error('Admission row binding mismatch');
  }
  return r;
}

export class ExecutionAdmissionFloorError extends Error {
  constructor(readonly reason: 'below-floor' | 'different-history') {
    super(reason === 'below-floor' ? 'Admission history is below retained floor' : 'Admission retained floor does not match verified history');
  }
}

function requireRetainedFloor(cfg: ExecutionAdmissionStore, latest: number, read: (seq: number) => ExecutionAdmissionReceipt) {
  if (!cfg.retainedFloor) return;
  const floor = executionAdmissionFloor.parse(cfg.retainedFloor);
  if (latest < floor.sequence) throw new ExecutionAdmissionFloorError('below-floor');
  if (executionAdmissionReceiptDigest(read(floor.sequence)) !== floor.digest) throw new ExecutionAdmissionFloorError('different-history');
}

export function initializeExecutionAdmission(cfg: ExecutionAdmissionStore) {
  if (cfg.retainedFloor) throw new Error('Cannot initialize a store with retained admission history');
  const binding = admissionV1Root(cfg);
  const db = open(cfg.db, true);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(DDL);
    db.prepare('INSERT INTO admissions VALUES (0, ?, ?)').run('', binding);
    db.exec('COMMIT');
  } finally { db.close(); }
}

export function readExecutionAdmissionV1History(cfg: ExecutionAdmissionStore, expectedFloor?: ExecutionAdmissionFloor, freeze = false) {
  if (expectedFloor && cfg.retainedFloor) throw new Error('Conflicting independent floor inputs');
  if (expectedFloor) cfg = { ...cfg, retainedFloor: expectedFloor };

  const db = open(cfg.db, false, !freeze);
  try {
    db.exec(freeze ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const latest = countHead(db, cfg);
    let predecessor: ExecutionAdmissionReceipt | undefined;
    let retainedReceipt: ExecutionAdmissionReceipt | undefined;
    const rows = db.prepare(`SELECT ${rowFields} FROM admissions WHERE seq > 0 ORDER BY seq LIMIT ?`).all(MAX_ADMISSIONS + 1);
    if (rows.length !== latest) throw new Error('Admission history is incomplete');
    const receipts: ExecutionAdmissionReceipt[] = [];
    for (const row of rows) {
      const r = decodeRow(row, cfg);
      if (r.payload.sequence !== (predecessor?.payload.sequence ?? 0) + 1 ||
        r.payload.previousReceiptDigest !== (predecessor ? executionAdmissionReceiptDigest(predecessor) : null) ||
        r.payload.observedAt < (predecessor?.payload.observedAt ?? 0)) throw new Error('Broken admission receipt history');
      receipts.push(r);
      predecessor = r;
      if (r.payload.sequence === cfg.retainedFloor?.sequence) retainedReceipt = r;
    }
    requireRetainedFloor(cfg, latest, () => {
      if (!retainedReceipt) throw new ExecutionAdmissionFloorError('different-history');
      return retainedReceipt;
    });
    const version = db.prepare('PRAGMA user_version').all()[0]?.user_version;
    if (version !== 0 && version !== FROZEN_V1) throw new Error('Unknown V1 storage state');
    if (freeze) {
      if (!cfg.retainedFloor || cfg.retainedFloor.sequence !== latest) throw new Error('Freeze requires an independently retained terminal V1 receipt');
      db.exec('PRAGMA user_version = ' + FROZEN_V1);
    }
    db.exec('COMMIT');
    return { stream: cfg.roots.stream, sequence: latest, receiptDigest: predecessor ? executionAdmissionReceiptDigest(predecessor) : null, receipts,
      frozen: freeze || version === FROZEN_V1 };
  } finally { db.close(); }
}

export function inspectExecutionAdmission(cfg: ExecutionAdmissionStore, expectedFloor?: ExecutionAdmissionFloor) {
  const { receipts: _receipts, frozen: _frozen, ...head } = readExecutionAdmissionV1History(cfg, expectedFloor);
  return head;
}

/** Commit eligibility before returning new. Neither a read nor an exact retry can reactivate an operation. */
export function executionAdmissionTransaction(cfg: ExecutionAdmissionStore, input: ExecutionAdmissionClaim | ExecutionAdmissionLookup,
  floorInput?: ExecutionAdmissionFloor, signingKey?: HybridPrivateKey): ExecutionAdmissionDecision {
  const claim = signingKey ? executionAdmissionClaim.parse(input) : undefined;
  const q = claim ?? executionAdmissionLookup.parse(input);
  const floor = floorInput === undefined ? undefined : executionAdmissionFloor.parse(floorInput);
  if (!admissionScopeAllowed(cfg, q)) throw new ExecutionAdmissionConflict('Admission scope refused');
  const db = open(cfg.db, false);
  try {
    db.exec(signingKey ? 'BEGIN IMMEDIATE' : 'BEGIN');
    if (signingKey && db.prepare('PRAGMA user_version').all()[0]?.user_version !== 0) throw new Error('Admission V1 writes are frozen');
    const latest = countHead(db, cfg);
    const read = db.prepare(`SELECT ${rowFields} FROM admissions WHERE seq = ?`);
    requireRetainedFloor(cfg, latest, seq => decodeRow(read.all(seq)[0], cfg));
    if (floor && (floor.sequence > latest ||
      executionAdmissionReceiptDigest(decodeRow(read.all(floor.sequence)[0], cfg)) !== floor.digest)) {
      throw new ExecutionAdmissionConflict('Retained admission receipt not found');
    }

    const found = db.prepare(`SELECT ${rowFields} FROM admissions WHERE operation_key = ?`).all(q.operationKey)[0];
    if (found) {
      const previous = decodeRow(found, cfg);
      if (canonical(executionAdmissionOwner(previous.payload)) !== canonical(executionAdmissionOwner(q)) ||
        (claim && (previous.payload.requestDigest !== claim.requestDigest || previous.payload.protocol !== claim.protocol))) {
        throw new ExecutionAdmissionConflict('Admission commitment is already bound');
      }
      db.exec('COMMIT');
      return { receipt: previous, disposition: 'historical' }; // The original execution UUID is intentionally retained.
    }
    if (!signingKey || !claim) { db.exec('COMMIT'); return { receipt: null, disposition: 'unknown' }; }
    if (latest >= MAX_ADMISSIONS) throw new Error('Admission history capacity reached');
    const head = latest > 0 ? decodeRow(read.all(latest)[0], cfg) : undefined;
    const now = Date.now();
    if (head && now < head.payload.observedAt) throw new Error('Clock is behind retained admission');
    const payload = receiptBody.parse({ ...claim, format: 1, witnessId: cfg.roots.witnessId, sequence: latest + 1, observedAt: now,
      previousReceiptDigest: head ? executionAdmissionReceiptDigest(head) : null });
    const admitted = verifyExecutionAdmissionReceipt({ payload, signature: hybridSign(signingKey, signedReceipt(payload), 'native') }, cfg.roots);
    db.prepare('INSERT INTO admissions VALUES (?, ?, ?)').run(payload.sequence, payload.operationKey, JSON.stringify(admitted));
    db.exec('COMMIT');
    return { receipt: admitted, disposition: 'new' };
  } finally { db.close(); }
}
