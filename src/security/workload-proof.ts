import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { canonical } from './pq-documents.js';
import { hybridVerify } from './pq.js';
import type { RuntimeTrust, WorkloadBinding } from './runtime-trust.js';
import { trustId } from './trust-store.js';
import { executionUuid } from './workload-execution-ledger.js';
import { digestHex, hash } from './witness-v2.js';

const LEGACY_DOMAIN = 'sigilrail-workload-connect-proof:v1';
const CAPABILITY_DOMAIN = 'sigilrail-workload-capability-proof:v2';
const STATUS_DOMAIN = 'sigilrail-workload-execution-status:v1';
const CORRELATED_DOMAIN = 'sigilrail-workload-correlated-proof:v1';
const CORRELATED_STATUS_DOMAIN = 'sigilrail-workload-correlated-status:v1';
export const statusArguments = z.union([
  z.object({ executionId: executionUuid }).strict(),
  z.object({ operationId: executionUuid }).strict(),
]);
export const statusChallengeInput = z.union([
  z.object({ workload: trustId, executionId: executionUuid }).strict(),
  z.object({ workload: trustId, operationId: executionUuid }).strict(),
]);
const MAX_CHALLENGES = 128;
const TTL_MS = 15_000;
const algorithm = 'ed25519+ml-dsa-65' as const;
const nonceId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const challengeInput = z.object({ workload: trustId, argumentsDigest: digestHex, operationId: executionUuid.optional() }).strict();
export const workloadCall = z.object({ nonce: nonceId, arguments: z.unknown(),
  signature: z.object({ alg: z.literal(algorithm), ed25519: z.string().length(88), mldsa: z.string().length(4412) }).strict() }).strict();

type IdentityClaim = Readonly<{
  audience: string; domain: string; workload: string; subject: string; tenant: string;
  purpose: 'workload-identity'; keyId: string; keyVersion: number;
}>;
type ChallengeFields = IdentityClaim & Readonly<{
  method: 'POST'; operation: string; target: string; argumentsDigest: string;
  resourceDigest: string; nonce: string; expiresAt: number; algorithm: typeof algorithm;
}>;
type LegacyChallenge = ChallengeFields & Readonly<{ format: 1; service: string; rpc: string }>;
type CapabilityChallenge = ChallengeFields & Readonly<{
  format: 2; protocol: 'connect' | 'graphql'; capabilityVersion: number; descriptorDigest: string;
}>;
type CorrelatedChallenge = Omit<CapabilityChallenge, 'format'> & Readonly<{ format: 4; operationId: string }>;
type DispatchChallenge = LegacyChallenge | CapabilityChallenge | CorrelatedChallenge;
type StatusChallenge = (ChallengeFields & Readonly<{ format: 3 }>) |
  (ChallengeFields & Readonly<{ format: 5; operationId: string }>);
const isStatus = (challenge: Challenge) => challenge.format === 3 || challenge.format === 5;
type Challenge = DispatchChallenge | StatusChallenge;
type Held = { binding: WorkloadBinding; challenge: Challenge; generation: number; until: number };
export const workloadProofBytes = (challenge: Challenge) =>
  ([LEGACY_DOMAIN, CAPABILITY_DOMAIN, STATUS_DOMAIN, CORRELATED_DOMAIN, CORRELATED_STATUS_DOMAIN][challenge.format - 1]) +
    '\n' + canonical(challenge);
export function workloadOperationRequest(challenge: CorrelatedChallenge) {
  // Stable across retries, expiry and lawful key rotation; binds all security-relevant request fields.
  return hash({ format: challenge.format, operationId: challenge.operationId, audience: challenge.audience,
    domain: challenge.domain, tenant: challenge.tenant, subject: challenge.subject, workload: challenge.workload,
    method: challenge.method, operation: challenge.operation, target: challenge.target, protocol: challenge.protocol,
    capabilityVersion: challenge.capabilityVersion, descriptorDigest: challenge.descriptorDigest,
    resourceDigest: challenge.resourceDigest, argumentsDigest: challenge.argumentsDigest });
}

