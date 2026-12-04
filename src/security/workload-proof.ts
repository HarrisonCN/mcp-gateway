import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { canonical } from './pq-documents.js';
import { hybridVerify } from './pq.js';
import type { RuntimeTrust, WorkloadBinding } from './runtime-trust.js';
import { trustId } from './trust-store.js';
import { digestHex, hash } from './witness-v2.js';

const DOMAIN = 'sigilrail-workload-connect-proof:v1';
const MAX_CHALLENGES = 128;
const TTL_MS = 15_000;
const algorithm = 'ed25519+ml-dsa-65' as const;
const nonceId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const challengeInput = z.object({ workload: trustId, argumentsDigest: digestHex }).strict();
export const workloadCall = z.object({ nonce: nonceId, arguments: z.unknown(),
  signature: z.object({ alg: z.literal(algorithm), ed25519: z.string().length(88), mldsa: z.string().length(4412) }).strict() }).strict();

type Challenge = Readonly<{
  format: 1; audience: string; domain: string; workload: string; subject: string; tenant: string;
  purpose: 'workload-identity'; keyId: string; keyVersion: number; method: 'POST';
  operation: string; service: string; rpc: string; target: string; argumentsDigest: string;
  resourceDigest: string; nonce: string; expiresAt: number; algorithm: typeof algorithm;
}>;
type Held = { binding: WorkloadBinding; challenge: Challenge; generation: number; until: number };
export const workloadProofBytes = (challenge: Challenge) => DOMAIN + '\n' + canonical(challenge);

export function workloadArgumentsDigest(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const stack: Array<[unknown, number]> = [[value, 0]];
  let budget = 1024;
  while (stack.length) {
    const [v, depth] = stack.pop()!;
    if (--budget < 0 || depth > 16) return undefined;
    if (v && typeof v === 'object') {
      const entries = Object.entries(v);
      if (entries.length > budget - stack.length) return undefined;
      for (const [k, child] of entries) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') return undefined;
        stack.push([child, depth + 1]);
      }
    } else if (typeof v === 'number' && !Number.isFinite(v)) return undefined;
  }
  return createHash('sha256').update(canonical(value)).digest('hex');
}

/** One Gateway's bounded challenge book. A different Gateway or a process restart has no matching nonce. */
export class WorkloadProofs {
  readonly #pending = new Map<string, Held>();
  #at = 0;
  #ops = 0;
  constructor(private readonly trust: RuntimeTrust) {}

  #budget(now: number) {
    if (now - this.#at >= 1000) { this.#at = now; this.#ops = 0; }
    return ++this.#ops <= 24;
  }

  issue(id: string, argumentsDigest: string, generation: number, configured: (b: WorkloadBinding) => boolean): Challenge | undefined {
    const now = performance.now();
    if (!this.#budget(now)) return undefined;
    for (const [n, old] of this.#pending) if (now >= old.until) this.#pending.delete(n);
    const binding = this.trust.workload(id);
    const audience = this.trust.workloadAudience;
    if (!audience || !binding || !configured(binding) || !this.trust.workloadKey(binding) || this.#pending.size >= MAX_CHALLENGES) return undefined;
    const challenge: Challenge = Object.freeze({ format: 1, audience, domain: this.trust.workloadDomain,
      workload: binding.id, tenant: binding.tenant, subject: binding.subject, purpose: 'workload-identity',
      keyId: binding.keyId, keyVersion: binding.keyVersion, method: 'POST',
      operation: binding.upstream + '.' + binding.operation, service: binding.service, rpc: binding.method, target: binding.target,
      argumentsDigest, resourceDigest: hash(binding.resource), nonce: randomBytes(32).toString('base64url'), expiresAt: Date.now() + TTL_MS, algorithm });
    this.#pending.set(challenge.nonce, { binding, challenge, until: now + TTL_MS, generation });
    return challenge;
  }

  verify(input: z.infer<typeof workloadCall>, generation: number, configured: (b: WorkloadBinding) => boolean): Held | undefined {
    const now = performance.now();
    if (!this.#budget(now)) return undefined;
    const held = this.#pending.get(input.nonce);
    if (!held || now >= held.until || held.generation !== generation || !configured(held.binding)) return undefined;
    const key = this.trust.workloadKey(held.binding);
    const args = input.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
    const entries = Object.entries(args);
    const [arg, value] = entries[0] ?? [];
    if (entries.length !== 1 || arg !== held.binding.resource.argument || value !== held.binding.resource.value) return undefined;
    if (!key || workloadArgumentsDigest(input.arguments) !== held.challenge.argumentsDigest ||
        !hybridVerify(key, workloadProofBytes(held.challenge), input.signature, 'native').ok) return undefined;
    // Verification and consumption are synchronous: two requests cannot claim the same nonce.
    this.#pending.delete(input.nonce);
    return held;
  }
}
