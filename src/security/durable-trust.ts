/** Local, operator-driven public trust history. The caller must pin the current receipt independently. */
import { createHash, sign, type KeyObject } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadSqlite, type SqliteDatabase, type SqliteStatement } from '../monitor/audit.js';
import { ed25519Verify } from './pq.js';
import { canonical } from './pq-documents.js';
import { normalizeTrustSnapshot, TrustStore, type TrustSnapshot } from './trust-store.js';
import { verifyTrustReceipt, type TrustReceipt, type TrustWitnessPin } from './trust-witness.js';

const MAX_SNAPSHOT = 4 * 1024 * 1024;
const MAX_RECEIPT = 8192;
const MAX_HISTORY_BYTES = 32 * 1024 * 1024;
const MAX_REVISIONS = 128;
const SNAPSHOT_CONTEXT = 'sigilrail-trust-snapshot:v1\n';
const OPERATIONS_DDL = 'CREATE TABLE authority_v2 (revision INTEGER PRIMARY KEY, operation TEXT NOT NULL, request TEXT NOT NULL, receipt_digest TEXT NOT NULL, signature TEXT NOT NULL, publication TEXT) STRICT';
const hashObject = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

const HISTORY_DDL = 'CREATE TABLE trust_revisions (revision INTEGER PRIMARY KEY, snapshot TEXT NOT NULL, receipt TEXT NOT NULL) STRICT';

function openDb(path: string): SqliteDatabase {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('Built-in SQLite is unavailable');
  // Node 20 types in this project predate node:sqlite. Extensions are disabled by the runtime default.
  return new sqlite.DatabaseSync(path);
}

export function requireRollbackJournal(db: SqliteDatabase): void {
  // Query only: do not change journal mode or checkpoint a restored WAL.
  if (db.prepare('PRAGMA journal_mode').all()[0]?.journal_mode !== 'delete') {
    throw new Error('Unexpected SQLite journal mode');
  }
}

function checkSchema(db: SqliteDatabase, rootHash?: string): void {
  // Untrusted restored DBs must not supply triggers, alternate schemas, views or virtual tables.
  const entries = db.prepare('SELECT type, name, CASE WHEN length(sql) <= 512 THEN sql END AS sql FROM sqlite_schema ORDER BY name LIMIT 3').all();
  const expected = rootHash ? [OPERATIONS_DDL, HISTORY_DDL] : [HISTORY_DDL];
  if (entries.length !== expected.length || entries.some((e, i) => e.type !== 'table' || e.sql !== expected[i])) {
    throw new Error('Trust database schema is unexpected');
  }
  if (rootHash && db.prepare('SELECT request FROM authority_v2 WHERE operation = ? LIMIT 2').all('')[0]?.request !== rootHash) {
    throw new Error('Independent witness binding changed');
  }
}

type History = {
  store: TrustStore;
  snapshot: TrustSnapshot;
  receipt: TrustReceipt;
  previousReceipt?: TrustReceipt;
  bytes: number;
};
type Outcome = { store: TrustStore; revision: number; snapshotDigest: string; witnessId: string };

const digest = (body: string) => createHash('sha256').update(SNAPSHOT_CONTEXT).update(body).digest('hex');
export function durableTrustDigest(input: unknown): string {
  const body = canonical(normalizeTrustSnapshot(input));
  if (Buffer.byteLength(body) > MAX_SNAPSHOT) throw new Error('Public trust snapshot exceeds its size limit');
  return digest(body);
}

export function bindTrustSnapshot(input: unknown, receipt: TrustReceipt) {
  const snapshot = normalizeTrustSnapshot(input);
  const body = canonical(snapshot);
  const bytes = Buffer.byteLength(body);
  const p = receipt.payload;
  if (bytes > MAX_SNAPSHOT || snapshot.revision !== p.revision || digest(body) !== p.snapshotDigest) {
    throw new Error('Signed receipt does not match the trust snapshot');
  }
  const time = Date.parse(p.observedAt);
  if (snapshot.keys.some((key) => key.domain !== p.domain || key.statusChangedAt > time)) {
    throw new Error('Snapshot crosses its trust domain or contains future status changes');
  }
  return { snapshot, body, bytes };
}