export function workloadDescriptorDigest(b: Extract<WorkloadBinding, { format: 2 }>): string {
  return hash({ protocol: b.protocol, version: b.capabilityVersion, provider: b.upstream,
    operation: b.operation, destination: b.target, resource: b.resource,
    wire: b.protocol === 'connect' ? { service: b.service, method: b.method } : { documentDigest: b.documentDigest } });
}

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

  issue(id: string, argumentsDigest: string, generation: number, configured: (b: WorkloadBinding) => boolean, status?: false, operationId?: string): DispatchChallenge | undefined;
  issue(id: string, argumentsDigest: string, generation: number, configured: (b: WorkloadBinding) => boolean, status: true, operationId?: string): StatusChallenge | undefined;
  issue(id: string, argumentsDigest: string, generation: number, configured: (b: WorkloadBinding) => boolean, status = false, operationId?: string): Challenge | undefined {
    const now = performance.now();
    if (!this.#budget(now)) return undefined;
    let pendingForWorkload = 0;
    for (const [n, old] of this.#pending) {
      if (now >= old.until) this.#pending.delete(n);
      else if (old.binding.id === id) pendingForWorkload++;
    }
    if (pendingForWorkload >= 6) return undefined;
    const binding = this.trust.workload(id);
    const audience = this.trust.workloadAudience;
    if (!audience || !binding || !configured(binding) || !this.trust.workloadKey(binding) || this.#pending.size >= MAX_CHALLENGES) return undefined;
    if (!status && operationId && binding.format !== 2) return undefined;
    if (!status && binding.format === 2 && argumentsDigest !== binding.resource.exactArgumentsDigest) return undefined;
    const fields: ChallengeFields = { audience, domain: this.trust.workloadDomain,
      workload: binding.id, tenant: binding.tenant, subject: binding.subject, purpose: 'workload-identity',
      keyId: binding.keyId, keyVersion: binding.keyVersion, method: 'POST',
      operation: binding.upstream + '.' + binding.operation, target: status ? '/api/v1/workload/api-upstreams/status' : binding.target,
      argumentsDigest, resourceDigest: hash(binding.resource), nonce: randomBytes(32).toString('base64url'), expiresAt: Date.now() + TTL_MS, algorithm };
    const challenge: Challenge = status ?
      (operationId ? Object.freeze({ ...fields, format: 5, operationId }) : Object.freeze({ ...fields, format: 3 })) : binding.format === 2
      ? Object.freeze({ ...fields, ...(operationId ? { format: 4 as const, operationId } : { format: 2 as const }), protocol: binding.protocol,
          capabilityVersion: binding.capabilityVersion, descriptorDigest: workloadDescriptorDigest(binding) })
      : Object.freeze({ ...fields, format: 1, service: binding.service, rpc: binding.method });
    this.#pending.set(challenge.nonce, { binding, challenge, until: now + TTL_MS, generation });
    return challenge;
  }

  verify(input: z.infer<typeof workloadCall>, generation: number, configured: (b: WorkloadBinding) => boolean): (Held & { challenge: DispatchChallenge }) | undefined;
  verify(input: z.infer<typeof workloadCall>, generation: number, configured: (b: WorkloadBinding) => boolean, status: true): (Held & { challenge: StatusChallenge }) | undefined;
  verify(input: z.infer<typeof workloadCall>, generation: number, configured: (b: WorkloadBinding) => boolean, status = false): Held | undefined {
    const now = performance.now();
    if (!this.#budget(now)) return undefined;
    const held = this.#pending.get(input.nonce);
    if (!held || status !== isStatus(held.challenge) || now >= held.until || held.generation !== generation || !configured(held.binding)) return undefined;
    const key = this.trust.workloadKey(held.binding);
    const args = input.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
    const digest = workloadArgumentsDigest(args);
    if (status) {
      const parsed = statusArguments.safeParse(args);
      if (!parsed.success || (held.challenge.format === 5 ?
        !('operationId' in parsed.data) || parsed.data.operationId !== held.challenge.operationId :
        !('executionId' in parsed.data))) return undefined;
    } else if (held.binding.format === 2) {
      if (digest !== held.binding.resource.exactArgumentsDigest) return undefined;
    } else {
      const entries = Object.entries(args);
      const [arg, value] = entries[0] ?? [];
      if (entries.length !== 1 || arg !== held.binding.resource.argument || value !== held.binding.resource.value) return undefined;
    }
    if (!key || digest !== held.challenge.argumentsDigest ||
        !hybridVerify(key, workloadProofBytes(held.challenge), input.signature, 'native').ok) return undefined;
    // Verification and consumption are synchronous: two requests cannot claim the same nonce.
    this.#pending.delete(input.nonce);
    return held;
  }
}
