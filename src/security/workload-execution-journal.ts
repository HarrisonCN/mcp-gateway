/** Local execution evidence for the witnessed workload route, not a witnessed audit ledger. */
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';

const MAX_INTENTS = 8192;
const TABLE = `CREATE TABLE workload_execution (
 id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND ${MAX_INTENTS}),
 instance TEXT NOT NULL, protocol TEXT NOT NULL CHECK(protocol IN ('connect', 'graphql')),
 generation INTEGER NOT NULL, workload TEXT NOT NULL CHECK(length(workload) BETWEEN 1 AND 128),
 tenant TEXT NOT NULL CHECK(length(tenant) BETWEEN 1 AND 128),
 operation TEXT NOT NULL CHECK(length(operation) BETWEEN 1 AND 256),
 started_at INTEGER NOT NULL, finished_at INTEGER, outcome TEXT CHECK(outcome IN ('returned-success', 'failed-or-unknown', 'not-dispatched')),
 CHECK((finished_at IS NULL) = (outcome IS NULL))
) STRICT`;

export type WorkloadExecutionIntent = {
  protocol: 'connect' | 'graphql'; generation: number; workload: string; tenant: string; operation: string;
};
type Outcome = 'returned-success' | 'failed-or-unknown' | 'not-dispatched';

export class WorkloadExecutionJournal {
  private readonly path: string;
  private readonly fileIdentity: { dev: bigint; ino: bigint };
  // Configuration generation numbers restart with the process; this ID limits their scope.
  private readonly instance = randomUUID();

  constructor(path: string) {
    const create = lstatSync(path, { throwIfNoEntry: false }) === undefined;
    this.path = databasePath(path, create);
    const inode = lstatSync(this.path, { bigint: true });
    this.fileIdentity = { dev: inode.dev, ino: inode.ino };
    const db = this.open();
    try {
      if (create) db.exec(TABLE);
      this.checkSchema(db);
    } finally { db.close(); }
  }

  private open(): SqliteDatabase {
    const sqlite = loadSqlite();
    if (!sqlite) throw new Error('Workload evidence requires built-in SQLite');
    const path = databasePath(this.path, false);
    const stat = lstatSync(path, { bigint: true });
    if (stat.dev !== this.fileIdentity.dev || stat.ino !== this.fileIdentity.ino) throw new Error('Workload evidence file changed');
    const db = new sqlite.DatabaseSync(path);
    try {
      requireRollbackJournal(db);
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA;');
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private checkSchema(db: SqliteDatabase) {
    const entries = db.prepare('SELECT type, CASE WHEN length(sql) <= 1024 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if (entries.length !== 1 || entries[0]!.type !== 'table' || entries[0]!.sql !== TABLE) {
      throw new Error('Unexpected workload evidence schema');
    }
  }

  begin(intent: WorkloadExecutionIntent): number {
    const db = this.open();
    try {
      this.checkSchema(db);
      // First statement commits in autocommit mode before the caller can dispatch. The PK bound rejects further writes
      // at capacity without deleting either completed or interrupted operations.
      const id = db.prepare(`INSERT INTO workload_execution (instance, protocol, generation, workload, tenant, operation, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`).all(this.instance, intent.protocol, intent.generation,
        intent.workload, intent.tenant, intent.operation, Date.now())[0]?.id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Cannot record workload intent');
      return id;
    } finally { db.close(); }
  }

  finish(id: number, outcome: Outcome): void {
    const db = this.open();
    try {
      this.checkSchema(db);
      const n = db.prepare('UPDATE workload_execution SET outcome = ?, finished_at = ? WHERE id = ? AND instance = ? AND outcome IS NULL')
        .run(outcome, Date.now(), id, this.instance).changes;
      if (Number(n) !== 1) throw new Error('Cannot record workload outcome');
    } finally { db.close(); }
  }
}
