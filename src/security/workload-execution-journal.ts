/** Local execution evidence for the witnessed workload route, not a witnessed audit ledger. */
import { checkpointDigest, type CheckpointV2 } from './audit-checkpoints.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, statfsSync } from 'node:fs';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import type { ExecutionWitnessReceipt } from './execution-witness.js';
import { hash } from './witness-v2.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { entryHash, executionUuid, MAX_EXECUTIONS, MAX_EVENTS, verifyExecutionEntries, parseExecutionPayload, type OperationCorrelation, type Entry, type LedgerPayload, type TerminalState } from './workload-execution-ledger.js';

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
const ADMISSIONS = `CREATE TABLE workload_admission (
 operation_key TEXT PRIMARY KEY CHECK(length(operation_key)=64),
 execution_id TEXT UNIQUE NOT NULL CHECK(length(execution_id)=36),
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64)
) STRICT`;
const table = (name: string, sql: string) => ({ type: 'table', name, tbl_name: name, sql });
const autoIndex = (tableName: string, suffix: number) => ({
  type: 'index', name: 'sqlite_autoindex_' + tableName + '_' + suffix, tbl_name: tableName, sql: null,
});
const legacy = [table('workload_execution', TABLE)];
const v1 = [...legacy, table('workload_stream', META), table('workload_entry', ENTRIES), table('workload_checkpoint', CHECKPOINTS),
  autoIndex('workload_entry', 1)];
const v2 = [...v1, table('workload_admission', ADMISSIONS), autoIndex('workload_admission', 1), autoIndex('workload_admission', 2)];
const ANCHOR = 'CREATE TABLE workload_audit_anchor (id INTEGER PRIMARY KEY CHECK(id=1), receipt TEXT NOT NULL CHECK(length(receipt) <= 8192)) STRICT';
const v3 = [...v2, table('workload_audit_anchor', ANCHOR)];
const ADMISSION_FLOOR = 'CREATE TABLE workload_admission_floor (id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL CHECK(sequence>0), digest TEXT NOT NULL CHECK(length(digest)=64)) STRICT';
const currentDefs = [...v3, table('workload_admission_floor', ADMISSION_FLOOR)];
export type WorkloadAdmissionFloor = Readonly<{ sequence: number; digest: string }>;
function validAdmissionFloor(floor: WorkloadAdmissionFloor) {
  return Number.isSafeInteger(floor.sequence) && floor.sequence > 0 && /^[a-f0-9]{64}$/.test(floor.digest);
}
export type WorkloadAuditReservation = {
  receiptSequence: number; receiptDigest: string; maxUnanchoredEvents: number; maxUnanchoredAgeMs: number; maxUnsignedEvents: number; maxUnsignedAgeMs: number;
};
export class WorkloadAuditAdmissionRefused extends Error {}

const ordered = (rows: typeof currentDefs) => [...rows].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
type Handle = { legacyId: number; executionId: string };
type EventBody<T = LedgerPayload> = T extends LedgerPayload ? Omit<T, 'stream' | 'previous' | 'sequence' | 'observedAt'> : never;

export type WorkloadExecutionIntent = {
  protocol: 'connect' | 'graphql'; generation: number; revision: number; workload: string; tenant: string; domain: string; subject: string; operation: string;
};
type Owner = Pick<WorkloadExecutionIntent, 'tenant' | 'workload' | 'subject' | 'domain' | 'operation'>;
export function workloadOperationKey(owner: Omit<Owner, 'operation'>, operationId: string) {
  return createHash('sha256').update('sigilrail-workload-operation-key:v1\n' +
    JSON.stringify([owner.domain, owner.tenant, owner.subject, owner.workload, operationId])).digest('hex');
}
export const WORKLOAD_EXPORT_LIMIT = MAX_BYTES;

export class WorkloadExecutionJournal {
  private readonly path: string;
  private readonly fileIdentity: { dev: bigint; ino: bigint };
  // Configuration generation numbers restart with the process; this ID limits their scope.
  private readonly instance = randomUUID();
  readonly stream: string;
  private readonly schemaVersion: 1 | 2 | 3 | 4;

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
      if (!existingOnly && !expectedStream && this.matches(db, legacy)) {
        // Preserve the v1 projection in place; only new executions gain append-only evidence.
        db.exec(META + ';' + ENTRIES + ';' + CHECKPOINTS);
        db.prepare('INSERT INTO workload_stream VALUES (1, ?)').run(randomUUID());
      }
      if (!existingOnly && this.matches(db, v1)) db.exec(ADMISSIONS);
      if (!existingOnly && this.matches(db, v2)) db.exec(ANCHOR);
      if (!existingOnly && this.matches(db, v3)) db.exec(ADMISSION_FLOOR);
      this.schemaVersion = existingOnly && this.matches(db, v1) ? 1 : existingOnly && this.matches(db, v2) ? 2 :
        existingOnly && this.matches(db, v3) ? 3 : 4;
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