export function checkTrustSuccessor(previous: Pick<History, 'snapshot' | 'store' | 'receipt'>, next: TrustSnapshot, receipt: TrustReceipt) {
  const p = receipt.payload;
  const before = previous.receipt.payload;
  if (p.revision !== before.revision + 1 || p.previousSnapshotDigest !== before.snapshotDigest ||
      Date.parse(p.observedAt) < Date.parse(before.observedAt)) throw new Error('Witness history is not a continuous successor');
  // No transition may be backdated before the last observation. Existing public tombstones are retained by CAS.
  const floor = Date.parse(before.observedAt);
  const ids = (key: TrustSnapshot['keys'][number]) =>
    JSON.stringify([key.domain, key.subject, key.purpose, key.tenant, key.keyId, key.keyVersion]);
  const prior = new Map(previous.snapshot.keys.map((key) => [ids(key), key]));
  for (const after of next.keys) {
    const old = prior.get(ids(after));
    if ((!old || old.status !== after.status) && after.statusChangedAt < floor) throw new Error('Trust transition predates the prior witness');
  }
  previous.store.replace(next, previous.snapshot.revision);
}

export function databasePath(path: string, create: boolean): string {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') throw new Error('Durable trust requires a supported POSIX filesystem');
  if (!path.trim() || path.trim() === ':memory:') throw new Error('Durable trust requires a persistent file');
  const target = resolve(path);
  const directory = dirname(target);
  const st = lstatSync(directory);
  if (realpathSync(directory) !== directory || !st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) {
    throw new Error('Trust directory must be canonical, owned by this user and private (0700)');
  }
  // A real hot rollback journal is needed for crash recovery. Never clean up or follow
  // unexpected sidecar paths on the caller's behalf. This assumes trusted path owners,
  // as SQLite will reopen paths internally and does not take a prevalidated descriptor.
  const journal = lstatSync(target + '-journal', { throwIfNoEntry: false });
  if (journal && (create || !journal.isFile() || journal.nlink !== 1 ||
      journal.uid !== st.uid || (journal.mode & 0o077))) {
    throw new Error('Trust rollback journal must be a private regular file owned by this user');
  }
  for (const suffix of ['-wal', '-shm']) {
    if (lstatSync(target + suffix, { throwIfNoEntry: false })) throw new Error('Unexpected SQLite WAL sidecar');
  }
  if (create) closeSync(openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
  const file = lstatSync(target);
  if (!file.isFile() || file.nlink !== 1 || file.uid !== st.uid || (file.mode & 0o077)) {
    throw new Error('Trust database must be a private regular file owned by this user (0600)');
  }
  return target;
}

function readHistory(db: SqliteDatabase, authority: TrustWitnessPin, now: number, rootHash?: string): History | undefined {
  checkSchema(db, rootHash);
  let history: History | undefined;
  const statement = db.prepare(`
    SELECT revision,
      CASE WHEN length(CAST(snapshot AS BLOB)) <= ? THEN snapshot END AS snapshot,
      CASE WHEN length(CAST(receipt AS BLOB)) <= ? THEN receipt END AS receipt
    FROM trust_revisions ORDER BY revision LIMIT ?
  `) as SqliteStatement & { iterate(...params: number[]): Iterable<Record<string, unknown>> };
  const rows = statement.iterate(MAX_SNAPSHOT, MAX_RECEIPT, MAX_REVISIONS + 1);
  for (const row of rows) {
    if (typeof row.snapshot !== 'string' || typeof row.receipt !== 'string') throw new Error('Invalid bounded trust history row');
    const total = (history?.bytes ?? 0) + Buffer.byteLength(row.snapshot) + Buffer.byteLength(row.receipt);
    if (total > MAX_HISTORY_BYTES) throw new Error('Trust history capacity reached');
    const receipt = verifyTrustReceipt(JSON.parse(row.receipt), authority, now);
    if (receipt.payload.revision !== row.revision || receipt.payload.revision > MAX_REVISIONS) throw new Error('Invalid trust history revision');
    // The writer stores canonical UTF-8. Authenticate those bytes before interpreting
    // the snapshot, not an alternative JSON encoding after parsing/normalization.
    if (row.receipt !== canonical(receipt) || digest(row.snapshot) !== receipt.payload.snapshotDigest) {
      throw new Error('Trust history row is not in its authenticated canonical form');
    }
    const { snapshot, body } = bindTrustSnapshot(JSON.parse(row.snapshot), receipt);
    if (body !== row.snapshot) throw new Error('Trust history row is not normalized');
    if (!history) {
      if (receipt.payload.revision !== 1) throw new Error('Trust history is missing its witnessed genesis');
      history = { store: new TrustStore(snapshot, 1, { requireKnownActivation: true }), receipt, snapshot, bytes: total };
    } else {
      checkTrustSuccessor(history, snapshot, receipt);
      history = { store: history.store, previousReceipt: history.receipt, receipt, snapshot, bytes: total };
    }
  }
  return history;
}

const outcome = ({ store, receipt }: History): Outcome => ({
  store, revision: receipt.payload.revision, snapshotDigest: receipt.payload.snapshotDigest, witnessId: receipt.payload.witnessId,
});

/** Authenticated local history only. This does not establish current authority or freshness. */
export function readDurableTrustHead(path: string, authority: TrustWitnessPin, rootHash?: string) {
  const now = Date.now();
  const db = openDb(databasePath(path, false));
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000');
    requireRollbackJournal(db);
    db.exec('PRAGMA query_only=ON; BEGIN');
    const current = readHistory(db, authority, now, rootHash);
    if (!current) throw new Error('Missing witnessed genesis');
    db.exec('COMMIT');
    return current;
  } finally { db.close(); }
}

