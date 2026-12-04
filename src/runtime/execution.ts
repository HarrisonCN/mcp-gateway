/** Common final dispatch boundary. Transport codecs and authentication belong to the caller. */
export interface ExecutionTarget {
  readonly serverId: string;
  readonly name: string;
  readonly kind: string;
  readonly principal: string;
}

export interface ExecutionContext {
  readonly target: ExecutionTarget;
  readonly subject?: string;
  readonly tenant?: string;
  readonly delegation: readonly string[];
  readonly generation?: number;
}

export function executionContext(context: Omit<ExecutionContext, 'delegation'> & { delegation?: readonly string[] }): ExecutionContext {
  return Object.freeze({ ...context, target: Object.freeze({ ...context.target }), delegation: Object.freeze([...(context.delegation ?? [])]) });
}

export type DispatchRefusal = 'target-changed-after-authorization' | 'config-generation-changed' |
  'identity-changed-after-authorization' | 'execution-cancelled';

export function targetMatches(approved: ExecutionTarget | undefined, target: ExecutionTarget): boolean {
  return !!approved && approved.serverId === target.serverId && approved.name === target.name &&
    approved.kind === target.kind && approved.principal === target.principal;
}

/** Never supplies an authorization grant. Consumers create the approved context only after policy allows the operation. */
export function dispatchRefusal(
  approved: ExecutionContext | undefined,
  candidate: ExecutionContext,
  signal?: AbortSignal,
): DispatchRefusal | undefined {
  if (signal?.aborted) return 'execution-cancelled';
  if (!approved || !targetMatches(approved.target, candidate.target)) return 'target-changed-after-authorization';
  if (approved.generation !== candidate.generation) return 'config-generation-changed';
  if (approved.subject !== candidate.subject || approved.tenant !== candidate.tenant ||
      approved.delegation.length !== candidate.delegation.length ||
      approved.delegation.some((actor, i) => actor !== candidate.delegation[i])) return 'identity-changed-after-authorization';
  return undefined;
}

/** In-process, single-dispatch permit. A caller must first complete its authentication and business policy checks. */
export function executionPermit(approved: ExecutionContext, authorizeNow: () => boolean) {
  let spent = false;
  return Object.freeze({
    consume(current: ExecutionContext, signal?: AbortSignal): boolean {
      if (spent) return false;
      spent = true;
      return !dispatchRefusal(approved, current, signal) && authorizeNow();
    },
  });
}
