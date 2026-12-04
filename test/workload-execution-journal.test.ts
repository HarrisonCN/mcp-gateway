import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { WorkloadExecutionJournal } from '../src/security/workload-execution-journal.js';

describe.skipIf(process.platform === 'win32')('local workload execution evidence', () => {
  it('preserves interrupted intents without completing them under a new process identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workload-evidence-'));
    const path = join(dir, 'journal.db');
    try {
      const first = new WorkloadExecutionJournal(path);
      const input = { protocol: 'connect' as const, generation: 1, workload: 'test', tenant: 'tenant', operation: 'local.lookup' };
      const pending = first.begin(input);
      const next = new WorkloadExecutionJournal(path);
      const finished = next.begin({ ...input, protocol: 'graphql' });
      expect(() => next.finish(pending, 'returned-success')).toThrow('Cannot record workload outcome');
      next.finish(finished, 'failed-or-unknown');
      expect(() => next.finish(finished, 'returned-success')).toThrow('Cannot record workload outcome');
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
