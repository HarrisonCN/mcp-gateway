/** Local execution evidence for the witnessed workload route, not a witnessed audit ledger. */
import { checkpointDigest, type CheckpointV2 } from './audit-checkpoints.js';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { entryHash, executionUuid, MAX_EXECUTIONS, MAX_EVENTS, verifyExecutionEntries, type Entry, type LedgerPayload, type TerminalState } from './workload-execution-ledger.js';

const MAX_BYTES = 32 * 1024 * 1024;
const TABLE = `CREATE TABLE workload_execution (
 id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND ${MAX_EXECUTIONS}),
 instance TEXT NOT NULL, protocol TEXT NOT NULL CHECK(protocol IN ('connect', 'graphql')),
 generation INTEGER NOT NULL, workload TEXT NOT NULL CHECK(length(workload) BETWEEN 1 AND 128),
 tenant TEXT NOT NULL CHECK(length(tenant) BETWEEN 1 AND 128),
 operation TEXT NOT NULL CHECK(length(operation) BETWEEN 1 AND 256),
 started_at INTEGER NOT NULL, finished_at INTEGER, outcome TEXT CHECK(outcome IN ('returned-success', 'failed-or-unknown', 'not-dispatched')),
 CHECK((finished_at IS NULL) = (outcome IS NULL))
) STRICT`;

const META = 'CREATE TABLE workload_stream (id INTEGER PRIMARY KEY CHECK(id=1), stream TEXT NOT NULL CHECK(length(stream)=36)) STRICT';
const ENTRIES = `CREATE TABLE workload_entry (
 sequence INTEGER PRIMARY KEY CHECK(sequence BETWEEN 1 AND ${MAX_EVENTS}),
 execution_id TEXT NOT NULL CHECK(length(execution_id)=36),
 type TEXT NOT NULL CHECK(type IN ('intent', 'dispatch-boundary', 'outcome')),
 record TEXT NOT NULL CHECK(length(record) <= 2048), digest TEXT NOT NULL CHECK(length(digest)=64),
 UNIQUE(execution_id,type)
) STRICT`;
const CHECKPOINTS = `CREATE TABLE workload_checkpoint (
 sequence INTEGER PRIMARY KEY CHECK(sequence BETWEEN 1 AND ${MAX_EVENTS}),
 checkpoint TEXT NOT NULL CHECK(length(checkpoint) <= 8192)
) STRICT`;
const defs = [TABLE, META, ENTRIES, CHECKPOINTS].sort();
type Handle = { legacyId: number; executionId: string };
type EventBody<T = LedgerPayload> = T extends LedgerPayload ? Omit<T, 'format' | 'stream' | 'previous' | 'sequence' | 'observedAt'> : never;

export type WorkloadExecutionIntent = {
  protocol: 'connect' | 'graphql'; generation: number; revision: number; workload: string; tenant: string; domain: string; subject: string; operation: string;
};

export class WorkloadExecutionJournal {
  private readonly path: string;
  private readonly fileIdentity: { dev: bigint; ino: bigint };
  // Configuration generation numbers restart with the process; this ID limits their scope.
  private readonly instance = randomUUID();
  readonly stream: string;