/** Read against the exact externally pinned current receipt, not any valid receipt found in the database. */
export function inspectDurableTrust(path: string, authority: TrustWitnessPin, inputReceipt: unknown): Outcome {
  const expected = verifyTrustReceipt(inputReceipt, authority);
  const current = readDurableTrustHead(path, authority);
  if (canonical(current.receipt) !== canonical(expected)) throw new Error('Database does not match the independently pinned current receipt');
  return outcome(current);
}

/** Install exactly one externally signed successor under SQLite's single-host write lock. */
export function applyDurableTrust(path: string, authority: TrustWitnessPin, inputSnapshot: unknown, inputReceipt: unknown, bootstrap = false, operation?: OperationCommit): Outcome {
  const now = Date.now();
  const receipt = verifyTrustReceipt(inputReceipt, authority, now);
  const { snapshot, body, bytes } = bindTrustSnapshot(inputSnapshot, receipt);
  const serializedReceipt = canonical(receipt);
  if (bootstrap && snapshot.revision !== 1) throw new Error('Bootstrap requires the independently pinned genesis receipt');
  if (snapshot.revision > MAX_REVISIONS || Buffer.byteLength(serializedReceipt) > MAX_RECEIPT) throw new Error('Trust history capacity reached');
  const db = openDb(databasePath(path, bootstrap));
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL');
    requireRollbackJournal(db);
    db.exec('BEGIN IMMEDIATE');
    if (bootstrap) db.exec(HISTORY_DDL);
    const previous = readHistory(db, authority, now, operation?.roots);
    if (!previous && !bootstrap) throw new Error('Missing witnessed genesis: refusing implicit bootstrap');
    if (previous && canonical(previous.receipt) === serializedReceipt) {
      db.exec('COMMIT');
      return outcome(previous);
    }
    if (previous) checkTrustSuccessor(previous, snapshot, receipt);
    const total = (previous?.bytes ?? 0) + bytes + Buffer.byteLength(serializedReceipt);
    if (total > MAX_HISTORY_BYTES) throw new Error('Trust history capacity reached');
    const store = previous?.store ?? new TrustStore(snapshot, 1, { requireKnownActivation: true });
    db.prepare('INSERT INTO trust_revisions (revision, snapshot, receipt) VALUES (?, ?, ?)').run(snapshot.revision, body, serializedReceipt);
    if (operation) {
      if (!previous || db.prepare('SELECT revision FROM authority_v2 WHERE operation = ? LIMIT 1').all(operation.id).length) {
        throw new Error('Conflicting operation');
      }
      const fields = { revision: snapshot.revision, operation: operation.id, request: operation.request, receipt_digest: hashObject(receipt) };
      const sig = sign(null, operationBytes(operation.roots, fields), operation.signer).toString('base64');
      db.prepare('INSERT INTO authority_v2 VALUES (?, ?, ?, ?, ?, NULL)').run(fields.revision, fields.operation, fields.request, fields.receipt_digest, sig);
    }
    db.exec('COMMIT');
    return outcome({ store, snapshot, receipt, bytes: total });
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* No transaction was started, or SQLite already rolled it back. */ }
    throw error;
  } finally { db.close(); }
}


