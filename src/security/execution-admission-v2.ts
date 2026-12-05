/** Bounded, transactional admission segments. No records are evicted and no lookup activates an operation. */
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import {
  admissionScopeAllowed, admissionV1Root, executionAdmissionClaim, ExecutionAdmissionConflict,
  executionAdmissionFloorV2, executionAdmissionLookup, executionAdmissionOwner, executionAdmissionReceiptDigest, issueExecutionAdmissionReceiptV2,
  MAX_ADMISSIONS, MAX_V2_ADMISSIONS, readExecutionAdmissionV1History, prepareExecutionAdmissionReceiptVerifier,
  type ExecutionAdmissionClaim, type ExecutionAdmissionDecision, type ExecutionAdmissionFloor,
  type ExecutionAdmissionLookup, type ExecutionAdmissionReceipt, type ExecutionAdmissionStore,
} from './execution-admission.js';
import { openDetachedAdmissionV2History, parseExecutionAdmissionV2CutoverPins, type DetachedAdmissionV2Pin } from './execution-admission-v2-archive.js';
import { readDetachedArchive } from './execution-admission-archive.js';
import { canonical } from './pq-documents.js';
import { hybridSign, hybridVerify, type HybridPrivateKey, type HybridSignature } from './pq.js';
import { digestHex, hash } from './witness-v2.js';

export const ADMISSION_SEGMENT_CAPACITY = 512;
export const MAX_ADMISSION_V2_SEGMENTS = 4;
const MAX_SEGMENTS = MAX_ADMISSION_V2_SEGMENTS;
const MAX_BYTES = 24 * 1024 * 1024;
const DDL = Object.freeze({
  admission_migration: 'CREATE TABLE admission_migration (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL CHECK(length(body)<=8192)) STRICT',
  admission_records: 'CREATE TABLE admission_records (seq INTEGER PRIMARY KEY CHECK(seq BETWEEN 1 AND 2560), body TEXT NOT NULL CHECK(length(body)<=8192)) STRICT',
  admission_seals: 'CREATE TABLE admission_seals (segment INTEGER PRIMARY KEY CHECK(segment BETWEEN 1 AND 4), body TEXT NOT NULL CHECK(length(body)<=8192)) STRICT',
});
const CUTOVER_DDL = 'CREATE TABLE admission_cutover (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL CHECK(length(body)<=8192)) STRICT';
const MIGRATION_DOMAIN = 'sigilrail-execution-admission-migration:v1\n';
const SEGMENT_DOMAIN = 'sigilrail-execution-admission-segment:v1\n';
type Migration = { format: 1; stream: string; v1Root: string; terminal: ExecutionAdmissionFloor; archiveDigest: string;
  historicalIndex: string; nextSequence: number; segmentCapacity: number };
type Seal = { format: 1; stream: string; migrationDigest: string; segment: number; first: number; last: number;
  previousManifest: string | null; contentDigest: string; historicalIndex: string; closingReceipt: string };
type Signed<T> = { payload: T; signature: HybridSignature };
type Entry = { receipt: ExecutionAdmissionReceipt; digest: string };
type State = { migration: Signed<Migration>; migrationDigest: string; entries: Entry[]; byOperation: Map<string, Entry>;
  manifestHead: string | null; sealed: number; manifestDigests: string[]; cutover?: Cutover };
type RotationLineage = { generation: number; predecessor: string; sourceArchiveDigests: string[] };
type Cutover = { format: 1; kind: 'frozen'; endpoint: ExecutionAdmissionFloor } |
  { format: 1; kind: 'successor'; endpoint: ExecutionAdmissionFloor; archiveDigests: string[] } |
  { format: 2; kind: 'frozen'; endpoint: ExecutionAdmissionFloor; rotation: string; published: boolean; lineage?: RotationLineage } |
  { format: 2; kind: 'successor'; endpoint: ExecutionAdmissionFloor; archiveDigests: string[]; rotation: string; destination: string; lineage?: RotationLineage };
export type ExecutionAdmissionV2Store = ExecutionAdmissionStore & { migrationFloor: ExecutionAdmissionFloor; expectedMigrationDigest?: string; archivePins?: readonly DetachedAdmissionV2Pin[] };
type V2Store = ExecutionAdmissionV2Store;
export type DetachedAdmissionV2Verification = Pick<V2Store, 'roots' | 'scopes' | 'migrationFloor'> & { expectedMigrationDigest: string };
export type DetachedAdmissionV2Segment = { format: 1; manifest: Signed<Seal>; receipts: ExecutionAdmissionReceipt[] };
export type DetachedAdmissionV2Head = { segment: number; manifestDigest: string; receiptDigest: string; observedAt: number };

function open(file: string, create: boolean, readOnly = false) {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite unavailable');
  const path = databasePath(file, create), initial = lstatSync(path);
  if (initial.size > MAX_BYTES) throw new Error('Admission V2 store too large');
  const db = new sqlite.DatabaseSync(path, { readOnly });
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 1000');
    if (!readOnly) db.exec('PRAGMA locking_mode = EXCLUSIVE');
    const pageSize = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
    if (!Number.isSafeInteger(pageSize) || pageSize < 512 || pageSize > 65_536) throw new Error('Invalid SQLite page size');
    if (!readOnly) db.exec('PRAGMA max_page_count = ' + Math.floor(MAX_BYTES / pageSize));
    return { db, checkIdentity() {
      const current = lstatSync(databasePath(path, false));
      if (current.dev !== initial.dev || current.ino !== initial.ino || current.size > MAX_BYTES) throw new Error('Admission V2 store changed');
    } };
  } catch (error) { db.close(); throw error; }
}

