import { dirname } from 'node:path';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { canonical } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { hash, verifyCandidate, verifyPublication, witnessDecision, type Publication, type WitnessRoots } from './witness-v2.js';

const DDL = 'CREATE TABLE decisions (revision INTEGER PRIMARY KEY, evidence TEXT NOT NULL) STRICT';
export const MAX_PUBLICATION = 5 * 1024 * 1024;
const HISTORY_BYTES = 32 * 1024 * 1024;
export class WitnessConflict extends Error {}

function open(path: string, create: boolean) {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite unavailable');
  const db = new sqlite.DatabaseSync(databasePath(path, create));
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    requireRollbackJournal(db);
    if (!create) {
      const entries = db.prepare('SELECT type, name, CASE WHEN length(sql) < 512 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
      if (entries.length !== 1 || entries[0].type !== 'table' || entries[0].name !== 'decisions' || entries[0].sql !== DDL) {
        throw new Error('Unexpected witness schema');
      }
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

function insert(db: SqliteDatabase, rev: number, evidence: string) {
  db.prepare('INSERT INTO decisions (revision,evidence) VALUES (?,?)').run(rev, evidence);
}
function row(db: SqliteDatabase, rev: number, limit: number): string {
  const result = db.prepare('SELECT CASE WHEN length(CAST(evidence AS BLOB)) <= ? THEN evidence END AS evidence FROM decisions WHERE revision = ?').all(limit, rev);
  if (typeof result[0]?.evidence !== 'string') throw new Error('Incomplete or oversized witness evidence');
  return result[0].evidence;
}
function bounds(db: SqliteDatabase, roots: WitnessRoots) {
  const first = roots.terminal.revision - 1;
  const stats = db.prepare('SELECT max(revision) AS head, count(*) AS n, sum(length(CAST(evidence AS BLOB))) AS bytes FROM (SELECT * FROM decisions ORDER BY revision LIMIT 130)').all()[0];
  const head = Number(stats.head), bytes = Number(stats.bytes);
  if (!Number.isSafeInteger(head) || head < first || head > 128 || stats.n !== head - first + 1 || bytes > HISTORY_BYTES ||
      row(db, first, 64) !== hash(roots)) throw new Error('Witness history or pinned roots unavailable');
  return { head, bytes };
}

export interface WitnessStorage { db: string; anchorDb: string; roots: WitnessRoots }

/** Both files are provisioned exclusively. An interrupted provision needs explicit operator reconciliation. */
export function initializeWitnessStorage(cfg: WitnessStorage) {
  if (dirname(cfg.db) === dirname(cfg.anchorDb)) throw new Error('Witness anchor requires a distinct restore directory');
  for (const path of [cfg.db, cfg.anchorDb]) {
    const db = open(path, true);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(DDL);
      insert(db, cfg.roots.terminal.revision - 1, hash(cfg.roots));
      db.exec('COMMIT');
    } finally { db.close(); }
  }
}

/** Lock order is always decision store then anchor. Only return a receipt after both durable commits. */
export function witnessTransaction(cfg: WitnessStorage, update?: { input: unknown; key: HybridPrivateKey }, revision?: number): Publication | undefined {
  const r = cfg.roots;
  if (dirname(cfg.db) === dirname(cfg.anchorDb)) throw new Error('Witness restore boundaries overlap');
  const db = open(cfg.db, false);
  let anchor: SqliteDatabase | undefined;
  try {
    db.exec('BEGIN IMMEDIATE');
    anchor = open(cfg.anchorDb, false);
    anchor.exec('BEGIN IMMEDIATE');
    const local = bounds(db, r), external = bounds(anchor, r);
    const first = r.terminal.revision - 1;
    const read = (rev: number) => {
      const p = verifyPublication(JSON.parse(row(db, rev, MAX_PUBLICATION)), r);
      if (p.receipt.payload.revision !== rev) throw new Error('Wrong witness log index');
      return p;
    };
    let head = local.head === first ? undefined : read(local.head);
    const floor = row(anchor, external.head, 64);
    if (external.head === local.head) {
      if (floor !== (head ? hash(head.receipt) : hash(r))) throw new Error('Independent witness floor mismatch');
    } else if (head && local.head === external.head + 1 &&
        (head.receipt.payload.previousReceiptDigest ?? hash(r)) === floor) {
      // Decision committed before the previous reply. Finish anchoring the original signature bytes.
      insert(anchor, local.head, hash(head.receipt));
    } else throw new Error('Witness recovery required');
    let result = head;
    if (update) {
      const candidate = verifyCandidate(update.input, r);
      const rev = candidate.snapshot.revision;
      if (rev <= local.head) {
        result = read(rev);
        if (hash(result.candidate.proof) !== hash(candidate.proof) || row(anchor, rev, 64) !== hash(result.receipt)) {
          throw new WitnessConflict('Conflicting witness decision');
        }
      } else {
        if (rev !== local.head + 1) throw new WitnessConflict('Noncontiguous witness decision');
        try { head = witnessDecision(candidate, head, r, update.key); }
        catch { throw new WitnessConflict('Invalid witness successor'); }
        const body = canonical(head), size = Buffer.byteLength(body);
        if (size > MAX_PUBLICATION || local.bytes + size > HISTORY_BYTES) throw new Error('Witness history capacity reached');
        insert(db, rev, body);
        insert(anchor, rev, hash(head.receipt));
        result = head;
      }
    } else if (revision !== undefined) {
      if (revision < r.terminal.revision || revision > local.head) throw new WitnessConflict('Unknown revision');
      result = read(revision);
      if (row(anchor, revision, 64) !== hash(result.receipt)) throw new Error('Witness history anchor mismatch');
    }
    db.exec('COMMIT');
    anchor.exec('COMMIT');
    return result;
  } finally { try { anchor?.close(); } finally { db.close(); } }
}
