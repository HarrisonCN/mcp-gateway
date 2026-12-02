/**
 * Tool result caching with per-tool opt-in, plus in-flight de-duplication.
 *
 * Only tool calls matched by a `cache.rules` entry are cached: by server /
 * tool glob (`tools: ['search_*']` or `['github/search_*']`), for `ttlSeconds`.
 * The key is the server, the tool, the canonical JSON of the arguments and —
 * with `scope: client` (default) — the caller (tenant, subject, delegation actors, scope), so one client never
 * sees another's results; `scope: shared` shares within one tenant only (13.5.0). Only successful results that are not `isError` are kept.
 *
 * Identical calls that arrive while the first one is still running share its
 * upstream request (`dedupe`, default on for cached tools; `dedupeOnly: true`
 * de-duplicates without caching).
 *
 * The cache sits after the policy (refused calls never hit it) and before the
 * output filter / `onResponse` hooks (they run on cached results too).
 *
 * @module gateway/cache
 */

import { createHash } from 'node:crypto';
import { requestCancelled } from '../proxy/index.js';
import { globToRegExp } from '../utils/tool-filter.js';
import type { CacheConfig, CacheRule, ProxyResponse } from '../utils/types.js';

export interface CacheKeyInput {
  /** Keep results and pending work within the configuration that authorized the call. */
  generation?: number;
  serverId: string;
  /** Server the call is actually sent to after a routing split (13.1.1); part of the key so split targets never share entries. */
  target?: string;
  tool: string;
  args: Record<string, unknown>;
  clientId?: string;
  /** 13.5.0: the caller's tenant (first membership) — entries never cross tenants, not even with `scope: shared`. */
  tenant?: string;
  /** 13.5.0: who the call runs as — principal kind, delegation actors and a scope fingerprint are part of the key. */
  principal?: { kind: string; actors?: readonly string[]; scope?: unknown; delegation?: unknown };
}

/** Short stable fingerprint of a principal's scope + delegation grants (13.5.0). */
function scopeFingerprint(p: CacheKeyInput['principal']): string | null {
  if (!p || (p.scope === undefined && p.delegation === undefined)) return null;
  const { rateLimit: _rl, name: _n, ...scope } = (p.scope ?? {}) as Record<string, unknown>;
  return createHash('sha256').update(canonicalJson([scope, p.delegation ?? null])).digest('base64url').slice(0, 22);
}