function signed<T>(payload: T, domain: string, key: HybridPrivateKey): Signed<T> {
  return { payload, signature: hybridSign(key, domain + canonical(payload), 'native') };
}
function equal(a: unknown, b: unknown) { return canonical(a) === canonical(b); }
function parseBody(row: Record<string, unknown> | undefined): unknown {
  if (typeof row?.body !== 'string') throw new Error('Missing bounded admission record');
  const parsed: unknown = JSON.parse(row.body);
  if (canonical(parsed) !== row.body) throw new Error('Admission record is not canonical');
  return parsed;
}
function verifySigned<T>(record: unknown, expected: T, domain: string, cfg: Pick<V2Store, 'roots'>): Signed<T> {
  const item = record as Signed<T> | null;
  if (!item || !equal(item.payload, expected) || !hybridVerify(cfg.roots.publicKey, domain + canonical(expected), item.signature, 'native').ok ||
    !equal(item, { payload: expected, signature: item.signature })) throw new Error('Invalid signed admission manifest');
  return item;
}

const boundedBody = 'CASE WHEN length(CAST(body AS BLOB)) <= 8192 THEN body END AS body';
const indexDigest = (entries: readonly Entry[]) =>
  hash(entries.map(e => [e.receipt.payload.operationKey, e.digest]).sort((a, b) => a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
function migrationBody(cfg: V2Store, entries: readonly Entry[], archiveDigest: string): Migration {
  return { format: 1, stream: cfg.roots.stream, v1Root: admissionV1Root(cfg), terminal: cfg.migrationFloor, archiveDigest,
    historicalIndex: indexDigest(entries), nextSequence: cfg.migrationFloor.sequence + 1, segmentCapacity: ADMISSION_SEGMENT_CAPACITY };
}
function sealPayload(stream: string, migrationDigest: string, previousManifest: string | null, segment: number, entries: readonly Entry[]): Seal {
  return { format: 1, stream, migrationDigest, segment,
    first: entries[0]!.receipt.payload.sequence, last: entries.at(-1)!.receipt.payload.sequence, previousManifest,
    contentDigest: hash(entries.map(e => e.receipt)), historicalIndex: indexDigest(entries), closingReceipt: entries.at(-1)!.digest };
}
function sealBody(state: State, segment: number, entries: readonly Entry[]): Seal {
  return sealPayload(state.migration.payload.stream, state.migrationDigest, state.manifestHead, segment, entries);
}
function requireFloor(state: State, input: ExecutionAdmissionFloor | undefined) {
  if (!input) return;
  const floor = executionAdmissionFloorV2.parse(input);
  if (state.entries[floor.sequence - 1]?.digest !== floor.digest) throw new Error('Admission V2 floor is not in verified history');
}
function entry(receipt: ExecutionAdmissionReceipt): Entry { return { receipt, digest: executionAdmissionReceiptDigest(receipt) }; }
function append(state: State, next: Entry) {
  const key = next.receipt.payload.operationKey;
  if (state.byOperation.has(key)) throw new Error('Duplicate operation in signed admission history');
  state.entries.push(next);
  state.byOperation.set(key, next);
}

function replay(db: SqliteDatabase, cfg: V2Store, extendingArchivePins = false): State {
  const verifyReceipt = prepareExecutionAdmissionReceiptVerifier(cfg.roots);
  const integrity = db.prepare('PRAGMA quick_check(1)').all();
  if (integrity.length !== 1 || integrity[0]?.quick_check !== 'ok') throw new Error('Admission V2 integrity check failed');
  const defs = db.prepare('SELECT type,name,CASE WHEN length(sql)<1024 THEN sql END AS sql FROM sqlite_schema ORDER BY name LIMIT 5').all();
  const cutoverTable = defs.find(d => d.name === 'admission_cutover');
  if (defs.length !== 3 + Number(!!cutoverTable) || defs.some(d => d.type !== 'table' || typeof d.name !== 'string' ||
      (d.name === 'admission_cutover' ? d.sql !== CUTOVER_DDL :
       !Object.hasOwn(DDL, d.name) || d.sql !== DDL[d.name as keyof typeof DDL]))) throw new Error('Unexpected Admission V2 schema');
  let cutover: Cutover | undefined;
  let detached: ReturnType<ReturnType<typeof openDetachedAdmissionV2History>['replayRows']> | undefined;
  if (cutoverTable) {
    const raw = parseBody(db.prepare('SELECT ' + boundedBody + ' FROM admission_cutover WHERE id=1').all()[0]) as Cutover | null;
    const endpoint = executionAdmissionFloorV2.parse(raw?.endpoint);
    const lineage = raw?.format === 2 ? raw.lineage : undefined;
    if (lineage && (!Number.isSafeInteger(lineage.generation) || lineage.generation < 2 ||
        lineage.generation > MAX_SEGMENTS || !Array.isArray(lineage.sourceArchiveDigests) ||
        lineage.sourceArchiveDigests.length < 1 || lineage.sourceArchiveDigests.length >= MAX_SEGMENTS ||
        !equal(lineage, { generation: lineage.generation, predecessor: digestHex.parse(lineage.predecessor),
          sourceArchiveDigests: lineage.sourceArchiveDigests.map(x => digestHex.parse(x)) }))) {
      throw new Error('Invalid admission rotation lineage');
    }
    const lifecycle = raw?.format === 2
      ? { format: 2, rotation: digestHex.parse(raw.rotation), ...(lineage ? { lineage } : {}) } : { format: 1 };
    function verifyArchives(digests: string[]) {
      const pins = extendingArchivePins ? cfg.archivePins?.slice(0, digests.length) : cfg.archivePins;
      if (!pins || !cfg.expectedMigrationDigest || !equal(digests, pins.map(pin => pin.digest))) {
        throw new Error('Admission V2 cutover requires its original archive content pins');
      }
      return openDetachedAdmissionV2History({ ...cfg, expectedMigrationDigest: cfg.expectedMigrationDigest }, pins).replayRows();
    }
    if (raw?.kind === 'frozen' && (raw.format === 1 || typeof raw.published === 'boolean') &&
        equal(raw, { ...lifecycle, kind: 'frozen', endpoint, ...(raw.format === 2 ? { published: raw.published } : {}) })) {
      cutover = raw;
      if (lineage) detached = verifyArchives(lineage.sourceArchiveDigests);
    } else if (raw?.kind === 'successor' && Array.isArray(raw.archiveDigests) &&
        raw.archiveDigests.length >= 1 && raw.archiveDigests.length <= MAX_SEGMENTS &&
        (!lineage || (lineage.sourceArchiveDigests.length < raw.archiveDigests.length &&
          equal(lineage.sourceArchiveDigests, raw.archiveDigests.slice(0, lineage.sourceArchiveDigests.length)))) &&
        equal(raw, { ...lifecycle, kind: 'successor', endpoint, archiveDigests: raw.archiveDigests,
          ...(raw.format === 2 ? { destination: digestHex.parse(raw.destination) } : {}) })) {
      cutover = raw;
      detached = verifyArchives(raw.archiveDigests);
    } else {
      throw new Error('Admission V2 cutover requires its original archive content pins');
    }
  }
  const raw = parseBody(db.prepare('SELECT ' + boundedBody + ' FROM admission_migration WHERE id=1').all()[0]) as Signed<Migration>;
  const archiveDigest = raw?.payload?.archiveDigest;
  if (typeof archiveDigest !== 'string' || !/^[a-f0-9]{64}$/.test(archiveDigest)) throw new Error('Invalid migration archive digest');
  const count = cfg.migrationFloor.sequence;
  const hotRows = db.prepare('SELECT seq,' + boundedBody + ' FROM admission_records ORDER BY seq LIMIT ?')
    .all(count + MAX_SEGMENTS * ADMISSION_SEGMENT_CAPACITY + 1);
  const archived = detached?.receipts ?? [];
  if (detached && (archived.length === 0 || hotRows.length < count)) throw new Error('Admission V2 detached prefix incomplete');
  const rows = [...hotRows.slice(0, count), ...archived.map(r => ({ seq: r.payload.sequence, body: canonical(r) })),
    ...hotRows.slice(count)];
  if (rows.length < count || rows.length > count + MAX_SEGMENTS * ADMISSION_SEGMENT_CAPACITY) throw new Error('Admission V2 history size invalid');
  const hotSeals = db.prepare('SELECT segment,' + boundedBody + ' FROM admission_seals ORDER BY segment LIMIT 5').all();
  const seals = [...(detached?.manifests ?? []).map(m => ({ segment: m.payload.segment, body: canonical(m) })), ...hotSeals];
  if (seals.length !== Math.floor((rows.length - count) / ADMISSION_SEGMENT_CAPACITY)) throw new Error('Admission V2 history directory incomplete');

  const legacy: Entry[] = [];
  function read(i: number, previous: Entry | undefined, format: 1 | 2): Entry {
    const row = rows[i]!;
    const r = verifyReceipt(parseBody(row), format);
    if (row.seq !== i + 1 || r.payload.sequence !== i + 1 || r.payload.format !== format ||
      r.payload.previousReceiptDigest !== (previous?.digest ?? null) || r.payload.observedAt < (previous?.receipt.payload.observedAt ?? 0) ||
      !admissionScopeAllowed(cfg, r.payload)) throw new Error('Admission V2 prefix is invalid');
    return entry(r);
  }
  for (let i = 0; i < count; i++) legacy.push(read(i, legacy.at(-1), 1));
  if (legacy.at(-1)?.digest !== cfg.migrationFloor.digest) throw new Error('Original admission terminal receipt did not match');
  const migration = verifySigned(raw, migrationBody(cfg, legacy, archiveDigest), MIGRATION_DOMAIN, cfg);
  const state: State = { migration, migrationDigest: hash(migration), entries: [], byOperation: new Map(), sealed: 0, manifestHead: null, manifestDigests: [], cutover };
  if (cfg.expectedMigrationDigest && cfg.expectedMigrationDigest !== state.migrationDigest) throw new Error('Admission V2 migration pin mismatch');
  legacy.forEach(e => append(state, e));

  for (let i = count; i < rows.length; i++) {
    const e = read(i, state.entries.at(-1), 2), p = e.receipt.payload;
    if (p.format !== 2 || p.migrationDigest !== state.migrationDigest || p.sealedSegmentDigest !== state.manifestHead) {
      throw new Error('Admission V2 segment reference does not match');
    }
    append(state, e);
    if ((i + 1 - count) % ADMISSION_SEGMENT_CAPACITY === 0) {
      const segment = state.sealed + 1, seal = seals[state.sealed];
      if (seal?.segment !== segment) throw new Error('Admission V2 seal missing');
      const manifest = verifySigned(parseBody(seal), sealBody(state, segment, state.entries.slice(-ADMISSION_SEGMENT_CAPACITY)), SEGMENT_DOMAIN, cfg);
      state.manifestHead = hash(manifest); state.sealed = segment;
      state.manifestDigests.push(state.manifestHead);
    }
  }
  requireFloor(state, cfg.retainedFloor);
  if (cutover) {
    requireFloor(state, cutover.endpoint);
    if (cutover.kind === 'frozen' && cutover.endpoint.sequence !== state.entries.length) throw new Error('Frozen admission history changed');
  }
  return state;
}

/**
 * Read-only offline evidence for an existing path-bound successor. Its digest is stable
 * across later signed appends, but not a proof of freshness or authority on its own.
 */
export function inspectExecutionAdmissionV2Generation(input: V2Store) {
  const cfg = structuredClone(input);
  digestHex.parse(cfg.expectedMigrationDigest);
  const retained = executionAdmissionFloorV2.parse(cfg.retainedFloor);
  if (executionAdmissionFloorV2.parse(cfg.migrationFloor).sequence > MAX_ADMISSIONS) {
    throw new Error('Invalid V1 terminal sequence');
  }
  const { db, checkIdentity } = open(cfg.db, false, true);
  try {
    db.exec('BEGIN');
    checkIdentity();
    const state = replay(db, cfg);
    const cutover = state.cutover;
    if (cutover?.kind !== 'successor' || cutover.format !== 2 || cutover.destination !== hash(resolve(cfg.db))) {
      throw new Error('Admission generation catalog requires its verified path-bound successor');
    }
    if (retained.sequence < cutover.endpoint.sequence) {
      throw new Error('Admission generation catalog requires a retained floor at or after cutover');
    }
    const manifestDigests = state.manifestDigests.slice(0, cutover.archiveDigests.length);
    if (manifestDigests.length !== cutover.archiveDigests.length) {
      throw new Error('Admission generation catalog requires the complete signed archive prefix');
    }
    const catalog = {
      format: 1 as const,
      stream: state.migration.payload.stream,
      admissionRoot: state.migration.payload.v1Root,
      migrationDigest: state.migrationDigest,
      generation: cutover.lineage?.generation ?? 1,
      predecessorRotation: cutover.lineage?.predecessor ?? null,
      predecessorArchiveDigests: cutover.lineage?.sourceArchiveDigests ?? [],
      rotation: cutover.rotation,
      destination: cutover.destination,
      cutoverEndpoint: cutover.endpoint,
      archives: cutover.archiveDigests.map((contentDigest, i) => ({ contentDigest, manifestDigest: manifestDigests[i]! })),
    };
    const catalogDigest = hash({ domain: 'sigilrail-admission-generation-catalog:v1', catalog });
    const verifiedHead = { sequence: state.entries.length, digest: state.entries.at(-1)!.digest };
    checkIdentity();
    db.exec('COMMIT');
    return { status: 'Observed' as const, catalog, catalogDigest, verifiedHead };
  } finally { db.close(); }
}

/** Expected digest must have been retained outside the Admission host. Never learn it from this call. */
export function verifyExecutionAdmissionV2Generation(input: V2Store, expectedCatalogDigest: string) {
  const expected = digestHex.parse(expectedCatalogDigest);
  const evidence = inspectExecutionAdmissionV2Generation(input);
  if (evidence.catalogDigest !== expected) throw new Error('Admission generation catalog pin mismatch');
  return { ...evidence, status: 'MatchedExternalPin' as const };
}

/** Offline extraction: copy the original signed seal and its records from a fully verified, quiescent V2 source. */
export function readExecutionAdmissionV2Segment(cfg: V2Store, segment: number): DetachedAdmissionV2Segment {
  if (!Number.isSafeInteger(segment) || segment < 1 || segment > MAX_SEGMENTS || !cfg.expectedMigrationDigest) {
    throw new Error('Invalid detached admission segment or missing migration pin');
  }
  const { db, checkIdentity } = open(cfg.db, false, true);
  try {
    db.exec('BEGIN');
    checkIdentity();
    const verified = replay(db, cfg);
    if (segment > verified.sealed) throw new Error('Only complete, sealed admission segments can be detached');
    const start = cfg.migrationFloor.sequence + (segment - 1) * ADMISSION_SEGMENT_CAPACITY;
    const manifest = parseBody(db.prepare('SELECT ' + boundedBody + ' FROM admission_seals WHERE segment=?').all(segment)[0]) as Signed<Seal>;
    const receipts = verified.entries.slice(start, start + ADMISSION_SEGMENT_CAPACITY).map(e => e.receipt);
    checkIdentity();
    db.exec('COMMIT');
    return { format: 1, manifest, receipts };
  } finally { db.close(); }
}

/** Internal verifier; callers must preserve the predecessor returned from independently pinned segments. */
export function verifyDetachedAdmissionV2Segment(
  cfg: DetachedAdmissionV2Verification, input: unknown, prior: DetachedAdmissionV2Head | undefined,
): { head: DetachedAdmissionV2Head; receipts: ExecutionAdmissionReceipt[] } {
  const terminal = executionAdmissionFloorV2.parse(cfg.migrationFloor);
  if (terminal.sequence > MAX_ADMISSIONS) throw new Error('Invalid V1 terminal sequence');
  const migration = digestHex.parse(cfg.expectedMigrationDigest);
  const segment = (prior?.segment ?? 0) + 1;
  const parsed = input as Partial<DetachedAdmissionV2Segment> | null;
  if (!parsed || parsed.format !== 1 || segment > MAX_SEGMENTS || !Array.isArray(parsed.receipts) ||
      parsed.receipts.length !== ADMISSION_SEGMENT_CAPACITY ||
      !equal(parsed, { format: 1, manifest: parsed.manifest, receipts: parsed.receipts })) {
    throw new Error('Invalid or incomplete detached admission segment');
  }
  const entries: Entry[] = [];
  let previousDigest = prior?.receiptDigest ?? terminal.digest;
  let previousTime = prior?.observedAt ?? 0;
  const first = terminal.sequence + (segment - 1) * ADMISSION_SEGMENT_CAPACITY + 1;
  const operations = new Set<string>();
  const verifyReceipt = prepareExecutionAdmissionReceiptVerifier(cfg.roots);
  for (const [offset, raw] of parsed.receipts.entries()) {
    const r = verifyReceipt(raw, 2), payload = r.payload;
    if (payload.format !== 2 || !equal(raw, r) || !admissionScopeAllowed(cfg, payload) ||
        payload.sequence !== first + offset || payload.previousReceiptDigest !== previousDigest ||
        payload.observedAt < previousTime || payload.migrationDigest !== migration ||
        payload.sealedSegmentDigest !== (prior?.manifestDigest ?? null) || operations.has(payload.operationKey)) {
      throw new Error('Detached admission history is not contiguous and in scope');
    }
    const e = entry(r);
    entries.push(e);
    operations.add(payload.operationKey);
    previousDigest = e.digest;
    previousTime = payload.observedAt;
  }
  const expected = sealPayload(cfg.roots.stream, migration, prior?.manifestDigest ?? null, segment, entries);
  const manifest = verifySigned(parsed.manifest, expected, SEGMENT_DOMAIN, cfg);
  return { head: { segment, manifestDigest: hash(manifest), receiptDigest: previousDigest, observedAt: previousTime },
    receipts: entries.map(e => e.receipt) };
}

/** Maintenance operation against a stopped, protected V1 store. Its original signed receipts are preserved. */
export function migrateExecutionAdmissionV2(cfg: V2Store, source: string, key: HybridPrivateKey) {
  if (cfg.retainedFloor) throw new Error('Migration requires only the independently retained V1 terminal receipt');
  if (cfg.migrationFloor.sequence < 1 || cfg.migrationFloor.sequence > MAX_ADMISSIONS) throw new Error('Invalid V1 terminal sequence');
  if (resolve(source) === resolve(cfg.db) || lstatSync(cfg.db, { throwIfNoEntry: false })) {
    throw new Error('V2 migration destination must not exist');
  }
  const old = { ...cfg, db: source, retainedFloor: cfg.migrationFloor };
  readExecutionAdmissionV1History(old, undefined, true);
  const archive = readDetachedArchive(source);
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'admission-v1-migration-'));
  try {
    const file = join(scratch, 'v1.sqlite');
    writeFileSync(file, archive, { mode: 0o600, flag: 'wx' });
    const v1 = readExecutionAdmissionV1History({ ...old, db: file });
    if (!v1.frozen || v1.sequence !== cfg.migrationFloor.sequence) throw new Error('V1 migration requires exact frozen terminal history');
    const entries = v1.receipts.map(entry);
    const manifest = signed(migrationBody(cfg, entries, createHash('sha256').update(archive).digest('hex')), MIGRATION_DOMAIN, key);
    const { db } = open(cfg.db, true);
    try {
      db.exec('BEGIN EXCLUSIVE');
      Object.values(DDL).forEach(def => db.exec(def));
      db.prepare('INSERT INTO admission_migration VALUES (1, ?)').run(canonical(manifest));
      const put = db.prepare('INSERT INTO admission_records VALUES (?, ?)');
      entries.forEach(e => put.run(e.receipt.payload.sequence, canonical(e.receipt)));
      const state = replay(db, cfg);
      db.exec('COMMIT');
      return { sequence: state.entries.length, migrationDigest: state.migrationDigest, archiveDigest: manifest.payload.archiveDigest };
    } finally { db.close(); }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/**
 * The recovery custodian advances an independently held pin by verifying a detached V2 snapshot.
 * Publication is create-only: retaining/selecting the latest file in a separate recovery domain is
 * an operator responsibility, not consensus or protection of subsequently committed decisions.
 */
export function retainExecutionAdmissionV2Floor(cfg: V2Store, proposed: ExecutionAdmissionReceipt, output: string) {
  const current = cfg.retainedFloor ?? cfg.migrationFloor;
  if (!cfg.expectedMigrationDigest || proposed.payload.format !== 2 ||
      proposed.payload.migrationDigest !== cfg.expectedMigrationDigest || proposed.payload.sequence <= current.sequence) {
    throw new Error('Admission V2 recovery candidate does not advance the configured pin');
  }
  const next = { sequence: proposed.payload.sequence, digest: executionAdmissionReceiptDigest(proposed) };
  const path = resolve(output), parent = dirname(path);
  const { db, checkIdentity } = open(cfg.db, false, true);
  let snapshot: State;
  try {
    db.exec('BEGIN');
    checkIdentity();
    snapshot = replay(db, cfg);
    requireFloor(snapshot, next);
    db.exec('COMMIT');
  } finally { db.close(); }
  const directory = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(directory);
    const assertCustodianPath = () => {
      const currentDir = lstatSync(parent);
      if (!currentDir.isDirectory() || currentDir.dev !== opened.dev || currentDir.ino !== opened.ino ||
          currentDir.uid !== process.getuid?.() || (currentDir.mode & 0o077) || realpathSync(parent) !== parent) {
        throw new Error('Recovery receipt needs a stable private custodian directory');
      }
    };
    assertCustodianPath();
    const tmp = mkdtempSync(join(parent, '.admission-floor-')), file = join(tmp, 'receipt.json');
    try {
      const fd = openSync(file, 'wx', 0o600);
      try { writeFileSync(fd, canonical(proposed) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
      // POSIX trusted directory owner; the Node path APIs are not descriptor-relative.
      // Refuse observed directory replacement rather than reopening an unchecked path for fsync.
      assertCustodianPath();
      linkSync(file, path);
    } finally {
      assertCustodianPath();
      rmSync(tmp, { recursive: true, force: true });
    }
    fsyncSync(directory);
    assertCustodianPath();
  } finally { closeSync(directory); }
  return { ...next, verifiedThrough: snapshot.entries.length, sealedSegments: snapshot.sealed, manifestHead: snapshot.manifestHead };
}

/**
 * Offline cutover. A private, exclusive source transaction durably binds its freeze to the
 * one allowed successor path and pinned history. Recovery may only continue that transaction.
 */
export function activateExecutionAdmissionV2Archive(cfg: V2Store, output: string) {
  if (!cfg.expectedMigrationDigest || !cfg.retainedFloor || !cfg.archivePins) {
    throw new Error('Archive cutover requires a pinned migration, exact retained terminal and detached archives');
  }
  const pins = parseExecutionAdmissionV2CutoverPins(cfg.archivePins);
  const path = resolve(output), parent = dirname(path);
  if (path === resolve(cfg.db)) throw new Error('Admission successor must be distinct from source');
  const directory = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(directory);
    const assertDirectory = () => {
      const current = lstatSync(parent);
      if (!current.isDirectory() || current.uid !== process.getuid?.() || (current.mode & 0o077) ||
          current.dev !== opened.dev || current.ino !== opened.ino || realpathSync(parent) !== parent) {
        throw new Error('Admission successor requires a stable private directory');
      }
    };
    assertDirectory();
    if (['-wal', '-shm'].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }))) {
      throw new Error('Admission successor requires a quiescent destination');
    }
    const archive = openDetachedAdmissionV2History({ ...cfg, expectedMigrationDigest: cfg.expectedMigrationDigest }, pins);
    const { db: source, checkIdentity } = open(cfg.db, false);
    try {
      source.exec('BEGIN EXCLUSIVE');
      checkIdentity();
      const state = replay(source, cfg, true), endpoint = executionAdmissionFloorV2.parse(cfg.retainedFloor);
      if (endpoint.sequence !== state.entries.length || endpoint.sequence <= cfg.migrationFloor.sequence ||
          state.manifestDigests[archive.range.segments - 1] !== archive.range.manifestDigest) {
        throw new Error('Archive cutover requires a complete source and exact sealed prefix');
      }
      requireFloor(state, { sequence: archive.range.last, digest: archive.range.receiptDigest });
      const archiveDigests = pins.map(pin => pin.digest);
      const old = state.cutover;
      let lineage: RotationLineage | undefined;
      if (old?.kind === 'successor') {
        if (old.format !== 2 || old.destination !== hash(resolve(cfg.db))) {
          throw new Error('Only a path-bound resumable successor can rotate again');
        }
        lineage = { generation: (old.lineage?.generation ?? 1) + 1,
          predecessor: old.rotation, sourceArchiveDigests: old.archiveDigests };
      } else if (old?.kind === 'frozen' && old.format === 2) {
        lineage = old.lineage;
      }
      if (lineage && (lineage.generation > MAX_SEGMENTS || lineage.sourceArchiveDigests.length >= archiveDigests.length ||
          !equal(lineage.sourceArchiveDigests, archiveDigests.slice(0, lineage.sourceArchiveDigests.length)))) {
        throw new Error('A repeated cutover must extend its exact sealed archive prefix');
      }
      const rotation = hash({ domain: 'sigilrail-admission-offline-rotation:v1', source: resolve(cfg.db), destination: path,
        migration: state.migrationDigest, endpoint, archiveDigests, ...(lineage ? { lineage } : {}) });
      const frozen = { format: 2, kind: 'frozen', endpoint, rotation, published: false, ...(lineage ? { lineage } : {}) } as const;
      const publication = { ...frozen, published: true } as const;
      const expected = { format: 2, kind: 'successor', endpoint, archiveDigests, rotation,
        destination: hash(path), ...(lineage ? { lineage } : {}) } as const;
      const previouslyPublished = equal(old ?? null, publication);
      const resuming = previouslyPublished || equal(old ?? null, frozen);
      if (old?.kind === 'frozen' && !resuming) {
        throw new Error('Archive cutover needs an unfrozen source or the exact recorded rotation');
      }
      const result = { sequence: endpoint.sequence, digest: endpoint.digest, detachedThrough: archive.range.last };
      function verifyProjection(restored: State, allowNew: boolean) {
        if (!equal(restored.cutover ?? null, expected) || restored.migrationDigest !== state.migrationDigest ||
            restored.entries.length < state.entries.length || (!allowNew && restored.entries.length !== state.entries.length) ||
            state.entries.some((e, i) => e.digest !== restored.entries[i]?.digest) ||
            !equal(restored.manifestDigests.slice(0, state.sealed), state.manifestDigests)) {
          throw new Error('Admission successor read-back differs from verified source');
        }
      }
      // The exact alias is the activation interlock. Normal databasePath rejects nlink=2.
      // Keep that alias until the source durably records publication.
      const scratch = join(parent, '.admission-rotation-' + rotation), file = join(scratch, 'admission.sqlite');
      const stageDir = () => {
        assertDirectory();
        const d = lstatSync(scratch, { throwIfNoEntry: false });
        if (d && (!d.isDirectory() || d.uid !== opened.uid || (d.mode & 0o077) || realpathSync(scratch) !== scratch)) {
          throw new Error('Unverified admission rotation staging directory');
        }
        return d;
      };
      const privateFile = (name: string, links: number) => {
        const f = lstatSync(name);
        if (!f.isFile() || f.uid !== opened.uid || (f.mode & 0o077) || f.nlink !== links || f.size > MAX_BYTES) {
          throw new Error('Unverified admission rotation file');
        }
        return f;
      };
      const removeStageAlias = () => {
        if (!stageDir()) throw new Error('Missing admission rotation staging directory');
        unlinkSync(file);
        const dirfd = openSync(scratch, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
        rmdirSync(scratch);
        fsyncSync(directory);
        assertDirectory();
      };
      const recordPublication = () => {
        source.prepare('UPDATE admission_cutover SET body=? WHERE id=1').run(canonical(publication));
        source.exec('COMMIT');
        checkIdentity();
      };
      const destination = lstatSync(path, { throwIfNoEntry: false });
      if (destination) {
        if (!resuming) throw new Error('Admission successor destination must not exist');
        if (destination.nlink === 2 && stageDir()) {
          if (lstatSync(path + '-journal', { throwIfNoEntry: false })) throw new Error('Pending successor has unexpected journal');
          const a = privateFile(path, 2), b = privateFile(file, 2);
          if (a.ino !== b.ino || a.dev !== b.dev) throw new Error('Admission successor staging alias does not match');
          const copyDir = mkdtempSync(join(parent, '.admission-verify-')), copy = join(copyDir, 'verify.sqlite');
          try {
            copyFileSync(file, copy, constants.COPYFILE_EXCL);
            const { db: verifier, checkIdentity: checkCopy } = open(copy, false, true);
            try {
              verifyProjection(replay(verifier, cfg), false);
              checkCopy();
            } finally { verifier.close(); }
          } finally {
            assertDirectory();
            rmSync(copyDir, { recursive: true, force: true });
          }
          assertDirectory();
          fsyncSync(directory);
          if (!previouslyPublished) recordPublication();
          removeStageAlias();
          return result;
        }
        if (!previouslyPublished) throw new Error('Unverified admission successor publication state');
        // A completion acknowledgement may have been lost. Only accept the existing
        // physical projection of this exact rotation; never overwrite it.
        const { db: published, checkIdentity: checkPublished } = open(path, false, true);
        try {
          published.exec('BEGIN');
          verifyProjection(replay(published, cfg), true);
          checkPublished();
          published.exec('COMMIT');
        } finally { published.close(); }
        assertDirectory();
        fsyncSync(directory);
        return result;
      }
      if (previouslyPublished) throw new Error('Published admission successor is missing; recovery required');
      if (lstatSync(path + '-journal', { throwIfNoEntry: false })) throw new Error('Admission destination has an unexpected journal');

      if (!stageDir()) mkdirSync(scratch, { mode: 0o700 });
      if (!stageDir()) throw new Error('Admission rotation staging directory unavailable');
      if (lstatSync(file, { throwIfNoEntry: false })) {
        // A pre-link interruption can leave an unused stage. Only discard the one
        // known private file; unknown contents or sidecars must be resolved offline.
        privateFile(file, 1);
        if (['-journal', '-wal', '-shm'].some(suffix => lstatSync(file + suffix, { throwIfNoEntry: false }))) {
          throw new Error('Admission rotation staging has unexpected sidecars');
        }
        unlinkSync(file);
      }
      const { db: successor, checkIdentity: checkSuccessor } = open(file, true);
      try {
        successor.exec('BEGIN EXCLUSIVE');
        Object.values(DDL).forEach(def => successor.exec(def));
        successor.exec(CUTOVER_DDL);
        successor.prepare('INSERT INTO admission_cutover VALUES (1, ?)').run(canonical(expected));
        successor.prepare('INSERT INTO admission_migration VALUES (1, ?)').run(canonical(state.migration));
        const put = successor.prepare('INSERT INTO admission_records VALUES (?, ?)');
        for (const { receipt } of state.entries) {
          const seq = receipt.payload.sequence;
          if (seq < archive.range.first || seq > archive.range.last) put.run(seq, canonical(receipt));
        }
        const putSeal = successor.prepare('INSERT INTO admission_seals VALUES (?, ?)');
        for (const row of source.prepare('SELECT segment,' + boundedBody + ' FROM admission_seals WHERE segment > ? ORDER BY segment')
          .all(archive.range.segments)) putSeal.run(Number(row.segment), canonical(parseBody(row)));
        checkSuccessor();
        successor.exec('COMMIT');
        successor.exec('BEGIN');
        verifyProjection(replay(successor, cfg), false);
        checkSuccessor();
        successor.exec('COMMIT');
      } finally { successor.close(); }

      // All verification and preparation precede the irreversible freeze.
      assertDirectory();
      checkIdentity();
      if (!resuming) {
        if (!old) {
          source.exec(CUTOVER_DDL);
          source.prepare('INSERT INTO admission_cutover VALUES (1, ?)').run(canonical(frozen));
        } else {
          source.prepare('UPDATE admission_cutover SET body=? WHERE id=1').run(canonical(frozen));
        }
      }
      source.exec('COMMIT');
      checkIdentity();
      assertDirectory();
      const stage = openSync(scratch, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(stage); } finally { closeSync(stage); }
      fsyncSync(directory);
      linkSync(file, path);
      fsyncSync(directory);
      source.exec('BEGIN EXCLUSIVE');
      recordPublication();
      removeStageAlias();
      return result;
    } finally { source.close(); }
  } finally { closeSync(directory); }
}

