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
const receiptFields = {
  witnessId: trustId, scope: executionWitnessScope, signerTrustDigest: digestHex,
  sequence: trustVersion, checkpointDigest: digestHex, chainHead: digestHex,
  previousReceiptDigest: digestHex.nullable(), observedAt: trustTime,
};
const receiptBody = z.discriminatedUnion('format', [
  z.object({ format: z.literal(1), ...receiptFields }).strict(),
  z.object({ format: z.literal(2), ...receiptFields, signerAuthorityDigest: digestHex,
    trustRevision: trustVersion, trustReceiptDigest: digestHex }).strict(),
]);
const receipt = z.object({ payload: receiptBody, signature: signed }).strict();
export const executionWitnessNonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const MAX_FRESH_SKEW_MS = 5_000;
const freshBody = z.object({ nonce: executionWitnessNonce, receiptDigest: digestHex, observedAt: trustTime }).strict();
const headResponse = z.object({
  receipt, freshness: z.object({ payload: freshBody, signature: signed }).strict(),
  ancestry: z.array(receipt).max(MAX_RECEIPTS - 1).optional(),
}).strict();
export const executionWitnessFloor = z.object({ sequence: trustVersion, digest: digestHex }).strict();
export type ExecutionWitnessFloor = z.infer<typeof executionWitnessFloor>;
export type ExecutionWitnessReceipt = z.infer<typeof receipt>;
export type ExecutionWitnessRoots = { witnessId: string; scope: z.infer<typeof executionWitnessScope>; publicKey: HybridPublicKey;
  signerTrustDigest: string; signerAuthorityDigest?: string };
type SignerTrust = {
  readonly trustRootDigest: string;
  verify(input: unknown, prior: { sequence: number; digest: string } | undefined, now?: number):
    { checkpoint: CheckpointV2; trustRevision: number; trustReceiptDigest: string };
};
export type ExecutionWitnessStore = { db: string; roots: ExecutionWitnessRoots; auditSnapshot: unknown; signerTrust?: SignerTrust };
const rb = (p: z.infer<typeof receiptBody>) => 'sigilrail-execution-witness-receipt:v' + p.format + '\n' + canonical(p);
const fb = (p: z.infer<typeof freshBody>) => 'sigilrail-execution-witness-head:v1\n' + canonical(p);

export function verifyExecutionWitnessReceipt(input: unknown, roots: ExecutionWitnessRoots): ExecutionWitnessReceipt {
  const r = receipt.parse(input);
  if (roots.publicKey.mldsa.alg !== 'ml-dsa-65' || r.signature.alg !== 'ed25519+ml-dsa-65' || r.payload.witnessId !== roots.witnessId || r.payload.signerTrustDigest !== roots.signerTrustDigest || canonical(r.payload.scope) !== canonical(roots.scope)
    || (r.payload.format === 2 && r.payload.signerAuthorityDigest !== roots.signerAuthorityDigest)
    || !hybridVerify(roots.publicKey, rb(r.payload), r.signature, 'native').ok) throw new Error('Invalid execution witness receipt');
  return r;
}

export function verifyWitnessedExecutionCheckpoint(input: unknown, checkpoint: CheckpointV2, roots: ExecutionWitnessRoots) {
  const receipt = verifyExecutionWitnessReceipt(input, roots);
  if (receipt.payload.checkpointDigest !== checkpointDigest(checkpoint) || receipt.payload.sequence !== checkpoint.payload.sequence ||
      receipt.payload.chainHead !== checkpoint.payload.head) throw new Error('Execution witness receipt does not attest this checkpoint');
  return receipt;
}

