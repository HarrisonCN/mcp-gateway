import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission,
  inspectExecutionAdmission, type ExecutionAdmissionStore } from '../src/security/execution-admission.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';

describe.skipIf(process.platform === 'win32')('Admission V1 bounded-history contract', () => {
  it('fills the real 512-receipt SQLite history without discarding history or weakening admission', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-capacity-'));
    try {
      const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
      const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
        operation: 'inventory.lookup', protocol: 'connect' as const };
      const cfg: ExecutionAdmissionStore = { db: join(dir, 'admission.db'), scopes: [scope],
        roots: { stream, publicKey: key.publicKey, witnessId: 'independent-dispatch' } };
      initializeExecutionAdmission(cfg);
      const claim = (i: number) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ operation: i }), executionId: randomUUID() });
      const first = executionAdmissionTransaction(cfg, claim(1), undefined, key.privateKey);
      expect(first.disposition).toBe('new');
      let last = first;
      for (let i = 2; i <= 512; i++) {
        last = executionAdmissionTransaction(cfg, claim(i), undefined, key.privateKey);
        expect(last.receipt?.payload.sequence).toBe(i);
      }
      const floor = { sequence: 512, digest: executionAdmissionReceiptDigest(last.receipt!) };
      expect(inspectExecutionAdmission(cfg, floor)).toEqual({ stream, sequence: 512, receiptDigest: floor.digest });
      expect(() => inspectExecutionAdmission(cfg, { ...floor, digest: hash('other history') })).toThrow('does not match');
      expect(() => inspectExecutionAdmission({ ...cfg, retainedFloor: floor }, { ...floor, sequence: 1 })).toThrow('Conflicting');
      expect(() => executionAdmissionTransaction(cfg, claim(513), floor, key.privateKey)).toThrow('capacity reached');
      expect(executionAdmissionTransaction({ ...cfg, retainedFloor: floor }, claim(1), undefined, key.privateKey))
        .toEqual({ disposition: 'historical', receipt: first.receipt });
      expect(inspectExecutionAdmission(cfg).sequence).toBe(512);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});