  private matches(db: SqliteDatabase, expected: typeof currentDefs) {
    // One extra row is enough to detect surplus objects; include internal indexes in the allowlist.
    const rows = db.prepare("SELECT type, name, tbl_name, CASE WHEN length(sql) > 2048 THEN 'oversize' ELSE sql END AS sql FROM main.sqlite_schema ORDER BY name LIMIT ?")
      .all(currentDefs.length + 1);
    return rows.length === expected.length && ordered(expected).every((e, i) => {
      const row = rows[i]!;
      return row.type === e.type && row.name === e.name && row.tbl_name === e.tbl_name && row.sql === e.sql;
    });
  }

  private checkSchema(db: SqliteDatabase) {
    if (!this.matches(db, this.schemaVersion === 1 ? v1 : this.schemaVersion === 2 ? v2 : this.schemaVersion === 3 ? v3 : currentDefs)) throw new Error('Unexpected workload evidence schema');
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
    const p = { ...event, stream: this.stream, sequence: Number(prev?.sequence ?? 0) + 1,
      previous: (prev?.digest ?? null) as string | null, observedAt: Date.now() } as LedgerPayload;
    db.prepare('INSERT INTO workload_entry VALUES (?, ?, ?, ?, ?)').run(p.sequence, p.executionId, p.type, JSON.stringify(p), entryHash(p));
  }

  begin(intent: WorkloadExecutionIntent, reservation?: WorkloadAuditReservation): Handle {
    return this.inspect(db => {
      if (reservation) this.reserveAuditTail(db, reservation);
      return this.insertIntent(db, intent);
    }, true);
  }

  admit(intent: WorkloadExecutionIntent, binding: OperationCorrelation, reservation?: WorkloadAuditReservation) {
    return this.inspect(db => {
      const row = db.prepare('SELECT execution_id, request_digest FROM workload_admission WHERE operation_key = ?').all(binding.key)[0];
      if (row) {
        const id = executionUuid.parse(row.execution_id);
        const admitted = this.executionEvents(db, id)[0];
        if (admitted?.type !== 'intent' || admitted.format !== 2 || admitted.correlation.key !== binding.key ||
            admitted.correlation.request !== row.request_digest) throw new Error('Execution admission index mismatch');
        if (row.request_digest !== binding.request) return { state: 'conflict' as const };
        const status = this.lookupIn(db, id, intent);
        if (!status) throw new Error('Execution admission owner mismatch');
        return { state: 'existing' as const, status };
      }
      if (reservation) this.reserveAuditTail(db, reservation);
      return { state: 'new' as const, handle: this.insertIntent(db, intent, binding) };
    }, true);
  }

  private insertIntent(db: SqliteDatabase, intent: WorkloadExecutionIntent, correlation?: OperationCorrelation): Handle {
    const executionId = randomUUID();
    const id = db.prepare(`INSERT INTO workload_execution (instance, protocol, generation, workload, tenant, operation, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`).all(this.instance, intent.protocol, intent.generation,
      intent.workload, intent.tenant, intent.operation, Date.now())[0]?.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Cannot record workload intent');
    const event = { ...intent, executionId, type: 'intent' as const, boot: this.instance };
    if (correlation) {
      this.append(db, { ...event, format: 2, correlation });
      db.prepare('INSERT INTO workload_admission VALUES (?, ?, ?)').run(correlation.key, executionId, correlation.request);
    } else this.append(db, { ...event, format: 1 });
    return { executionId, legacyId: id };
  }

  dispatchBoundary(handle: Handle) {
    this.inspect(db => this.append(db, { format: 1, type: 'dispatch-boundary', executionId: handle.executionId }), true);
  }