function checkReceiptSuccessor(before: ExecutionWitnessReceipt | undefined, after: ExecutionWitnessReceipt) {
  const prior = before?.payload, next = after.payload;
  if (next.previousReceiptDigest !== (before ? hash(before) : null) || next.sequence <= (prior?.sequence ?? 0) ||
    next.observedAt < (prior?.observedAt ?? 0) ||
    (prior?.format === 2 && (next.format !== 2 || next.signerAuthorityDigest !== prior.signerAuthorityDigest ||
      next.trustRevision < prior.trustRevision ||
      (next.trustRevision === prior.trustRevision && next.trustReceiptDigest !== prior.trustReceiptDigest)))) {
    throw new Error('Invalid execution witness receipt continuity');
  }
}

/** With a retained floor, verify every receipt link from that exact receipt through the authenticated head. */
export function verifyExecutionWitnessHead(input: unknown, roots: ExecutionWitnessRoots, nonce: string,
  previous?: ExecutionWitnessReceipt): ExecutionWitnessReceipt {
  executionWitnessNonce.parse(nonce);
  const response = headResponse.parse(input);
  const r = verifyExecutionWitnessReceipt(response.receipt, roots);
  const f = response.freshness;
  if (f.payload.nonce !== nonce || f.payload.receiptDigest !== hash(r) || f.payload.observedAt < r.payload.observedAt || Math.abs(Date.now() - f.payload.observedAt) > MAX_FRESH_SKEW_MS
    || !hybridVerify(roots.publicKey, fb(f.payload), f.signature, 'native').ok) throw new Error('Invalid execution witness freshness');
  const ancestry = response.ancestry ?? [];
  if (!previous) {
    if (ancestry.length) throw new Error('Unexpected ancestry without a retained receipt');
    return r;
  }
  let earlier = verifyExecutionWitnessReceipt(previous, roots);
  if (!ancestry.length && hash(r) === hash(earlier)) return r;
  for (const raw of ancestry) {
    const next = verifyExecutionWitnessReceipt(raw, roots);
    checkReceiptSuccessor(earlier, next);
    earlier = next;
  }
  checkReceiptSuccessor(earlier, r);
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

// Preserve the original storage binding across the explicitly provisioned V1 -> V2 transition.
const rootBinding = ({ signerAuthorityDigest: _newAuthority, ...roots }: ExecutionWitnessRoots) =>
  hash({ protocol: 'sigilrail-execution-witness:v1', roots });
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

function replay(db: SqliteDatabase, roots: ExecutionWitnessRoots) {
  const rows = db.prepare(`SELECT idx, CASE WHEN length(CAST(evidence AS BLOB)) <= 8192 THEN evidence END AS evidence
    FROM decisions ORDER BY idx LIMIT ?`).all(MAX_RECEIPTS + 2);
  if (rows[0]?.idx !== 0 || rows[0]?.evidence !== rootBinding(roots) || rows.length > MAX_RECEIPTS + 1) {
    throw new Error('Execution witness roots or history unavailable');
  }
  const receipts: ExecutionWitnessReceipt[] = [];
  let previous: ExecutionWitnessReceipt | undefined;
  const seen = new Set<string>();
  for (let idx = 1; idx < rows.length; idx++) {
    const row = rows[idx]!;
    if (row.idx !== idx || typeof row.evidence !== 'string') throw new Error('Invalid execution witness history row');
    const current = verifyExecutionWitnessReceipt(JSON.parse(row.evidence), roots);
    if (JSON.stringify(current) !== row.evidence) throw new Error('Noncanonical execution witness storage');
    if (seen.has(current.payload.checkpointDigest)) throw new Error('Duplicate execution witness checkpoint');
    checkReceiptSuccessor(previous, current);
    receipts.push(previous = current);
    seen.add(current.payload.checkpointDigest);
  }
  return receipts;
}

export function inspectExecutionWitness(cfg: ExecutionWitnessStore): void {
  pinnedTrust(cfg);
  const db = open(cfg.db, false);
  try { db.exec('BEGIN'); replay(db, cfg.roots); db.exec('COMMIT'); }
  finally { db.close(); }
}

export function witnessExecutionCheckpoint(cfg: ExecutionWitnessStore, input: unknown, key: HybridPrivateKey): ExecutionWitnessReceipt {
  const db = open(cfg.db, false);
  try {
    db.exec('BEGIN IMMEDIATE');
    const history = replay(db, cfg.roots);
    const prior = history.at(-1), previous = prior?.payload;
    const now = Date.now();
    let c: CheckpointV2;
    let versionFields: { format: 1 } | { format: 2; signerAuthorityDigest: string; trustRevision: number; trustReceiptDigest: string } = { format: 1 };
    try {
      const digest = checkpointDigest(input);
      const accepted = history.find(r => r.payload.checkpointDigest === digest);
      if (accepted) { db.exec('COMMIT'); return accepted; }
      const predecessor = previous ? { sequence: previous.sequence, digest: previous.checkpointDigest } : undefined;
      if (cfg.signerTrust) {
        const { trustRootDigest } = cfg.signerTrust;
        if (trustRootDigest !== cfg.roots.signerAuthorityDigest) throw new Error('Signer authority pin mismatch');
        const verified = cfg.signerTrust.verify(input, predecessor, now); // no fallback on provider failure
        c = verified.checkpoint;
        versionFields = { format: 2, signerAuthorityDigest: trustRootDigest,
          trustRevision: verified.trustRevision, trustReceiptDigest: verified.trustReceiptDigest };
      } else {
        if (cfg.roots.signerAuthorityDigest || previous?.format === 2) throw new Error('Signer authority is unavailable');
        c = verifyAuditCheckpointSuccessor(input, pinnedTrust(cfg), cfg.roots.scope, predecessor, now, 'native');
      }
      if (previous && now < previous.observedAt) throw new Error('Clock is behind retained observation');
    } catch { throw new ExecutionWitnessConflict('Checkpoint conflict, invalid evidence or unsupported signer'); }
    const payload = receiptBody.parse({ ...versionFields, witnessId: cfg.roots.witnessId, scope: cfg.roots.scope, signerTrustDigest: cfg.roots.signerTrustDigest,
      sequence: c.payload.sequence, checkpointDigest: checkpointDigest(c), chainHead: c.payload.head,
      previousReceiptDigest: prior ? hash(prior) : null, observedAt: now });
    const body = verifyExecutionWitnessReceipt({ payload, signature: hybridSign(key, rb(payload), 'native') }, cfg.roots);
    checkReceiptSuccessor(prior, body);
    db.prepare('INSERT INTO decisions VALUES (?, ?)').run(history.length + 1, JSON.stringify(body));
    db.exec('COMMIT');
    return body;
  } finally { db.close(); }
}

export function readExecutionWitnessHead(cfg: ExecutionWitnessStore, nonce: string, key: HybridPrivateKey,
  floorInput?: ExecutionWitnessFloor) {
  executionWitnessNonce.parse(nonce);
  const floor = floorInput === undefined ? undefined : executionWitnessFloor.parse(floorInput);
  const db = open(cfg.db, false);
  try {
    db.exec('BEGIN');
    const history = replay(db, cfg.roots);
    const head = history.at(-1);
    if (!head) throw new Error('No witnessed checkpoint');
    const floorIdx = floor ? history.findIndex(r => r.payload.sequence === floor.sequence && hash(r) === floor.digest) : -1;
    if (floor && floorIdx === -1) throw new ExecutionWitnessConflict('Retained receipt not found');
    const payload = freshBody.parse({ nonce, receiptDigest: hash(head), observedAt: Date.now() });
    if (payload.observedAt < head.payload.observedAt) throw new Error('Clock is behind retained observation');
    const signature = hybridSign(key, fb(payload), 'native');
    if (!hybridVerify(cfg.roots.publicKey, fb(payload), signature, 'native').ok) throw new Error('Invalid execution witness signing key');
    const ancestry = floorIdx >= 0 ? history.slice(floorIdx + 1, -1) : [];
    const result = { receipt: head, freshness: { payload, signature }, ...(ancestry.length ? { ancestry } : {}) };
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}