interface OperationCommit { roots: string; id: string; request: string; signer: KeyObject }
const operationBytes = (roots: string, fields: Record<string, unknown>) =>
  Buffer.from('sigilrail-trust-operation:v2\n' + canonical({ roots, ...fields }));

function transaction<T>(path: string, write: boolean, fn: (db: SqliteDatabase) => T): T {
  const db = openDb(databasePath(path, false));
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    requireRollbackJournal(db);
    db.exec(write ? 'BEGIN IMMEDIATE' : 'PRAGMA query_only=ON; BEGIN');
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

/** Explicit one-way minimum-version change. All V1 history bytes remain available to the V2 reader. */
export function enableIndependentWitness(path: string, pin: TrustWitnessPin, roots: string, terminal: { revision: number; receiptDigest: string }) {
  transaction(path, true, db => {
    const history = readHistory(db, pin, Date.now());
    if (!history || history.snapshot.revision !== terminal.revision || hashObject(history.receipt) !== terminal.receiptDigest) {
      throw new Error('Migration requires the exact terminal receipt');
    }
    db.exec(OPERATIONS_DDL);
    db.prepare('INSERT INTO authority_v2 VALUES (?, ?, ?, ?, ?, NULL)').run(terminal.revision, '', roots, terminal.receiptDigest, '');
  });
}

export function recordedOperation(path: string, roots: string, id: string, publicKey: string) {
  return transaction(path, false, db => {
    checkSchema(db, roots);
    const rows = db.prepare('SELECT revision,operation,request,receipt_digest,signature,publication IS NOT NULL AS published FROM authority_v2 WHERE operation = ? LIMIT 2').all(id);
    if (!rows.length) return undefined;
    const { published, signature, ...fields } = rows[0];
    if (rows.length !== 1 || typeof signature !== 'string' || typeof fields.revision !== 'number' ||
        !ed25519Verify(publicKey, operationBytes(roots, fields), signature)) throw new Error('Invalid operation record');
    let evidence: unknown;
    if (published === 1) {
      const row = db.prepare(`SELECT
        CASE WHEN length(CAST(publication AS BLOB)) <= 16384 THEN publication END AS proof,
        CASE WHEN length(CAST(snapshot AS BLOB)) <= ? THEN snapshot END AS snapshot,
        CASE WHEN length(CAST(receipt AS BLOB)) <= ? THEN receipt END AS receipt
        FROM authority_v2 JOIN trust_revisions USING(revision) WHERE revision=?`).all(MAX_SNAPSHOT, MAX_RECEIPT, fields.revision)[0];
      if (!row || typeof row.proof !== 'string' || typeof row.snapshot !== 'string' || typeof row.receipt !== 'string') {
        throw new Error('Missing published operation evidence');
      }
      const saved = JSON.parse(row.proof);
      evidence = { candidate: { snapshot: JSON.parse(row.snapshot), authorityReceipt: JSON.parse(row.receipt), proof: saved.proof },
        receipt: saved.receipt };
    }
    return { revision: fields.revision, request: fields.request, receiptDigest: fields.receipt_digest, evidence };
  });
}
export function localPublication(path: string, roots: string, revision: number): unknown {
  return transaction(path, false, db => {
    checkSchema(db, roots);
    const row = db.prepare('SELECT CASE WHEN length(CAST(publication AS BLOB)) <= 16384 THEN publication END AS value FROM authority_v2 WHERE revision=?').all(revision)[0];
    if (!row) throw new Error('Missing publication record');
    return typeof row.value === 'string' ? JSON.parse(row.value) : null;
  });
}
export function recordPublication(path: string, roots: string, revision: number, authorityDigest: string, evidence: unknown) {
  const body = canonical(evidence);
  if (Buffer.byteLength(body) > 16384) throw new Error('Oversized witness proof');
  transaction(path, true, db => {
    checkSchema(db, roots);
    if (!db.prepare('UPDATE authority_v2 SET publication=? WHERE revision=? AND receipt_digest=? AND (publication IS NULL OR publication=?)')
      .run(body, revision, authorityDigest, body).changes) throw new Error('Conflicting publication');
  });
}
