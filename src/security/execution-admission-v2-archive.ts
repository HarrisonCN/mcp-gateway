/** Offline detached, byte-pinned Admission V2 segments. This module cannot authorize execution. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { readDetachedArchive } from './execution-admission-archive.js';
import {
  ADMISSION_SEGMENT_CAPACITY, MAX_ADMISSION_V2_SEGMENTS, readExecutionAdmissionV2Segment, verifyDetachedAdmissionV2Segment,
  type DetachedAdmissionV2Head, type DetachedAdmissionV2Segment, type DetachedAdmissionV2Verification, type ExecutionAdmissionV2Store,
} from './execution-admission-v2.js';
import { executionAdmissionLookup, executionAdmissionOwner, MAX_DB_BYTES, type ExecutionAdmissionReceipt } from './execution-admission.js';
import { canonical } from './pq-documents.js';
import { digestHex } from './witness-v2.js';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const pinSchema = z.object({ file: z.string().min(1).max(4096), digest: digestHex }).strict();
export type DetachedAdmissionV2Pin = z.infer<typeof pinSchema>;
export type DetachedAdmissionV2Membership = { status: 'VerifiedHistorical'; receipt: ExecutionAdmissionReceipt } |
  { status: 'NotInPinnedSegments' | 'OwnerMismatch' };

/** Offline cutover pins are custody inputs; never resolve archive entries against cwd. */
export function parseExecutionAdmissionV2CutoverPins(input: unknown): DetachedAdmissionV2Pin[] {
  return z.array(pinSchema.refine(pin => isAbsolute(pin.file), 'Archive path must be absolute'))
    .min(1).max(MAX_ADMISSION_V2_SEGMENTS).parse(input);
}

function publishSegment(output: string, bytes: Buffer) {
  const path = resolve(output), parent = dirname(path);
  const directory = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(directory), uid = process.getuid?.();
    const assertDirectory = () => {
      const current = lstatSync(parent);
      if (uid === undefined || !current.isDirectory() || current.uid !== uid || (current.mode & 0o077) ||
          current.dev !== opened.dev || current.ino !== opened.ino || realpathSync(parent) !== parent) {
        throw new Error('Detached segment needs a stable private custodian directory');
      }
    };
    assertDirectory();
    const tmp = mkdtempSync(join(parent, '.admission-segment-')), staged = join(tmp, 'segment.json');
    try {
      const fd = openSync(staged, 'wx', 0o600);
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      if (!readDetachedArchive(staged).equals(bytes)) throw new Error('Detached segment read-back mismatch');
      assertDirectory();
      // Same-directory create-only publication; never truncate or overwrite custody evidence.
      linkSync(staged, path);
    } finally { assertDirectory(); rmSync(tmp, { recursive: true, force: true }); }
    fsyncSync(directory);
    assertDirectory();
  } finally { closeSync(directory); }
}

/**
 * Copy the original complete segment to operator custody and return the pin for independent retention.
 * The source witness DB is read-only and never pruned, frozen or replaced by this step.
 */
export function exportDetachedAdmissionV2Segment(cfg: ExecutionAdmissionV2Store, segment: number, output: string) {
  const artifact = readExecutionAdmissionV2Segment(cfg, segment);
  const bytes = Buffer.from(canonical(artifact) + '\n');
  if (bytes.length > MAX_DB_BYTES) throw new Error('Detached segment exceeds the byte limit');
  publishSegment(output, bytes);
  return { segment, first: artifact.manifest.payload.first, last: artifact.manifest.payload.last, digest: sha(bytes) };
}

/** Replay from the independently pinned V1 terminal using only detached, ordered, byte-pinned files. */
export function openDetachedAdmissionV2History(input: DetachedAdmissionV2Verification, pins: readonly DetachedAdmissionV2Pin[]) {
  const cfg = structuredClone(input), files = z.array(pinSchema).min(1).max(MAX_ADMISSION_V2_SEGMENTS).parse(pins);
  const records = new Map<string, ExecutionAdmissionReceipt>();
  const manifests: DetachedAdmissionV2Segment['manifest'][] = [];
  let prior: DetachedAdmissionV2Head | undefined;
  for (const { file, digest } of files) {
    const bytes = readDetachedArchive(file);
    if (sha(bytes) !== digest) throw new Error('Detached admission archive digest mismatch');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (canonical(parsed) + '\n' !== text) throw new Error('Detached admission segment is not canonical');
    const segment = verifyDetachedAdmissionV2Segment(cfg, parsed, prior);
    prior = segment.head;
    manifests.push((parsed as DetachedAdmissionV2Segment).manifest);
    for (const receipt of segment.receipts) {
      const op = receipt.payload.operationKey;
      if (records.has(op)) throw new Error('Duplicate operation across detached segments');
      records.set(op, receipt);
    }
  }
  const range = Object.freeze({ segments: prior!.segment, first: cfg.migrationFloor.sequence + 1,
    last: cfg.migrationFloor.sequence + prior!.segment * ADMISSION_SEGMENT_CAPACITY,
    manifestDigest: prior!.manifestDigest, receiptDigest: prior!.receiptDigest, completeness: 'pinned-segments-only' as const });
  return Object.freeze({ range,
    replayRows() { return structuredClone({ receipts: [...records.values()], manifests }); },
    lookup(request: unknown): DetachedAdmissionV2Membership {
      const lookup = executionAdmissionLookup.parse(request);
      const old = records.get(lookup.operationKey);
      if (!old) return { status: 'NotInPinnedSegments' };
      if (canonical(executionAdmissionOwner(old.payload)) !== canonical(executionAdmissionOwner(lookup))) {
        return { status: 'OwnerMismatch' };
      }
      return { status: 'VerifiedHistorical', receipt: structuredClone(old) };
    },
  });
}
