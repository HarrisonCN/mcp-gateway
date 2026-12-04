import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { verifyExecutionEntries } from '../src/security/workload-execution-ledger.js';
import { WorkloadExecutionJournal } from '../src/security/workload-execution-journal.js';

describe.skipIf(process.platform === 'win32')('local workload execution evidence', () => {
  it('preserves interrupted intents without completing them under a new process identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workload-evidence-'));
    const path = join(dir, 'journal.db');
    try {
      const first = new WorkloadExecutionJournal(path);
      const input = { protocol: 'connect' as const, generation: 1, revision: 1, domain: 'domain', subject: 'subject', workload: 'test', tenant: 'tenant', operation: 'local.lookup' };
      const pending = first.begin(input);
      const next = new WorkloadExecutionJournal(path);
      const finished = next.begin({ ...input, protocol: 'graphql' });
      expect(() => next.finish(pending, 'upstream-response-observed', true)).toThrow('Cannot record workload outcome');
      next.dispatchBoundary(finished);
      next.finish(finished, 'outcome-unknown');
      expect(() => next.finish(finished, 'upstream-response-observed', true)).toThrow('Cannot record workload outcome');
      expect(next.stream).toBe(first.stream);
      expect(new WorkloadExecutionJournal(path, false, first.stream).stream).toBe(first.stream);
      expect(() => new WorkloadExecutionJournal(path, false, 'wrong-stream')).toThrow('does not match');
      expect(() => new WorkloadExecutionJournal(join(dir, 'missing.sqlite'), false, first.stream)).toThrow('does not exist');
      expect(next.lookup(pending.executionId, input)).toMatchObject({ evidence: 'incomplete', state: 'outcome-unknown' });
      expect(next.lookup(finished.executionId, { ...input, subject: 'other' })).toBeUndefined();
      expect(next.lookup(finished.executionId, input)).toMatchObject({ evidence: 'recorded', state: 'outcome-unknown' });
      const exported = next.exportLocal();
      expect(exported.verification).toMatchObject({ verifiedThrough: 4, completeness: 'unknown' });
      expect(() => verifyExecutionEntries(exported.entries.slice(1), next.stream)).toThrow('integrity');
      const changed = structuredClone(exported.entries);
      changed[0]!.payload.observedAt++;
      expect(() => verifyExecutionEntries(changed, next.stream)).toThrow('integrity');
      // Without a separately trusted head, truncation of the tail cannot be detected.
      expect(verifyExecutionEntries(exported.entries.slice(0, -1), next.stream).completeness).toBe('unknown');
      const sqlite = loadSqlite()!;
      const db = new sqlite.DatabaseSync(path);
      try {
        expect(db.prepare('SELECT protocol, outcome FROM workload_execution ORDER BY id').all()).toEqual([
          { protocol: 'connect', outcome: null }, { protocol: 'graphql', outcome: 'failed-or-unknown' },
        ]);
      } finally { db.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
