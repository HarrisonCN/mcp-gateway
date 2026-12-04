/** Continuous publication of existing execution audit checkpoints, never of business operations. */
import { performance } from 'node:perf_hooks';
import { checkpointDigest, type CheckpointV2 } from './audit-checkpoints.js';
import type { ExecutionWitnessReceipt } from './execution-witness.js';
import { hash } from './witness-v2.js';

export interface WorkloadAuditJournal {
  auditState(): {
    stream: string;
    receipt?: ExecutionWitnessReceipt;
    pendingCheckpoint?: CheckpointV2;
  };
  /** Atomically compare-and-install against the exact first outstanding checkpoint and receipt predecessor. */
  installWitnessReceipt(receipt: ExecutionWitnessReceipt): void;
}

/** Internal adapter: verify pinned roots, nonces, exact checkpoint binding and ancestry before returning. */
export interface WorkloadAuditTransport {
  read(previous?: ExecutionWitnessReceipt): Promise<ExecutionWitnessReceipt>;
  submit(checkpoint: CheckpointV2): Promise<ExecutionWitnessReceipt>;
}

export interface WorkloadAuditLease {
  readonly sequence: number;
  readonly checkpointDigest: string;
  readonly receiptDigest: string;
  /** A local process-monotonic deadline; it is not portable evidence or a wall-clock timestamp. */
  readonly expiresAtMonotonicMs: number;
}
export interface WorkloadAuditControllerOptions {
  refreshMs?: number;
  leaseMs?: number;
}

const matchesCheckpoint = (r: ExecutionWitnessReceipt, p: CheckpointV2) =>
  r.payload.sequence === p.payload.sequence && r.payload.checkpointDigest === checkpointDigest(p) &&
  r.payload.chainHead === p.payload.head;

export class WorkloadAuditController {
  readonly #refreshMs: number;
  readonly #leaseMs: number;
  #active = false;
  #epoch = 0;
  #failures = 0;
  #phase: 'history' | 'publication' | 'installation' = 'history';
  #lastFailure?: 'history' | 'publication' | 'installation';
  #timer?: NodeJS.Timeout;
  #flight?: Promise<boolean>;
  #lease?: WorkloadAuditLease;

  constructor(
    private readonly journal: WorkloadAuditJournal,
    private readonly transport: WorkloadAuditTransport,
    { refreshMs = 500, leaseMs = 3000 }: WorkloadAuditControllerOptions = {},
  ) {
    if (!Number.isSafeInteger(refreshMs) || !Number.isSafeInteger(leaseMs) ||
        refreshMs < 50 || leaseMs <= refreshMs || leaseMs > 5000) throw new Error('Invalid execution witness renewal bounds');
    this.#refreshMs = refreshMs;
    this.#leaseMs = leaseMs;
  }

  lease(): WorkloadAuditLease | undefined {
    const current = this.#lease;
    return this.#active && current && performance.now() < current.expiresAtMonotonicMs ? current : undefined;
  }

  diagnostics() {
    return { fresh: Boolean(this.lease()), lastFailure: this.#lastFailure ?? null };
  }

  start(): Promise<boolean> {
    if (this.#active) return this.refresh();
    this.#active = true;
    const epoch = ++this.#epoch;
    this.#failures = 0;
    // A previous stop may still be waiting for a pinned network request to finish.
    return this.#flight ? this.#flight.then(() => this.#isActive(epoch) && this.refresh()) : this.refresh();
  }

  async stop(): Promise<void> {
    this.#active = false;
    this.#epoch++;
    this.#lease = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#flight;
  }

  refresh(): Promise<boolean> {
    if (!this.#active) return Promise.resolve(false);
    if (this.#flight) return this.#flight;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const epoch = this.#epoch;
    let renewed = false;
    const flight = this.#renew(epoch).then(result => (renewed = result)).catch(() => {
      if (this.#isActive(epoch)) {
        this.#lease = undefined;
        this.#lastFailure = this.#phase;
      }
      return false;
    }).finally(() => {
      this.#flight = undefined;
      if (!this.#isActive(epoch)) return;
      this.#failures = renewed ? 0 : Math.min(this.#failures + 1, 6);
      const delay = Math.min(this.#leaseMs, this.#refreshMs * 2 ** this.#failures);
      this.#timer = setTimeout(() => { void this.refresh(); }, delay);
      this.#timer.unref();
    });
    this.#flight = flight;
    return flight;
  }

  #isActive(epoch: number) { return this.#active && epoch === this.#epoch; }

  async #renew(epoch: number): Promise<boolean> {
    this.#phase = 'history';
    const { stream, receipt: retained, pendingCheckpoint: pending } = this.journal.auditState();
    const before = retained ? hash(retained) : null;
    if ((retained && retained.payload.scope.stream !== stream) || (pending &&
        (pending.payload.stream !== stream || pending.payload.previous !== (retained?.payload.checkpointDigest ?? null) ||
          pending.payload.sequence <= (retained?.payload.sequence ?? 0)))) {
      throw new Error('Pending checkpoint does not advance the retained execution witness prefix');
    }
    let readStarted = performance.now();
    let observed = await this.transport.read(retained);
    if (!this.#isActive(epoch)) return false;
    if (observed.payload.scope.stream !== stream) throw new Error('Execution witness stream does not match local journal');

    if (hash(observed) !== before) {
      // A writer may have committed the original pending checkpoint before its response reached us.
      // No skipping local records or importing a replacement signed elsewhere; initial commissioning
      // is accepted only when the remote genesis receipt matches the first local outstanding checkpoint.
      if (!pending || observed.payload.previousReceiptDigest !== before || !matchesCheckpoint(observed, pending)) {
        throw new Error('Independent witness cannot be reconciled with the original pending checkpoint');
      }
      this.#phase = 'installation';
      this.journal.installWitnessReceipt(observed);
    } else if (pending) {
      this.#phase = 'publication';
      const proposed = await this.transport.submit(pending);
      if (!this.#isActive(epoch)) return false;
      if (proposed.payload.scope.stream !== stream || proposed.payload.previousReceiptDigest !== before ||
          !matchesCheckpoint(proposed, pending)) throw new Error('Unexpected witness receipt for pending checkpoint');
      readStarted = performance.now();
      observed = await this.transport.read(retained);
      if (!this.#isActive(epoch)) return false;
      if (hash(observed) !== hash(proposed)) throw new Error('Witness reader has not confirmed the writer receipt');
      this.#phase = 'installation';
      this.journal.installWitnessReceipt(observed);
    }

    const committed = this.journal.auditState().receipt;
    const receiptDigest = hash(observed);
    const expiresAtMonotonicMs = readStarted + this.#leaseMs;
    if (!committed || hash(committed) !== receiptDigest || performance.now() >= expiresAtMonotonicMs) {
      throw new Error('Execution witness lease has no fresh durable local receipt');
    }
    this.#lastFailure = undefined;
    this.#lease = Object.freeze({ sequence: observed.payload.sequence,
      checkpointDigest: observed.payload.checkpointDigest, receiptDigest, expiresAtMonotonicMs });
    return true;
  }
}
