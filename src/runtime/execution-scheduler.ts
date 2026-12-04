import { Semaphore } from './semaphore.js';

type Admission<T> = { admitted: true; value: T } | { admitted: false; reason: 'busy' | 'expired' };
type Tenant = { admitted: number; slots: Semaphore };

/** Process-local; the caller must authorize again at the real dispatch boundary. */
export class ExecutionScheduler {
  readonly #global = new Semaphore(8);
  readonly #tenants = new Map<string, Tenant>();
  #admitted = 0;

  async run<T>(tenantId: string, until: number, signal: AbortSignal, execute: () => Promise<T>): Promise<Admission<T>> {
    if (this.#admitted >= 16) return { admitted: false, reason: 'busy' };
    const tenant = this.#tenants.get(tenantId) ?? { admitted: 0, slots: new Semaphore(4) };
    if (tenant.admitted >= 6) return { admitted: false, reason: 'busy' };
    const remain = () => Math.min(5_000, Math.floor(until - performance.now()));
    const budget = remain();
    if (budget <= 0 || signal.aborted) return { admitted: false, reason: 'expired' };
    const admission = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
    this.#tenants.set(tenantId, tenant);
    this.#admitted++;
    tenant.admitted++;
    try {
      const local = await tenant.slots.acquire(budget, admission);
      if (typeof local !== 'function') return { admitted: false, reason: 'expired' };
      try {
        const global = await this.#global.acquire(Math.max(0, remain()), admission);
        if (typeof global !== 'function') return { admitted: false, reason: 'expired' };
        try {
          if (admission.aborted || remain() <= 0) return { admitted: false, reason: 'expired' };
          return { admitted: true, value: await execute() };
        } finally { global(); }
      } finally { local(); }
    } finally {
      this.#admitted--;
      if (--tenant.admitted === 0) this.#tenants.delete(tenantId);
    }
  }
}
