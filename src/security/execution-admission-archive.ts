/** Offline qualification of an Admission V1 backup artifact; never activates or repairs a witness. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  executionAdmissionFloor, ExecutionAdmissionFloorError, inspectExecutionAdmission,
  MAX_ADMISSIONS as MAX_ADMISSION_V1_RECEIPTS, MAX_DB_BYTES as MAX_ARCHIVE_BYTES, type ExecutionAdmissionStore,
} from './execution-admission.js';
import { digestHex } from './witness-v2.js';

const optionsSchema = z.object({
  expectedFloor: executionAdmissionFloor.optional(),
  expectedSequence: z.number().int().min(0).max(MAX_ADMISSION_V1_RECEIPTS).optional(),
  expectedArchiveDigest: digestHex.optional(),
}).strict().refine(o => o.expectedSequence === undefined || !o.expectedFloor || o.expectedSequence >= o.expectedFloor.sequence);
export type ExecutionAdmissionArchiveOptions = z.infer<typeof optionsSchema>;

export type ExecutionAdmissionArchiveResult = {
  ok: true;
  status: 'VerifiedEmpty' | 'VerifiedWithoutFloor' | 'VerifiedExactFloor' | 'VerifiedDescendant';
  format: 'AdmissionV1';
  stream: string;
  sequence: number;
  receiptDigest: string | null;
  archiveDigest: string;
  bytes: number;
  receiptLimit: typeof MAX_ADMISSION_V1_RECEIPTS;
  completeness: 'unknown';
  liveWritableStateCompared: false;
} | {
  ok: false;
  status: 'InvalidInput' | 'ArchiveUnreadable' | 'ArchiveDigestMismatch' | 'HistoryInvalid' |
    'BelowRetainedFloor' | 'RetainedFloorMismatch' | 'SequenceMismatch';
};

function noSidecar(path: string) {
  return ['-journal', '-wal', '-shm'].every(suffix => !lstatSync(path + suffix, { throwIfNoEntry: false }));
}

/** Copy one stable bounded artifact by descriptor. SQLite will only open the private copy, never the source. */
export function readDetachedArchive(file: string): Buffer {
  if (typeof process.getuid !== 'function' || process.platform === 'win32' || !file.trim() || file.trim() === ':memory:') {
    throw new Error('Unsupported or invalid archive file');
  }
  const path = resolve(file), directory = dirname(path), uid = process.getuid();
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) || realpathSync(directory) !== directory || !noSidecar(path)) {
    throw new Error('Archive requires a private canonical directory with no SQLite sidecars');
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(uid) || (before.mode & 0o077n) ||
        before.size < 1n || before.size > BigInt(MAX_ARCHIVE_BYTES)) throw new Error('Archive is not a protected bounded regular file');
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    const after = fstatSync(fd, { bigint: true }), entry = lstatSync(path, { bigint: true });
    if (offset !== Number(before.size) || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        entry.dev !== after.dev || entry.ino !== after.ino || entry.ctimeNs !== after.ctimeNs || !noSidecar(path)) {
      throw new Error('Archive changed during inspection');
    }
    return buffer.subarray(0, offset);
  } finally { closeSync(fd); }
}

/**
 * Qualifies an operator-provided detached, quiescent archive against independently retained evidence.
 * The reported SHA-256 covers only the exact copied bytes replayed as read-only SQLite, not the live source.
 */
export function verifyExecutionAdmissionArchive(cfg: ExecutionAdmissionStore,
  input: ExecutionAdmissionArchiveOptions = {}): ExecutionAdmissionArchiveResult {
  const options = optionsSchema.safeParse(input);
  if (!options.success) return { ok: false, status: 'InvalidInput' };
  const expected = options.data;
  let bytes: Buffer;
  try { bytes = readDetachedArchive(cfg.db); } catch { return { ok: false, status: 'ArchiveUnreadable' }; }
  const archiveDigest = createHash('sha256').update(bytes).digest('hex');
  if (expected.expectedArchiveDigest !== undefined && expected.expectedArchiveDigest !== archiveDigest) {
    return { ok: false, status: 'ArchiveDigestMismatch' };
  }

  let scratch: string | undefined;
  const inspected = (): ExecutionAdmissionArchiveResult => {
    try {
      scratch = mkdtempSync(join(realpathSync(tmpdir()), 'sigilrail-admission-archive-'));
      const db = join(scratch, 'admission.sqlite');
      writeFileSync(db, bytes, { flag: 'wx', mode: 0o600 });
      const head = inspectExecutionAdmission({ ...cfg, db }, expected.expectedFloor);
      // Read-only replay must not have changed the work copy or created a sidecar.
      if (!readDetachedArchive(db).equals(bytes)) return { ok: false, status: 'HistoryInvalid' };
      if (expected.expectedSequence !== undefined && head.sequence !== expected.expectedSequence) {
        return { ok: false, status: 'SequenceMismatch' };
      }
      const status = expected.expectedFloor
        ? head.sequence === expected.expectedFloor.sequence ? 'VerifiedExactFloor' : 'VerifiedDescendant'
        : head.sequence === 0 ? 'VerifiedEmpty' : 'VerifiedWithoutFloor';
      return { ok: true, status, ...head, format: 'AdmissionV1', archiveDigest, bytes: bytes.length,
        receiptLimit: MAX_ADMISSION_V1_RECEIPTS, completeness: 'unknown', liveWritableStateCompared: false };
    } catch (error) {
      // The full replay supplies stable classification of an authenticated ancestor; do not echo local paths or details.
      if (error instanceof ExecutionAdmissionFloorError) {
        return { ok: false, status: error.reason === 'below-floor' ? 'BelowRetainedFloor' : 'RetainedFloorMismatch' };
      }
      return { ok: false, status: 'HistoryInvalid' };
    }
  };
  const result = inspected();
  try { if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true }); }
  catch { return { ok: false, status: 'ArchiveUnreadable' }; }
  return result;
}
