import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkpointDigest, type CheckpointV2 } from '../src/security/audit-checkpoints.js';
import type { ExecutionWitnessReceipt } from '../src/security/execution-witness.js';
import { WorkloadAuditController, type WorkloadAuditTransport } from '../src/security/workload-audit-controller.js';
import { hash } from '../src/security/witness-v2.js';

const scope = { stream: 'stream', instance: 'stream', tenant: null, domain: 'ops', subject: 'journal-signer' };
const signature = { alg: 'ed25519+ml-dsa-65', ed25519: 'signature-stub', mldsa: 'signature-stub' } as const;

// These are controller-boundary fixtures. The pinned real transport validates signatures and nonces
// before supplying receipts; this suite exercises how the controller orders and persists results.
function checkpoint(sequence: number, head: string, previous: CheckpointV2 | null = null): CheckpointV2 {
  return { payload: { ...scope, format: 2, sequence, head: head.repeat(64), keyId: 'key-1',
    keyVersion: 1, algorithm: 'ml-dsa-65', previous: previous ? checkpointDigest(previous) : null,
    issuedAt: 10 }, signature };
}

function witness(p: CheckpointV2, previous: ExecutionWitnessReceipt | null = null): ExecutionWitnessReceipt {
  return { payload: { format: 1, witnessId: 'witness', scope, signerTrustDigest: 'a'.repeat(64),
    sequence: p.payload.sequence, checkpointDigest: checkpointDigest(p), chainHead: p.payload.head,
    previousReceiptDigest: previous ? hash(previous) : null, observedAt: 20 }, signature };
}