  finish(handle: Handle, state: TerminalState, success = false, application: boolean | 'failure' | 'partial' | 'invalid' = false): void {
    if ((success || application) && (state !== 'upstream-response-observed' || (success && application))) {
      throw new Error('Invalid observed application outcome');
    }
    this.inspect(db => {
      const legacy = state === 'not-dispatched' ? state : success ? 'returned-success' : 'failed-or-unknown';
      const n = db.prepare('UPDATE workload_execution SET outcome = ?, finished_at = ? WHERE id = ? AND instance = ? AND outcome IS NULL')
        .run(legacy, Date.now(), handle.legacyId, this.instance).changes;
      if (Number(n) !== 1) throw new Error('Cannot record workload outcome');
      const event = { type: 'outcome' as const, executionId: handle.executionId, state, success };
      this.append(db, application === 'partial' || application === 'invalid' ? { ...event, format: 3, application } :
        application ? { ...event, format: 2, application: 'failure' } : { ...event, format: 1 });
    }, true);
  }

  private executionEvents(db: SqliteDatabase, id: string) {
    const rows = db.prepare('SELECT record, digest FROM workload_entry WHERE execution_id = ? ORDER BY sequence LIMIT 3').all(id);
    return rows.map(r => {
      const p = parseExecutionPayload(JSON.parse(String(r.record)));
      if (p.stream !== this.stream || p.executionId !== id || entryHash(p) !== r.digest) throw new Error('Execution evidence mismatch');
      return p;
    });
  }

  private lookupIn(db: SqliteDatabase, id: string, owner: Owner, operationKey?: string) {
    const events = this.executionEvents(db, id);
    const intent = events[0];
    if (intent?.type !== 'intent' || intent.tenant !== owner.tenant || intent.workload !== owner.workload ||
        intent.operation !== owner.operation || intent.subject !== owner.subject || intent.domain !== owner.domain ||
        (operationKey && (intent.format !== 2 || intent.correlation.key !== operationKey))) return undefined;
    const last = events.at(-1), finished = last?.type === 'outcome' ? last : undefined;
    const boundary = events.some(event => event.type === 'dispatch-boundary');
    const signed = db.prepare('SELECT MAX(sequence) AS sequence FROM workload_checkpoint').all()[0];
    const state = finished?.state ?? 'outcome-unknown';
    return { executionId: id, stream: this.stream, state, dispatch: state === 'not-dispatched' ? 'not-dispatched' : boundary ? 'boundary-recorded' : 'no-boundary-recorded',
      transport: state === 'upstream-response-observed' ? 'http-response-observed' : state === 'not-dispatched' ? 'not-attempted' : 'unknown',
      application: finished?.success ? 'success-observed' : finished?.format === 2 ? 'failure-observed' :
        finished?.format === 3 ? (finished.application === 'partial' ? 'partial-observed' : 'invalid-response-observed') :
        state === 'not-dispatched' ? 'not-attempted' : 'unknown',
      evidence: finished ? 'recorded' : 'incomplete', signature: last && Number(signed?.sequence ?? 0) >= last.sequence ?
        'checkpoint-recorded-not-verified' : 'not-checkpointed', witness: 'not-verified', retryable: false };
  }

  lookup(id: string, owner: Owner) {
    return this.inspect(db => this.lookupIn(db, id, owner));
  }

  lookupOperation(operationId: string, owner: Owner) {
    return this.inspect(db => {
      const key = workloadOperationKey(owner, operationId);
      const row = db.prepare('SELECT execution_id FROM workload_admission WHERE operation_key = ?').all(key)[0];
      return row ? this.lookupIn(db, executionUuid.parse(row.execution_id), owner, key) : undefined;
    });
  }

  private records(db: SqliteDatabase): Entry[] {
    return db.prepare('SELECT sequence, execution_id, type, record, digest FROM workload_entry ORDER BY sequence LIMIT ?').all(MAX_EVENTS + 1).map(r => {
      const p = parseExecutionPayload(JSON.parse(String(r.record)));
      if (p.sequence !== r.sequence || p.executionId !== r.execution_id || p.type !== r.type) throw new Error('Execution evidence index mismatch');
      return { payload: p, hash: String(r.digest) };
    });
  }

  private receipt(db: SqliteDatabase): ExecutionWitnessReceipt | undefined {
    if (this.schemaVersion < 3) return undefined;
    const row = db.prepare('SELECT receipt FROM workload_audit_anchor WHERE id=1').all()[0];
    return row ? JSON.parse(String(row.receipt)) as ExecutionWitnessReceipt : undefined;
  }

  private checkpointAfter(db: SqliteDatabase, sequence: number): CheckpointV2 | undefined {
    const row = db.prepare('SELECT checkpoint FROM workload_checkpoint WHERE sequence > ? ORDER BY sequence LIMIT 1').all(sequence)[0];
    return row ? JSON.parse(String(row.checkpoint)) as CheckpointV2 : undefined;
  }