/** Stable JSON (sorted object keys) for cache keys. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

function toolMatches(patterns: string[] | undefined, serverId: string, tool: string): boolean {
  if (!patterns) return true;
  return patterns.some((p) => globToRegExp(p).test(p.includes('/') ? `${serverId}/${tool}` : tool));
}

type FetchTool = (signal?: AbortSignal) => Promise<ProxyResponse>;
type Outcome = PromiseSettledResult<ProxyResponse>;
interface Flight {
  controller: AbortController;
  waiters: Set<(outcome: Outcome) => void>;
}

interface Entry {
  value: ProxyResponse;
  expires: number;
  serverId: string;
}

export interface CacheStats {
  enabled: boolean;
  entries: number;
  maxEntries: number;
  hits: number;
  misses: number;
  deduped: number;
  evictions: number;
}

export class ToolCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Flight>();
  private stats = { hits: 0, misses: 0, deduped: 0, evictions: 0 };

  constructor(
    private readonly config: () => CacheConfig | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  private cfg(): CacheConfig | undefined {
    const c = this.config();
    return c && c.enabled !== false ? c : undefined;
  }

  /** The first rule matching a call (undefined = not cached). */
  rule(serverId: string, tool: string): CacheRule | undefined {
    return this.cfg()?.rules?.find(
      (r) => (r.servers === undefined || r.servers.some((p) => globToRegExp(p).test(serverId))) && toolMatches(r.tools, serverId, tool),
    );
  }

  /**
   * 13.5.0: the key is an unambiguous JSON array (no separator collisions between server ids, routed targets, tools,
   * client ids and arguments). `scope: client` partitions by tenant + principal (kind, subject, actors, scope);
   * `scope: shared` shares across clients of the same tenant only.
   */
  key(rule: CacheRule, k: CacheKeyInput): string {
    const target = k.target && k.target !== k.serverId ? k.target : null;
    const who =
      (rule.scope ?? 'client') === 'client'
        ? [k.tenant ?? null, k.principal?.kind ?? 'client', k.clientId ?? 'anonymous', k.principal?.actors ?? [], scopeFingerprint(k.principal)]
        : ['*', k.tenant ?? null];
    const parts = [k.serverId, target, k.tool, who, canonicalJson(k.args)];
    return JSON.stringify(k.generation === undefined ? parts : [...parts, k.generation]);
  }

  /**
   * Run `fetch` through the cache. Returns the result and whether it came from
   * the cache (`hit`) or a concurrent identical call (`shared`).
   */
  async run(k: CacheKeyInput, fetch: FetchTool, signal?: AbortSignal): Promise<{ result: ProxyResponse; status: 'hit' | 'miss' | 'shared' | 'bypass' }> {
    if (signal?.aborted) return { result: requestCancelled(0), status: 'bypass' };
    const rule = this.rule(k.serverId, k.tool);
    if (!rule) return { result: await fetch(signal), status: 'bypass' };
    const key = this.key(rule, k);
    const cached = rule.dedupeOnly ? undefined : this.entries.get(key);
    if (cached && cached.expires > this.now()) {
      this.stats.hits++;
      // LRU: move to the end
      this.entries.delete(key);
      this.entries.set(key, cached);
      return { result: cached.value, status: 'hit' };
    }
    if (cached) this.entries.delete(key);
    const pending = rule.dedupe !== false && this.inflight.get(key);
    if (pending) {
      this.stats.deduped++;
      return { result: await this.join(key, pending, signal), status: 'shared' };
    }
    this.stats.misses++;
    const remember = (result: ProxyResponse) => {
      if (!rule.dedupeOnly && cacheable(result)) {
        this.store(key, k.serverId, result, rule.ttlSeconds ?? this.cfg()?.defaultTtlSeconds ?? 60);
      }
    };
    if (rule.dedupe === false) {
      const result = await fetch(signal);
      if (!signal?.aborted) remember(result);
      return { result, status: 'miss' };
    }

    const flight: Flight = { controller: new AbortController(), waiters: new Set() };
    this.inflight.set(key, flight);
    const first = this.join(key, flight, signal);
    const dispatch = async () => {
      let outcome: Outcome;
      try {
        const value = await fetch(flight.controller.signal);
        if (!flight.controller.signal.aborted) remember(value);
        outcome = { status: 'fulfilled', value };
      } catch (reason) {
        outcome = { status: 'rejected', reason };
      }
      if (this.inflight.get(key) === flight) this.inflight.delete(key);
      for (const waiter of flight.waiters) waiter(outcome);
      flight.waiters.clear();
    };
    void dispatch();
    return { result: await first, status: 'miss' };
  }

  private join(key: string, flight: Flight, signal?: AbortSignal): Promise<ProxyResponse> {
    const start = this.now();
    return new Promise((resolve, reject) => {
      const settle = (outcome: Outcome) => {
        signal?.removeEventListener('abort', abort);
        if (outcome.status === 'fulfilled') resolve(outcome.value);
        else reject(outcome.reason);
      };
      const abort = () => {
        flight.waiters.delete(settle);
        if (flight.waiters.size === 0) {
          // A synchronous retry from an abort listener must get a fresh request.
          this.inflight.delete(key);
          flight.controller.abort();
        }
        resolve(requestCancelled(Math.max(0, this.now() - start)));
      };
      flight.waiters.add(settle);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private store(key: string, serverId: string, value: ProxyResponse, ttlSeconds: number): void {
    if (ttlSeconds <= 0) return;
    const max = this.cfg()?.maxEntries ?? 1000;
    this.entries.set(key, { value, expires: this.now() + ttlSeconds * 1000, serverId });
    while (this.entries.size > max) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
      this.stats.evictions++;
    }
  }

  /** Drop entries (all, or one server's). Returns how many were removed. */
  purge(serverId?: string): number {
    let n = 0;
    for (const [k, e] of this.entries) {
      if (serverId === undefined || e.serverId === serverId) {
        this.entries.delete(k);
        n++;
      }
    }
    return n;
  }

  snapshot(): CacheStats {
    const now = this.now();
    for (const [k, e] of this.entries) if (e.expires <= now) this.entries.delete(k);
    return {
      enabled: this.cfg() !== undefined,
      entries: this.entries.size,
      maxEntries: this.cfg()?.maxEntries ?? 1000,
      ...this.stats,
    };
  }
}

function cacheable(r: ProxyResponse): boolean {
  if (!r.success) return false;
  const res = r.result as { isError?: unknown } | undefined;
  return !(res && typeof res === 'object' && res.isError === true);
}
