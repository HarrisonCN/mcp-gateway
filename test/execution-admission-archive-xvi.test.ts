import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { verifyExecutionAdmissionArchive } from '../src/security/execution-admission-archive.js';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission } from '../src/security/execution-admission.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';

describe.skipIf(process.platform === 'win32')('Phase XVI offline admission V1 archive qualification', () => {
  it('pins the exact inspected backup bytes and authenticates a retained floor against full history', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-archive-xvi-'));
    const db = join(dir, 'witness.sqlite');
    const key = hybridKeygen('ml-dsa-65', 'native');
    const scope = { stream: randomUUID(), domain: 'workload', tenant: 'tenant', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const cfg = { db, roots: { stream: scope.stream, witnessId: 'independent-dispatch', publicKey: key.publicKey }, scopes: [scope] };
    const copy = (name: string) => {
      const file = join(dir, name);
      copyFileSync(db, file); chmodSync(file, 0o600);
      return file;
    };
    const claim = (name: string) => ({ ...scope, executionId: randomUUID(), operationKey: hash(name), requestDigest: hash('commit:' + name) });
    try {
      initializeExecutionAdmission(cfg);
      const empty = copy('empty.sqlite');
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: empty }, { expectedSequence: 0 })).toMatchObject({
        ok: true, status: 'VerifiedEmpty', sequence: 0, receiptDigest: null,
      });
      const first = executionAdmissionTransaction(cfg, claim('one'), undefined, key.privateKey).receipt!;
      const archive1 = copy('at-floor.sqlite');
      const floor = { sequence: first.payload.sequence, digest: executionAdmissionReceiptDigest(first) };
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive1 }, { expectedFloor: floor })).toMatchObject({
        ok: true, status: 'VerifiedExactFloor', sequence: 1, receiptDigest: floor.digest,
      });

      const second = executionAdmissionTransaction(cfg, claim('two'), floor, key.privateKey).receipt!;
      const latest = { sequence: second.payload.sequence, digest: executionAdmissionReceiptDigest(second) };
      const archive2 = copy('after-floor.sqlite');
      const before = readFileSync(archive2);
      const pinned = createHash('sha256').update(before).digest('hex');
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive2 }, { expectedFloor: floor, expectedSequence: 2, expectedArchiveDigest: pinned }))
        .toEqual({ ok: true, status: 'VerifiedDescendant', format: 'AdmissionV1', stream: scope.stream, sequence: 2, receiptDigest: latest.digest,
          archiveDigest: pinned, bytes: before.length, receiptLimit: 512, completeness: 'unknown', liveWritableStateCompared: false });
      expect(readFileSync(archive2)).toEqual(before);
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive2 })).toMatchObject({ ok: true, status: 'VerifiedWithoutFloor' });
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive1 }, { expectedFloor: latest })).toEqual({ ok: false, status: 'BelowRetainedFloor' });
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive2 }, { expectedFloor: { ...floor, digest: '0'.repeat(64) } }))
        .toEqual({ ok: false, status: 'RetainedFloorMismatch' });
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive2 }, { expectedSequence: 1 })).toEqual({ ok: false, status: 'SequenceMismatch' });
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive2 }, { expectedArchiveDigest: 'a'.repeat(64) }))
        .toEqual({ ok: false, status: 'ArchiveDigestMismatch' });

      const corrupt = copy('corrupt.sqlite'), sqlite = new (loadSqlite()!.DatabaseSync)(corrupt);
      try { sqlite.exec("UPDATE admissions SET evidence = '{}' WHERE seq = 1"); }
      finally { sqlite.close(); }
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: corrupt })).toEqual({ ok: false, status: 'HistoryInvalid' });
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive2, roots: { ...cfg.roots, witnessId: 'other' } }))
        .toEqual({ ok: false, status: 'HistoryInvalid' });

      const alias = join(dir, 'symlink.sqlite'); symlinkSync(archive2, alias);
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: alias })).toEqual({ ok: false, status: 'ArchiveUnreadable' });
      writeFileSync(archive2 + '-wal', 'not an archive', { mode: 0o600 });
      expect(verifyExecutionAdmissionArchive({ ...cfg, db: archive2 })).toEqual({ ok: false, status: 'ArchiveUnreadable' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