  private evidenceHead(db: SqliteDatabase) {
    return Number(db.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM workload_entry').all()[0]?.sequence ?? 0);
  }

  private oldestAfter(db: SqliteDatabase, sequence: number) {
    const row = db.prepare('SELECT record FROM workload_entry WHERE sequence > ? ORDER BY sequence LIMIT 1').all(sequence)[0];
    return row ? parseExecutionPayload(JSON.parse(String(row.record))).observedAt : undefined;
  }

  /** Paired with BEGIN IMMEDIATE and the intent insert. Unfinished projections reserve up to two events
   * each, including after process restart. Never equate abandoned evidence with a safe replay. */
  private reserveAuditTail(db: SqliteDatabase, budget: WorkloadAuditReservation, newIntent = true) {
    const current = this.receipt(db);
    if (!current || current.payload.sequence !== budget.receiptSequence || hash(current) !== budget.receiptDigest) {
      throw new WorkloadAuditAdmissionRefused('Independent audit receipt is not installed');
    }
    const outstanding = Number(db.prepare('SELECT COUNT(*) AS n FROM workload_execution WHERE outcome IS NULL').all()[0]?.n ?? 0);
    const head = this.evidenceHead(db);
    const signed = Number(db.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM workload_checkpoint').all()[0]?.sequence ?? 0);
    const now = Date.now(), future = newIntent ? 2 * outstanding + 3 : 0;
    const tooOld = (after: number, age: number) => {
      const oldest = this.oldestAfter(db, after);
      return oldest !== undefined && (now - oldest >= age || oldest > now + 1000);
    };
    if (head < signed || signed < budget.receiptSequence ||
        head - budget.receiptSequence + future > budget.maxUnanchoredEvents || head - signed + future > budget.maxUnsignedEvents ||
        tooOld(budget.receiptSequence, budget.maxUnanchoredAgeMs) || tooOld(signed, budget.maxUnsignedAgeMs)) {
      throw new WorkloadAuditAdmissionRefused('Independent audit tail budget exhausted');
    }
  }

  recheckAuditTail(budget: WorkloadAuditReservation) {
    this.inspect(db => this.reserveAuditTail(db, budget, false));
  }

  private admissionFloorIn(db: SqliteDatabase): WorkloadAdmissionFloor | undefined {
    if (this.schemaVersion !== 4) return undefined;
    const row = db.prepare('SELECT sequence, digest FROM workload_admission_floor WHERE id=1').all()[0];
    if (!row) return undefined;
    const floor = { sequence: Number(row.sequence), digest: String(row.digest) };
    if (!validAdmissionFloor(floor)) throw new Error('Invalid independent admission floor');
    return floor;
  }

  admissionFloor() { return this.inspect(db => this.admissionFloorIn(db)); }

  /** Only a freshly authenticated independent decision may advance the retained floor. */
  installAdmissionFloor(next: WorkloadAdmissionFloor, previous: WorkloadAdmissionFloor | undefined) {
    this.inspect(db => {
      const current = this.admissionFloorIn(db);
      if (!validAdmissionFloor(next) || current?.sequence !== previous?.sequence || current?.digest !== previous?.digest ||
        (current && next.sequence <= current.sequence)) throw new Error('Independent admission floor changed or regressed');
      db.prepare('INSERT INTO workload_admission_floor VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET sequence=excluded.sequence, digest=excluded.digest')
        .run(next.sequence, next.digest);
    }, true);
  }

  /** Conservative headroom check, not a reservation against filesystem/disk failures or other writers. */
  checkAdmissionCapacity() {
    this.inspect(db => {
      const fs = statfsSync(this.path, { bigint: true });
      const pageSize = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
      const pages = Number(db.prepare('PRAGMA page_count').all()[0]?.page_count);
      if (!Number.isSafeInteger(pages * pageSize) || (pages + 256) * pageSize > MAX_BYTES ||
          fs.bavail * fs.bsize < BigInt(2 * MAX_BYTES)) throw new WorkloadAuditAdmissionRefused('Physical audit storage headroom exhausted');
    });
  }

  auditState() {
    return this.inspect(db => {
      const receipt = this.receipt(db);
      const anchored = receipt?.payload.sequence ?? 0;
      const checkpointedThrough = Number(db.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM workload_checkpoint').all()[0]?.sequence ?? 0);
      return { stream: this.stream, sequence: this.evidenceHead(db), checkpointedThrough, receipt,
        pendingCheckpoint: this.checkpointAfter(db, anchored), oldestUnsignedAt: this.oldestAfter(db, checkpointedThrough),
        oldestUnanchoredAt: this.oldestAfter(db, anchored) };
    });
  }

  /** Install a receipt already authenticated by the configured independent witness client. */
  installWitnessReceipt(receipt: ExecutionWitnessReceipt) {
    this.inspect(db => {
      const before = this.receipt(db);
      if (before && hash(before) === hash(receipt)) return;
      const p = receipt.payload;
      const next = this.checkpointAfter(db, before?.payload.sequence ?? 0);
      if (p.scope.stream !== this.stream || p.scope.instance !== this.stream || p.scope.tenant !== null ||
          p.previousReceiptDigest !== (before ? hash(before) : null) || !next ||
          next.payload.sequence !== p.sequence || next.payload.head !== p.chainHead || checkpointDigest(next) !== p.checkpointDigest ||
          (before && before.payload.observedAt > p.observedAt)) throw new Error('Independent audit receipt is not the next local checkpoint');
      db.prepare('INSERT INTO workload_audit_anchor VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET receipt=excluded.receipt')
        .run(JSON.stringify(receipt));
    }, true);
  }

  checkpoint(sign: (head: { stream: string; sequence: number; digest: string; previous: string | null }) => CheckpointV2 | undefined,
    maxUnsignedAgeMs?: number) {
    return this.inspect(db => {
      const row = db.prepare('SELECT sequence, digest FROM workload_entry ORDER BY sequence DESC LIMIT 1').all()[0];
      if (!row) return 'not-due' as const;
      const previous = db.prepare('SELECT sequence, checkpoint FROM workload_checkpoint ORDER BY sequence DESC LIMIT 1').all()[0];
      const sequence = Number(row.sequence);
      if (previous) {
        const signed = Number(previous.sequence);
        if (sequence <= signed) return 'not-due' as const;
        if (sequence - signed < 128) {
          const first = maxUnsignedAgeMs === undefined ? undefined : this.oldestAfter(db, signed);
          if (first === undefined || Date.now() - first < (maxUnsignedAgeMs ?? Infinity)) return 'not-due' as const;
        }
      }
      const count = Number(db.prepare('SELECT COUNT(*) AS n FROM workload_checkpoint').all()[0]?.n ?? 0);
      if (count >= 256) return 'capacity-exhausted' as const;
      const digest = String(row.digest);
      const checkpoint = sign({ stream: this.stream, sequence, digest,
        previous: previous ? checkpointDigest(JSON.parse(String(previous.checkpoint))) : null });
      if (!checkpoint) return 'signer-ineligible' as const;
      db.prepare('INSERT INTO workload_checkpoint VALUES (?, ?)').run(sequence, JSON.stringify(checkpoint));
      return 'recorded' as const;
    }, true);
  }

  private localSnapshot(db: SqliteDatabase) {
      const entries = this.records(db);
      const checkpoints = db.prepare('SELECT checkpoint FROM workload_checkpoint ORDER BY sequence LIMIT 257').all()
        .map(row => JSON.parse(String(row.checkpoint)) as CheckpointV2);
      const verification = verifyExecutionEntries(entries, this.stream, checkpoints);
    this.admissionFloorIn(db);
      const expected = new Map(entries.flatMap(({ payload: p }) => p.type === 'intent' && p.format === 2 ?
      [[p.correlation.key, { id: p.executionId, request: p.correlation.request }] as const] : []));
    const actual = this.schemaVersion === 1 ? [] : db.prepare('SELECT operation_key, execution_id, request_digest FROM workload_admission LIMIT ?').all(MAX_EXECUTIONS + 1);
    if (expected.size !== actual.length || actual.some(row => {
      const entry = expected.get(String(row.operation_key));
      return !entry || entry.id !== row.execution_id || entry.request !== row.request_digest;
    })) throw new Error('Execution admission index mismatch');
    return { stream: this.stream, entries, checkpoints, verification };
  }

  exportLocal() {
    const exported = this.inspect(db => this.localSnapshot(db));
    if (Buffer.byteLength(JSON.stringify(exported)) + 1 > WORKLOAD_EXPORT_LIMIT) {
      throw new Error('Workload evidence exceeds the verifier file budget');
    }
    return exported;
  }
}
