import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { entryHash, verifyExecutionEntries } from '../src/security/workload-execution-ledger.js';
import { checkpointDigest, signCheckpointV2 } from '../src/security/audit-checkpoints.js';
import { hybridKeygen } from '../src/security/pq.js';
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
  it('covers the actual checkpoint range and distinguishes refused execution from unknown outcomes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workload-checkpoints-'));
    const path = join(dir, 'journal.db');
    try {
      const ledger = new WorkloadExecutionJournal(path);
      const key = hybridKeygen('ml-dsa-65', 'native');
      const sign = ({ stream, sequence, digest, previous }: { stream: string; sequence: number; digest: string; previous: string | null }) =>
        signCheckpointV2({ format: 2, stream, instance: stream, sequence, head: digest, previous, tenant: null,
          domain: 'domain', subject: 'audit', keyId: 'checkpoint-key', keyVersion: 1, algorithm: 'ml-dsa-65', issuedAt: Date.now() },
        key.privateKey, 'native');
      ledger.checkpoint(() => { throw new Error('Empty ledgers have no head'); });
      const input = { protocol: 'connect' as const, generation: 1, revision: 1, domain: 'domain', subject: 'subject',
        workload: 'test', tenant: 'tenant', operation: 'local.lookup' };
      const refused = ledger.begin(input);
      ledger.finish(refused, 'not-dispatched');
      ledger.checkpoint(() => undefined);
      expect(ledger.exportLocal().checkpoints).toEqual([]);
      ledger.checkpoint(sign);
      ledger.checkpoint(() => { throw new Error('The previous checkpoint is too recent'); });
      for (let i = 0; i < 64; i++) {
        const handle = ledger.begin(input);
        ledger.finish(handle, 'not-dispatched');
      }
      ledger.checkpoint(sign);
      expect(ledger.lookup(refused.executionId, input)).toMatchObject({ state: 'not-dispatched', retryable: false, evidence: 'recorded' });
      const bundle = new WorkloadExecutionJournal(path, true).exportLocal();
      expect(bundle.checkpoints.map(c => c.payload.sequence)).toEqual([2, 130]);
      expect(bundle.checkpoints[1]!.payload.previous).toBe(checkpointDigest(bundle.checkpoints[0]));
      expect(bundle.verification).toMatchObject({ checkpointedThrough: 130, signature: 'not-verified', completeness: 'unknown' });
      expect(() => verifyExecutionEntries(bundle.entries.slice(0, -1), bundle.stream, bundle.checkpoints)).toThrow('does not cover');
      const invalid = structuredClone(bundle.entries.slice(0, 2));
      const outcome = invalid[1]!.payload;
      if (outcome.type !== 'outcome') throw new Error('Expected terminal evidence');
      outcome.state = 'upstream-response-observed';
      const invalidEntries = [invalid[0], { payload: outcome, hash: entryHash(outcome) }];
      expect(() => verifyExecutionEntries(invalidEntries, bundle.stream)).toThrow('event sequence');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

});