  constructor(path: string, existingOnly = false, expectedStream?: string) {
    const create = lstatSync(path, { throwIfNoEntry: false }) === undefined;
    if ((existingOnly || expectedStream) && create) throw new Error('Workload evidence does not exist');
    this.path = databasePath(path, create);
    const inode = lstatSync(this.path, { bigint: true });
    this.fileIdentity = { dev: inode.dev, ino: inode.ino };
    const db = this.open();
    try {
      db.exec(existingOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
      if (create) db.exec(TABLE);
      const current = this.schema(db);
      if (!existingOnly && !expectedStream && current.length === 1 && current[0] === TABLE) {
        // Preserve the v1 projection in place; only new executions gain append-only evidence.
        db.exec(META + ';' + ENTRIES + ';' + CHECKPOINTS);
        db.prepare('INSERT INTO workload_stream VALUES (1, ?)').run(randomUUID());
      }
      this.checkSchema(db);
      this.stream = executionUuid.parse(db.prepare('SELECT stream FROM workload_stream WHERE id = 1').all()[0]?.stream);
      if (expectedStream && this.stream !== expectedStream) throw new Error('Workload evidence does not match the pinned stream');
      this.localSnapshot(db);
      db.exec('COMMIT');
    } finally { db.close(); }
  }

  private open(): SqliteDatabase {
    const sqlite = loadSqlite();
    if (!sqlite) throw new Error('Workload evidence requires built-in SQLite');
    const path = databasePath(this.path, false);
    const stat = lstatSync(path, { bigint: true });
    if (stat.dev !== this.fileIdentity.dev || stat.ino !== this.fileIdentity.ino) throw new Error('Workload evidence file changed');
    if (stat.size > BigInt(MAX_BYTES)) throw new Error('Workload evidence file exceeds storage budget');
    const db = new sqlite.DatabaseSync(path);
    try {
      requireRollbackJournal(db);
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 100;');
      const pages = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
      if (!Number.isSafeInteger(pages) || pages < 512 || pages > 65_536) throw new Error('Unexpected workload evidence page size');
      db.exec('PRAGMA max_page_count = ' + Math.floor(MAX_BYTES / pages));

      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private schema(db: SqliteDatabase) {
    return db.prepare("SELECT CASE WHEN length(sql) <= 2048 THEN sql END AS sql FROM sqlite_schema WHERE NOT (type = 'index' AND sql IS NULL AND substr(name, 1, 17) = 'sqlite_autoindex_') LIMIT 4")
      .all().map(row => row.sql).sort();
  }

  private checkSchema(db: SqliteDatabase) {
    if (JSON.stringify(this.schema(db)) !== JSON.stringify(defs)) throw new Error('Unexpected workload evidence schema');
  }

  private inspect<T>(fn: (db: SqliteDatabase) => T, write = false): T {
    const db = this.open();
    try {
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      this.checkSchema(db);
      if (db.prepare('SELECT stream FROM workload_stream WHERE id = 1').all()[0]?.stream !== this.stream) {
        throw new Error('Workload evidence stream changed');
      }
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } finally { db.close(); }
  }

  private append(db: SqliteDatabase, event: EventBody) {
    const prev = db.prepare('SELECT sequence, digest FROM workload_entry ORDER BY sequence DESC LIMIT 1').all()[0];
    const p = { ...event, format: 1, stream: this.stream, sequence: Number(prev?.sequence ?? 0) + 1,
      previous: (prev?.digest ?? null) as string | null, observedAt: Date.now() } as LedgerPayload;
    db.prepare('INSERT INTO workload_entry VALUES (?, ?, ?, ?, ?)').run(p.sequence, p.executionId, p.type, JSON.stringify(p), entryHash(p));
  }

  begin(intent: WorkloadExecutionIntent): Handle {
    return this.inspect(db => {
      const executionId = randomUUID();
      const id = db.prepare(`INSERT INTO workload_execution (instance, protocol, generation, workload, tenant, operation, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`).all(this.instance, intent.protocol, intent.generation,
        intent.workload, intent.tenant, intent.operation, Date.now())[0]?.id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Cannot record workload intent');
      this.append(db, { ...intent, executionId, type: 'intent', boot: this.instance });
      return { executionId, legacyId: id };
    }, true);
  }

  dispatchBoundary(handle: Handle) {
    this.inspect(db => this.append(db, { type: 'dispatch-boundary', executionId: handle.executionId }), true);
  }

  finish(handle: Handle, state: TerminalState, success = false): void {
    this.inspect(db => {
      const legacy = state === 'not-dispatched' ? state : success ? 'returned-success' : 'failed-or-unknown';
      const n = db.prepare('UPDATE workload_execution SET outcome = ?, finished_at = ? WHERE id = ? AND instance = ? AND outcome IS NULL')
        .run(legacy, Date.now(), handle.legacyId, this.instance).changes;
      if (Number(n) !== 1) throw new Error('Cannot record workload outcome');
      this.append(db, { type: 'outcome', executionId: handle.executionId, state, success });
    }, true);
  }

  lookup(id: string, owner: Pick<WorkloadExecutionIntent, 'tenant' | 'workload' | 'subject' | 'domain' | 'operation'>) {
    return this.inspect(db => {
      const rows = db.prepare('SELECT record, digest FROM workload_entry WHERE execution_id = ? ORDER BY sequence LIMIT 3').all(id);
      const events = rows.map(r => {
        const p = JSON.parse(String(r.record)) as LedgerPayload;
        if (p.stream !== this.stream || p.executionId !== id || entryHash(p) !== r.digest) throw new Error('Execution evidence mismatch');
        return p;
      });
      const intent = events[0];
      if (intent?.type !== 'intent' || intent.tenant !== owner.tenant || intent.workload !== owner.workload || intent.operation !== owner.operation || intent.subject !== owner.subject || intent.domain !== owner.domain) return undefined;
      const last = events.at(-1);
      return { executionId: id, stream: this.stream, state: last?.type === 'outcome' ? last.state : 'outcome-unknown',
        evidence: last?.type === 'outcome' ? 'recorded' : 'incomplete', retryable: false };
    });
  }

  private records(db: SqliteDatabase): Entry[] {
    return db.prepare('SELECT sequence, execution_id, type, record, digest FROM workload_entry ORDER BY sequence LIMIT ?').all(MAX_EVENTS + 1).map(r => {
      const p = JSON.parse(String(r.record)) as LedgerPayload;
      if (p.sequence !== r.sequence || p.executionId !== r.execution_id || p.type !== r.type) throw new Error('Execution evidence index mismatch');
      return { payload: p, hash: String(r.digest) };
    });
  }

  checkpoint(sign: (head: { stream: string; sequence: number; digest: string; previous: string | null }) => CheckpointV2 | undefined) {
    this.inspect(db => {
      const row = db.prepare('SELECT sequence, digest FROM workload_entry ORDER BY sequence DESC LIMIT 1').all()[0];
      if (!row) return;
      const previous = db.prepare('SELECT sequence, checkpoint FROM workload_checkpoint ORDER BY sequence DESC LIMIT 1').all()[0];
      const sequence = Number(row.sequence);
      if (previous && sequence - Number(previous.sequence) < 128) return;
      const digest = String(row.digest);
      const checkpoint = sign({ stream: this.stream, sequence, digest,
        previous: previous ? checkpointDigest(JSON.parse(String(previous.checkpoint))) : null });
      if (!checkpoint) return;
      db.prepare('INSERT INTO workload_checkpoint VALUES (?, ?)').run(sequence, JSON.stringify(checkpoint));
    }, true);
  }

  private localSnapshot(db: SqliteDatabase) {
      const entries = this.records(db);
      const checkpoints = db.prepare('SELECT checkpoint FROM workload_checkpoint ORDER BY sequence LIMIT 257').all()
        .map(row => JSON.parse(String(row.checkpoint)) as CheckpointV2);
      const verification = verifyExecutionEntries(entries, this.stream, checkpoints);
      return { stream: this.stream, entries, checkpoints, verification };
  }

  exportLocal() { return this.inspect(db => this.localSnapshot(db)); }
}