const first = checkpoint(1, 'a'), second = checkpoint(2, 'b', first);
const r1 = witness(first), r2 = witness(second, r1);
function journal(receipt?: ExecutionWitnessReceipt, pendingCheckpoint?: CheckpointV2) {
  const state = { stream: 'stream', receipt, pendingCheckpoint };
  return {
    state, auditState: () => ({ ...state }),
    installWitnessReceipt: vi.fn((next: ExecutionWitnessReceipt) => {
      state.receipt = next;
      state.pendingCheckpoint = undefined;
    }),
  };
}
const controllers: WorkloadAuditController[] = [];
const make = (j: ReturnType<typeof journal>, transport: WorkloadAuditTransport, options = {}) => {
  const c = new WorkloadAuditController(j, transport, { refreshMs: 2000, leaseMs: 2500, ...options });
  controllers.push(c);
  return c;
};
afterEach(async () => { await Promise.all(controllers.splice(0).map(c => c.stop())); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('continuous execution witness controller: ordering and fail-closed admission', () => {
  it('only adopts a retained independent commissioning receipt for the exact pending local checkpoint', async () => {
    const j = journal(undefined, first);
    const submit = vi.fn(async () => r1);
    const c = make(j, { read: async previous => { expect(previous).toBeUndefined(); return r1; }, submit });
    expect(await c.refresh()).toBe(false);
    expect(c.lease()).toBeUndefined();
    expect(await c.start()).toBe(true);
    expect(j.installWitnessReceipt).toHaveBeenCalledExactlyOnceWith(r1);
    expect(submit).not.toHaveBeenCalled();
    expect(c.lease()).toMatchObject({ sequence: 1, checkpointDigest: checkpointDigest(first), receiptDigest: hash(r1) });
  });

  it('submits the original pending checkpoint and installs only after independent reader confirmation', async () => {
    const j = journal(r1, second);
    let read = 0;
    const c = make(j, {
      read: async previous => {
        expect(previous).toEqual(r1);
        expect(j.installWitnessReceipt).not.toHaveBeenCalled();
        return ++read === 1 ? r1 : r2;
      },
      submit: async next => {
        expect(read).toBe(1);
        expect(next).toBe(second);
        expect(j.installWitnessReceipt).not.toHaveBeenCalled();
        return r2;
      },
    });
    expect(await c.start()).toBe(true);
    expect(j.installWitnessReceipt).toHaveBeenCalledExactlyOnceWith(r2);
    expect(c.lease()).toMatchObject({ sequence: 2, receiptDigest: hash(r2) });
  });

  it('recovers the exact original receipt after loss of the writer response without submitting again', async () => {
    const j = journal(r1, second);
    let remote = r1;
    const submit = vi.fn(async () => {
      remote = r2;
      throw new Error('response lost after publication');
    });
    const read = async () => remote;
    const c = make(j, { read, submit });
    expect(await c.start()).toBe(false);
    expect(c.lease()).toBeUndefined();
    expect(j.installWitnessReceipt).not.toHaveBeenCalled();
    await c.stop();
    const restarted = make(j, { read, submit });
    expect(await restarted.start()).toBe(true);
    expect(j.installWitnessReceipt).toHaveBeenCalledExactlyOnceWith(r2);
    expect(submit).toHaveBeenCalledExactlyOnceWith(second);
  });

  it('never promotes an unconfirmed writer result or accepts a receipt outside the exact pending successor', async () => {
    const j = journal(r1, second);
    let remote = r1;
    const submit = vi.fn(async () => r2);
    const c = make(j, { read: async () => remote, submit });
    expect(await c.start()).toBe(false);
    expect(j.installWitnessReceipt).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
    remote = witness(checkpoint(3, 'c', second), r2);
    expect(await c.refresh()).toBe(false);
    expect(c.lease()).toBeUndefined();
    expect(j.installWitnessReceipt).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent renewal and stop prevents pending publication from installing or renewing', async () => {
    const j = journal(r1, second);
    let returnRead!: (value: ExecutionWitnessReceipt) => void;
    const read = vi.fn(() => new Promise<ExecutionWitnessReceipt>(resolve => { returnRead = resolve; }));
    const submit = vi.fn(async () => r2);
    const c = make(j, { read, submit });
    const active = c.start();
    expect(c.refresh()).toBe(active);
    expect(read).toHaveBeenCalledTimes(1);
    const stopped = c.stop();
    expect(c.lease()).toBeUndefined();
    returnRead(r1);
    expect(await active).toBe(false);
    await stopped;
    expect(submit).not.toHaveBeenCalled();
    expect(j.installWitnessReceipt).not.toHaveBeenCalled();
  });

  it('expires via the local monotonic deadline while a renewal is in flight', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const j = journal(r1);
    let resolve!: (receipt: ExecutionWitnessReceipt) => void;
    let firstRead = true;
    const c = make(j, { read: async () => {
      if (firstRead) { firstRead = false; return r1; }
      return new Promise<ExecutionWitnessReceipt>(r => { resolve = r; });
    }, submit: async () => { throw new Error('nothing to publish'); } });
    expect(await c.start()).toBe(true);
    expect(c.lease()?.expiresAtMonotonicMs).toBe(2500);
    now = 2400;
    const renewing = c.refresh();
    expect(c.lease()?.sequence).toBe(1);
    now = 2500;
    expect(c.lease()).toBeUndefined();
    now = 5000; // The late response cannot receive a full new lease.
    resolve(r1);
    expect(await renewing).toBe(false);
    expect(c.lease()).toBeUndefined();
  });

  it('revokes the live lease on failure and caps automatic retries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const j = journal(r1);
    let online = true;
    const read = vi.fn(async () => {
      if (!online) throw new Error('Witness unavailable');
      return r1;
    });
    const c = make(j, { read, submit: async () => { throw new Error('nothing to publish'); } },
      { refreshMs: 50, leaseMs: 250 });
    expect(await c.start()).toBe(true);
    expect(c.lease()?.sequence).toBe(1);
    online = false;
    await vi.advanceTimersByTimeAsync(50); // automatic renewal failure revokes the live lease.
    expect(c.lease()).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(99);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(200 + 250 + 250);
    expect(read).toHaveBeenCalledTimes(6);
    await c.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(6);
  });
});
