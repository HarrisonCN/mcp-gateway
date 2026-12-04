import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { entryHash, verifyExecutionEntries } from '../src/security/workload-execution-ledger.js';
import { checkpointDigest, signCheckpointV2 } from '../src/security/audit-checkpoints.js';
import { initializeExecutionWitness, witnessExecutionCheckpoint } from '../src/security/execution-witness.js';
import { normalizeTrustSnapshot } from '../src/security/trust-store.js';
import { hash } from '../src/security/witness-v2.js';
import { hybridKeygen } from '../src/security/pq.js';
import { workloadOperationKey, WorkloadExecutionJournal } from '../src/security/workload-execution-journal.js';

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

  it.each([
    'CREATE TABLE zz_extra (id INTEGER PRIMARY KEY) STRICT',
    'CREATE VIEW zz_extra AS SELECT stream FROM workload_stream',
    'CREATE TRIGGER zz_extra AFTER INSERT ON workload_execution BEGIN SELECT 1; END',
    'CREATE INDEX zz_extra ON workload_entry (digest)',
    'CREATE TABLE zz_extra (entry TEXT UNIQUE)',
  ])('refuses surplus SQLite schema objects: %s', (ddl) => {
    const dir = mkdtempSync(join(tmpdir(), 'workload-schema-'));
    const path = join(dir, 'journal.db');
    try {
      const ledger = new WorkloadExecutionJournal(path);
      const db = new (loadSqlite()!.DatabaseSync)(path);
      try { db.exec(ddl); } finally { db.close(); }
      expect(() => ledger.exportLocal()).toThrow('Unexpected workload evidence schema');
      expect(() => new WorkloadExecutionJournal(path)).toThrow('Unexpected workload evidence schema');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('migrates only known schemas and preserves uncompleted durable admission across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workload-admission-'));
    const path = join(dir, 'journal.db');
    try {
      const initial = new WorkloadExecutionJournal(path), stream = initial.stream;
      const owner = { protocol: 'graphql' as const, generation: 1, revision: 1, domain: 'domain', subject: 'subject',
        workload: 'test', tenant: 'tenant', operation: 'local.lookup' };
      const historical = initial.begin(owner);
      const sqlite = loadSqlite()!;
      const db = new sqlite.DatabaseSync(path);
      try { db.exec('DROP TABLE workload_admission; DROP TABLE workload_audit_anchor; DROP TABLE workload_admission_floor'); } finally { db.close(); }
      expect(new WorkloadExecutionJournal(path, true).exportLocal().entries[0]?.payload.format).toBe(1);
      const first = new WorkloadExecutionJournal(path, false, stream);
      expect(first.lookup(historical.executionId, owner)).toMatchObject({ dispatch: 'no-boundary-recorded', evidence: 'incomplete' });
      const operationId = randomUUID();
      const request = { key: workloadOperationKey(owner, operationId), request: 'a'.repeat(64) };
      const admitted = first.admit(owner, request);
      expect(admitted.state).toBe('new');
      if (admitted.state !== 'new') throw new Error('Expected durable admission');
      first.dispatchBoundary(admitted.handle);
      const restarted = new WorkloadExecutionJournal(path, false, stream);
      const expected = { executionId: admitted.handle.executionId, state: 'outcome-unknown', retryable: false, evidence: 'incomplete' };
      expect(restarted.admit(owner, request)).toMatchObject({ state: 'existing', status: expected });
      expect(restarted.admit(owner, { ...request, request: 'b'.repeat(64) })).toEqual({ state: 'conflict' });
      expect(restarted.lookupOperation(operationId, owner)).toMatchObject(expected);
      expect(restarted.lookupOperation(operationId, { ...owner, tenant: 'other' })).toBeUndefined();
      expect(restarted.lookupOperation(operationId, { ...owner, operation: 'other' })).toBeUndefined();
      expect(restarted.exportLocal().verification.verifiedThrough).toBe(3);
      const damaged = new sqlite.DatabaseSync(path);
      try { damaged.prepare('DELETE FROM workload_admission').run(); } finally { damaged.close(); }
      expect(() => new WorkloadExecutionJournal(path, false, stream)).toThrow('Execution admission index mismatch');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reserves evidence for unfinished executions across reopen and rechecks the budget against the installed anchor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workload-reserve-'));
    const path = join(dir, 'journal.db');
    try {
      const first = new WorkloadExecutionJournal(path);
      const signer = hybridKeygen('ml-dsa-65', 'native'), witness = hybridKeygen('ml-dsa-65', 'native'), now = Date.now();
      const scope = { stream: first.stream, instance: first.stream, tenant: null, domain: 'domain', subject: 'journal-signer' };
      const snapshot = normalizeTrustSnapshot({ format: 1, revision: 1, keys: [{ ...scope, stream: undefined, instance: undefined,
        purpose: 'audit-signer', keyId: 'audit', keyVersion: 1, publicKey: signer.publicKey, status: 'active',
        validFrom: now - 60_000, validUntil: now + 60_000, statusChangedAt: now - 60_000, issuer: 'local', source: 'local', policyVersion: 1 }]
        .map(({ stream: _s, instance: _i, ...record }) => record) });
      const roots = { witnessId: 'witness', scope, signerTrustDigest: hash(snapshot), publicKey: witness.publicKey };
      const independent = { roots, db: join(dir, 'witness.sqlite'), auditSnapshot: snapshot };
      initializeExecutionWitness(independent);
      const intent = { protocol: 'connect' as const, generation: 1, revision: 1, domain: 'domain', subject: 'subject',
        workload: 'test', tenant: 'tenant', operation: 'local.lookup' };
      const completed = first.begin(intent);
      first.dispatchBoundary(completed);
      first.finish(completed, 'upstream-response-observed', true);
      const sign = ({ sequence, digest, previous }: { sequence: number; digest: string; previous: string | null }) =>
        signCheckpointV2({ ...scope, format: 2, sequence, head: digest, previous, keyId: 'audit',
          keyVersion: 1, algorithm: 'ml-dsa-65', issuedAt: Date.now() }, signer.privateKey, 'native');
      first.checkpoint(sign);
      const genesis = witnessExecutionCheckpoint(independent, first.auditState().pendingCheckpoint, witness.privateKey);
      first.installWitnessReceipt(genesis);
      first.installWitnessReceipt(genesis); // exact durable retry
      const budget = { receiptSequence: 3, receiptDigest: hash(genesis), maxUnanchoredEvents: 5, maxUnsignedEvents: 5,
        maxUnanchoredAgeMs: 2000, maxUnsignedAgeMs: 2000 };
      expect(() => first.begin(intent, { ...budget, receiptDigest: 'a'.repeat(64) })).toThrow('not installed');
      const pending = first.begin(intent, budget);
      first.dispatchBoundary(pending);
      const restarted = new WorkloadExecutionJournal(path);
      expect(restarted.auditState()).toMatchObject({ sequence: 5, receipt: genesis });
      expect(() => restarted.begin(intent, budget)).toThrow('tail budget exhausted');
      expect(() => restarted.recheckAuditTail({ ...budget, maxUnanchoredEvents: 1 })).toThrow('tail budget exhausted');
      expect(() => restarted.recheckAuditTail(budget)).not.toThrow();
      expect(restarted.lookup(pending.executionId, intent)).toMatchObject({ evidence: 'incomplete', retryable: false });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('only advances the retained independent admission floor from the exact previous observation', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-floor-'));
    try {
      const file = join(dir, 'ledger.sqlite');
      const first = new WorkloadExecutionJournal(file);
      const one = { sequence: 1, digest: 'a'.repeat(64) }, two = { sequence: 2, digest: 'b'.repeat(64) };
      expect(first.admissionFloor()).toBeUndefined();
      expect(() => first.installAdmissionFloor({ ...one, digest: 'invalid' }, undefined)).toThrow('floor changed or regressed');
      first.installAdmissionFloor(one, undefined);
      const resumed = new WorkloadExecutionJournal(file, false, first.stream);
      expect(resumed.admissionFloor()).toEqual(one);
      expect(() => resumed.installAdmissionFloor(two, undefined)).toThrow('floor changed or regressed');
      expect(() => resumed.installAdmissionFloor(two, { ...one, digest: two.digest })).toThrow('floor changed or regressed');
      expect(() => resumed.installAdmissionFloor(one, one)).toThrow('floor changed or regressed');
      resumed.installAdmissionFloor(two, one);
      expect(first.admissionFloor()).toEqual(two);
      expect(() => first.checkAdmissionCapacity()).not.toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

});