/** Exclusive SQLite writer, in-memory exact index rebuilt from signed receipts and segment seals at startup. */
export function openExecutionAdmissionV2(input: V2Store, key: HybridPrivateKey) {
  const cfg = structuredClone(input);
  const floor = executionAdmissionFloorV2.parse(cfg.migrationFloor);
  if (floor.sequence > MAX_ADMISSIONS) throw new Error('Invalid V1 terminal sequence');
  if (!cfg.expectedMigrationDigest) throw new Error('Missing independently provisioned migration pin');
  const { db, checkIdentity } = open(cfg.db, false);
  let state: State;
  try {
    db.exec('BEGIN EXCLUSIVE');
    checkIdentity();
    state = replay(db, cfg);
    if (state.cutover?.kind === 'frozen') throw new Error('Admission V2 source is permanently frozen');
    if (state.cutover?.kind === 'successor' && state.cutover.format === 2 && state.cutover.destination !== hash(resolve(cfg.db))) {
      throw new Error('Admission successor is not at its authorized destination');
    }
    db.exec('COMMIT');
  } catch (error) { db.close(); throw error; }
  let failed = false;
  function checkStore() {
    if (failed) throw new Error('Admission V2 requires recovery');
    try { checkIdentity(); } catch (error) { failed = true; throw error; }
  }
  return {
    close() { db.close(); },
    status() {
      return { format: 2, sequence: state.entries.length, sealedSegments: state.sealed, manifestHead: state.manifestHead,
        retainedSequence: cfg.retainedFloor?.sequence ?? floor.sequence, migrationDigest: state.migrationDigest, faulted: failed };
    },
    requireDetachedPrefix(segments: number, endpoint: ExecutionAdmissionFloor, manifestDigest: string) {
      checkStore();
      if (!Number.isSafeInteger(segments) || segments < 1 || segments > state.sealed ||
          endpoint.sequence !== floor.sequence + segments * ADMISSION_SEGMENT_CAPACITY ||
          state.manifestDigests[segments - 1] !== manifestDigest) {
        throw new Error('Detached archive seal does not match local signed admission history');
      }
      requireFloor(state, endpoint);
    },
    /** Bounded public receipts following an independently authenticated floor, from the verified local history. */
    recoveryHistory(prior: ExecutionAdmissionFloor, limit: number) {
      checkStore();
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8 || prior.sequence <= floor.sequence) {
        throw new Error('Invalid bounded V2 recovery request');
      }
      requireFloor(state, prior);
      const head = state.entries.at(-1)!;
      return { head: { sequence: head.receipt.payload.sequence, digest: head.digest },
        receipts: state.entries.slice(prior.sequence, prior.sequence + limit).map(entry => structuredClone(entry.receipt)) };
    },
    decide(q: ExecutionAdmissionClaim | ExecutionAdmissionLookup, prior?: ExecutionAdmissionFloor, write = false,
      allowNew = true): ExecutionAdmissionDecision {
      checkStore();
      const claim = write ? executionAdmissionClaim.parse(q) : undefined;
      const request = claim ?? executionAdmissionLookup.parse(q);
      if (!admissionScopeAllowed(cfg, request)) throw new ExecutionAdmissionConflict('Admission scope refused');
      requireFloor(state, prior);
      const old = state.byOperation.get(request.operationKey)?.receipt;
      if (old) {
        if (!equal(executionAdmissionOwner(old.payload), executionAdmissionOwner(request)) ||
          (claim && (old.payload.protocol !== claim.protocol || old.payload.requestDigest !== claim.requestDigest))) {
          throw new ExecutionAdmissionConflict('Admission commitment is already bound');
        }
        return { receipt: structuredClone(old), disposition: 'historical' };
      }
      if (!claim || !allowNew) return { receipt: null, disposition: 'unknown' };
      const offset = state.entries.length - floor.sequence;
      if (offset >= MAX_SEGMENTS * ADMISSION_SEGMENT_CAPACITY || state.entries.length >= MAX_V2_ADMISSIONS) {
        throw new Error('Admission V2 history capacity reached');
      }
      const previous = state.entries.at(-1)!, now = Date.now();
      if (now < previous.receipt.payload.observedAt) throw new Error('Clock is behind retained admission');
      const next = entry(issueExecutionAdmissionReceiptV2({ ...claim, format: 2, witnessId: cfg.roots.witnessId,
        sequence: state.entries.length + 1, previousReceiptDigest: previous.digest, observedAt: now,
        migrationDigest: state.migrationDigest, sealedSegmentDigest: state.manifestHead }, cfg.roots, key));
      const seal = (offset + 1) % ADMISSION_SEGMENT_CAPACITY === 0
        ? signed(sealBody(state, state.sealed + 1, [...state.entries.slice(-(ADMISSION_SEGMENT_CAPACITY - 1)), next]), SEGMENT_DOMAIN, key)
        : undefined;
      try {
        db.exec('BEGIN EXCLUSIVE');
        db.prepare('INSERT INTO admission_records VALUES (?, ?)').run(next.receipt.payload.sequence, canonical(next.receipt));
        if (seal) db.prepare('INSERT INTO admission_seals VALUES (?, ?)').run(seal.payload.segment, canonical(seal));
        db.exec('COMMIT');
        checkIdentity();
        append(state, next);
        if (seal) {
          state.manifestHead = hash(seal); state.sealed++;
          state.manifestDigests.push(state.manifestHead);
        }
      } catch (error) {
        failed = true;
        try { db.exec('ROLLBACK'); } catch { /* A commit may already have succeeded; never retry activation. */ }
        throw error;
      }
      return { receipt: structuredClone(next.receipt), disposition: 'new' };
    },
  };
}
