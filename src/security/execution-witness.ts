/** Independent approval of an Audit V2 checkpoint prefix; does not witness individual calls or completeness. */
import { lstatSync } from 'node:fs';
import { z } from 'zod';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { auditContext, checkpointDigest, verifyAuditCheckpointSuccessor, type CheckpointV2 } from './audit-checkpoints.js';
import { canonical } from './pq-documents.js';
import { hybridSign, hybridVerify, type HybridPrivateKey, type HybridPublicKey } from './pq.js';
import { normalizeTrustSnapshot, trustId, trustTime, trustVersion, TrustStore } from './trust-store.js';
import { digestHex, hash } from './witness-v2.js';

const MAX_RECEIPTS = 256;
const MAX_DB_BYTES = 4 * 1024 * 1024;
const DDL = 'CREATE TABLE decisions (idx INTEGER PRIMARY KEY CHECK(idx BETWEEN 0 AND 256), evidence TEXT NOT NULL CHECK(length(evidence) <= 8192)) STRICT';
const signed = z.object({ alg: z.string().max(40), ed25519: z.string().max(88), mldsa: z.string().max(6172) }).strict();
export const executionWitnessScope = auditContext.extend({ tenant: z.null() }).strict().refine(scope => scope.instance === scope.stream);
const receiptBody = z.object({
  format: z.literal(1), witnessId: trustId, scope: executionWitnessScope, signerTrustDigest: digestHex,
  sequence: trustVersion, checkpointDigest: digestHex, chainHead: digestHex,
  previousReceiptDigest: digestHex.nullable(), observedAt: trustTime,
}).strict();
const receipt = z.object({ payload: receiptBody, signature: signed }).strict();
export const executionWitnessNonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const MAX_FRESH_SKEW_MS = 5_000;
const freshBody = z.object({ nonce: executionWitnessNonce, receiptDigest: digestHex, observedAt: trustTime }).strict();
const headResponse = z.object({ receipt, freshness: z.object({ payload: freshBody, signature: signed }).strict() }).strict();
export type ExecutionWitnessReceipt = z.infer<typeof receipt>;
export type ExecutionWitnessRoots = { witnessId: string; scope: z.infer<typeof executionWitnessScope>; publicKey: HybridPublicKey; signerTrustDigest: string };
export type ExecutionWitnessStore = { db: string; roots: ExecutionWitnessRoots; auditSnapshot: unknown };
const rb = (p: z.infer<typeof receiptBody>) => 'sigilrail-execution-witness-receipt:v1\n' + canonical(p);
const fb = (p: z.infer<typeof freshBody>) => 'sigilrail-execution-witness-head:v1\n' + canonical(p);

export function verifyExecutionWitnessReceipt(input: unknown, roots: ExecutionWitnessRoots): ExecutionWitnessReceipt {
  const r = receipt.parse(input);
  if (roots.publicKey.mldsa.alg !== 'ml-dsa-65' || r.signature.alg !== 'ed25519+ml-dsa-65' || r.payload.witnessId !== roots.witnessId || r.payload.signerTrustDigest !== roots.signerTrustDigest || canonical(r.payload.scope) !== canonical(roots.scope)
    || !hybridVerify(roots.publicKey, rb(r.payload), r.signature, 'native').ok) throw new Error('Invalid execution witness receipt');
  return r;
}

export function verifyWitnessedExecutionCheckpoint(input: unknown, checkpoint: CheckpointV2, roots: ExecutionWitnessRoots) {
  const receipt = verifyExecutionWitnessReceipt(input, roots);
  if (receipt.payload.checkpointDigest !== checkpointDigest(checkpoint) || receipt.payload.sequence !== checkpoint.payload.sequence ||
      receipt.payload.chainHead !== checkpoint.payload.head) throw new Error('Execution witness receipt does not attest this checkpoint');
  return receipt;
}

/** A trusted prior receipt is optional on first contact; keeping it detects rollback to an older or changed equal sequence. */
export function verifyExecutionWitnessHead(input: unknown, roots: ExecutionWitnessRoots, nonce: string,
  previous?: ExecutionWitnessReceipt): ExecutionWitnessReceipt {
  executionWitnessNonce.parse(nonce);
  const response = headResponse.parse(input);
  const r = verifyExecutionWitnessReceipt(response.receipt, roots);
  const f = response.freshness;
  if (f.payload.nonce !== nonce || f.payload.receiptDigest !== hash(r) || f.payload.observedAt < r.payload.observedAt || Math.abs(Date.now() - f.payload.observedAt) > MAX_FRESH_SKEW_MS
    || !hybridVerify(roots.publicKey, fb(f.payload), f.signature, 'native').ok) throw new Error('Invalid execution witness freshness');
  if (previous) {
    const p = verifyExecutionWitnessReceipt(previous, roots);
    if (r.payload.sequence < p.payload.sequence || (r.payload.sequence === p.payload.sequence && hash(r) !== hash(p))) {
      throw new Error('Execution witness head is below the retained receipt');
    }
  }
  return r;
}

