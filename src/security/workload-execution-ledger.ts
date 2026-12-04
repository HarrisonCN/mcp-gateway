/** Versioned local entry chain. Without a trusted checkpoint it cannot establish completeness or anti-rollback. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { checkpointDigest, type CheckpointV2 } from './audit-checkpoints.js';
import { canonical } from './pq-documents.js';
import { trustId, trustTime, trustVersion } from './trust-store.js';

const DOMAIN = 'sigilrail-workload-execution-entry:v1';
export const MAX_EXECUTIONS = 8192;
export const MAX_EVENTS = MAX_EXECUTIONS * 3;
export const executionUuid = z.uuidv4();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const terminalState = z.enum(['not-dispatched', 'upstream-response-observed', 'outcome-unknown']);
export type TerminalState = z.infer<typeof terminalState>;
const common = { stream: executionUuid, sequence: trustVersion.max(MAX_EVENTS),
  previous: digest.nullable(), executionId: executionUuid, observedAt: trustTime,
};
export const operationCorrelation = z.object({ key: digest, request: digest }).strict();
export type OperationCorrelation = z.infer<typeof operationCorrelation>;
const intentFields = { ...common, type: z.literal('intent'), boot: executionUuid, tenant: trustId, domain: trustId,
  subject: trustId, workload: trustId, operation: z.string().min(1).max(256), protocol: z.enum(['connect', 'graphql']),
  generation: z.number().int().nonnegative(), revision: trustVersion };
const outcomeFields = { ...common, type: z.literal('outcome'), state: terminalState, success: z.boolean() };
const payload = z.union([
  z.object({ ...intentFields, format: z.literal(1) }).strict(),
  z.object({ ...intentFields, format: z.literal(2), correlation: operationCorrelation }).strict(),
  z.object({ ...common, format: z.literal(1), type: z.literal('dispatch-boundary') }).strict(),
  z.object({ ...outcomeFields, format: z.literal(1) }).strict(),
  z.object({ ...outcomeFields, format: z.literal(2), application: z.enum(['failure']) }).strict(),
  z.object({ ...outcomeFields, format: z.literal(3), application: z.enum(['partial', 'invalid']) }).strict(),
]);
export type LedgerPayload = z.infer<typeof payload>;
export type Entry = Readonly<{ payload: LedgerPayload; hash: string }>;
export const parseExecutionPayload = (raw: unknown): LedgerPayload => payload.parse(raw);
const entry = z.object({ payload, hash: digest }).strict();
export const entryHash = (value: LedgerPayload): string => createHash('sha256').update((value.format === 1 ? DOMAIN : 'sigilrail-workload-execution-entry:v' + value.format) + '\n' + canonical(value)).digest('hex');

export function verifyExecutionEntries(entries: readonly unknown[], stream: string, checkpoints: readonly CheckpointV2[] = []) {
  if (!executionUuid.safeParse(stream).success || entries.length > MAX_EVENTS) throw new Error('Invalid execution stream');
  const pending = new Map<string, 'intent' | 'dispatch-boundary' | 'outcome'>();
  const heads: string[] = [];
  let head: string | null = null, sequence = 0;
  for (const raw of entries) {
    const { payload: p, hash } = entry.parse(raw);
    if (p.stream !== stream || p.sequence !== ++sequence || p.previous !== head || entryHash(p) !== hash) {
      throw new Error('Execution chain integrity failed');
    }
    const before = pending.get(p.executionId);
    if ((p.type === 'intent' && (before || pending.size >= MAX_EXECUTIONS)) ||
        (p.type === 'dispatch-boundary' && before !== 'intent') ||
        (p.type === 'outcome' && (!before || before === 'outcome' ||
          (p.state !== 'not-dispatched' && before !== 'dispatch-boundary') ||
          (p.success && p.state !== 'upstream-response-observed') ||
          (p.format !== 1 && (p.success || p.state !== 'upstream-response-observed'))))) {
      throw new Error('Invalid execution event sequence');
    }
    pending.set(p.executionId, p.type);
    head = hash;
    heads.push(hash);
  }
  let checkpointHead: string | null = null, checkpointedThrough = 0;
  if (checkpoints.length > 256) throw new Error('Execution checkpoint budget exceeded');
  for (const c of checkpoints) {
    const next = checkpointDigest(c);
    if (c.payload.stream !== stream || c.payload.instance !== stream || c.payload.tenant !== null ||
        c.payload.sequence <= checkpointedThrough || c.payload.previous !== checkpointHead ||
        heads[c.payload.sequence - 1] !== c.payload.head) throw new Error('Execution checkpoint does not cover the chain');
    checkpointHead = next;
    checkpointedThrough = c.payload.sequence;
  }
  return { verifiedThrough: sequence, head, checkpointedThrough, signature: 'not-verified' as const, completeness: 'unknown' as const };
}