export class ExecutionWitnessConflict extends Error {}
function open(path: string, create: boolean) {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite unavailable');
  const canonicalPath = databasePath(path, create);
  if (lstatSync(canonicalPath).size > MAX_DB_BYTES) throw new Error('Execution witness storage budget exceeded');
  const db = new sqlite.DatabaseSync(canonicalPath);
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 1000');
    const pageSize = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
    if (!Number.isSafeInteger(pageSize) || pageSize < 512 || pageSize > 65_536) throw new Error('Invalid execution witness page size');
    db.exec('PRAGMA max_page_count = ' + Math.floor(MAX_DB_BYTES / pageSize));
    if (!create) {
      const schema = db.prepare('SELECT type, CASE WHEN length(sql) < 512 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
      if (schema.length !== 1 || schema[0]?.type !== 'table' || schema[0]?.sql !== DDL) throw new Error('Invalid execution witness schema');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

const rootBinding = (roots: ExecutionWitnessRoots) => hash({ protocol: 'sigilrail-execution-witness:v1', roots });
function pinnedTrust(cfg: ExecutionWitnessStore): TrustStore {
  const snapshot = normalizeTrustSnapshot(cfg.auditSnapshot);
  if (cfg.roots.publicKey.mldsa.alg !== 'ml-dsa-65' || !snapshot.keys.some(k => k.status === 'active') || hash(snapshot) !== cfg.roots.signerTrustDigest ||
    snapshot.keys.some(k => k.publicKey.mldsa.alg !== 'ml-dsa-65' || k.purpose !== 'audit-signer' || k.domain !== cfg.roots.scope.domain ||
      k.subject !== cfg.roots.scope.subject || k.tenant !== cfg.roots.scope.tenant ||
      k.publicKey.ed25519 === cfg.roots.publicKey.ed25519 || k.publicKey.mldsa.pub === cfg.roots.publicKey.mldsa.pub)) {
    throw new Error('Invalid independently pinned audit signer scope');
  }
  return new TrustStore(snapshot, snapshot.revision, { requireKnownActivation: true });
}
export function initializeExecutionWitness(cfg: ExecutionWitnessStore) {
  pinnedTrust(cfg);
  const db = open(cfg.db, true);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(DDL);
    db.prepare('INSERT INTO decisions VALUES (0, ?)').run(rootBinding(cfg.roots));
    db.exec('COMMIT');
  } finally { db.close(); }
}

function last(db: SqliteDatabase, roots: ExecutionWitnessRoots) {
  const start = db.prepare('SELECT evidence FROM decisions WHERE idx = 0 AND length(evidence) = 64').all()[0];
  const max = db.prepare('SELECT MAX(idx) AS idx, COUNT(*) AS n FROM decisions').all()[0];
  const idx = max?.idx;
  if (start?.evidence !== rootBinding(roots) || typeof idx !== 'number' || idx < 0 || idx > MAX_RECEIPTS || max?.n !== idx + 1) {
    throw new Error('Execution witness roots or history unavailable');
  }
  const row = idx > 0 ? db.prepare('SELECT evidence FROM decisions WHERE idx = ? AND length(evidence) <= 8192').all(idx)[0] : undefined;
  if (idx > 0 && typeof row?.evidence !== 'string') throw new Error('Execution witness head unavailable');
  return { idx, prior: typeof row?.evidence === 'string' ? verifyExecutionWitnessReceipt(JSON.parse(row.evidence), roots) : undefined };
}

export function inspectExecutionWitness(cfg: ExecutionWitnessStore): void {
  pinnedTrust(cfg);
  const db = open(cfg.db, false);
  try { db.exec('BEGIN'); last(db, cfg.roots); db.exec('COMMIT'); }
  finally { db.close(); }
}

export function witnessExecutionCheckpoint(cfg: ExecutionWitnessStore, input: unknown, key: HybridPrivateKey): ExecutionWitnessReceipt {
  const db = open(cfg.db, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    const { idx, prior } = last(db, cfg.roots);
    const now = Date.now();
    const previous = prior?.payload;
    let c: CheckpointV2;
    try {
      if (previous && previous.checkpointDigest === checkpointDigest(input)) { db.exec('COMMIT'); return prior; }
      c = verifyAuditCheckpointSuccessor(input, pinnedTrust(cfg), cfg.roots.scope,
        previous ? { sequence: previous.sequence, digest: previous.checkpointDigest } : undefined, now, 'native');
      if (previous && now < previous.observedAt) throw new Error('Clock is behind retained observation');
    } catch { throw new ExecutionWitnessConflict('Checkpoint conflict, invalid evidence or unsupported signer'); }
    const payload = receiptBody.parse({ format: 1, witnessId: cfg.roots.witnessId, scope: cfg.roots.scope, signerTrustDigest: cfg.roots.signerTrustDigest,
      sequence: c.payload.sequence, checkpointDigest: checkpointDigest(c), chainHead: c.payload.head,
      previousReceiptDigest: prior ? hash(prior) : null, observedAt: now });
    const body = verifyExecutionWitnessReceipt({ payload, signature: hybridSign(key, rb(payload), 'native') }, cfg.roots);
    db.prepare('INSERT INTO decisions VALUES (?, ?)').run(idx + 1, JSON.stringify(body));
    db.exec('COMMIT');
    return body;
  } finally { db.close(); }
}

export function readExecutionWitnessHead(cfg: ExecutionWitnessStore, nonce: string, key: HybridPrivateKey) {
  executionWitnessNonce.parse(nonce);
  const db = open(cfg.db, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    const { prior } = last(db, cfg.roots);
    if (!prior) throw new Error('No witnessed checkpoint');
    const payload = freshBody.parse({ nonce, receiptDigest: hash(prior), observedAt: Date.now() });
    const result = { receipt: prior, freshness: { payload, signature: hybridSign(key, fb(payload), 'native') } };
    verifyExecutionWitnessHead(result, cfg.roots, nonce);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}
