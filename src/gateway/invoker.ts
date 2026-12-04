import { dispatchRefusal, executionContext, targetMatches, type ExecutionContext } from '../runtime/execution.js';
/**
 * The one place every upstream call goes through, for both the REST API and
 * the `/mcp` endpoint: tool calls, `resources/read` and `prompts/get`.
 *
 * It records metrics, writes the request log, and wraps the call in a trace
 * span. Later pipeline stages (policy, approvals, caching, quotas, plugins)
 * hook in here so REST and MCP behave the same.
 *
 * @module gateway/invoker
 */

import type { RuntimeTrust } from '../security/runtime-trust.js';
import { callHookPlan, closedFor, isGuardHook, type CallHook, type CallHookPlan, type FailureLookup, type HookCall } from './hooks.js';
import { authorize, principalChain, type Principal } from '../auth/authorizer.js';
import { actorOf, identityOf, type CallIdentity } from '../auth/identity.js';
import type { McpProxy, ProgressUpdate, RelayCaller } from '../proxy/index.js';
import type { MetricsCollector } from '../monitor/index.js';
import type { McpServerConfig, ProxyResponse, ToolInfo, ToolPolicyConfig } from '../utils/types.js';
import { evaluateActorPolicy, evaluatePolicy } from '../policy/tool-policy.js';
import { ApprovalQueue } from '../policy/approvals.js';
import { OutputFilter } from '../policy/output-filter.js';
import type { ToolSchemaGovernor } from '../policy/tool-schemas.js';

/** Call refused by `policy.rules` (also used for forbidden scopes). */
export const ERR_POLICY_DENIED = -32003;
/** Call held for approval and then denied, expired or cancelled. */
export const ERR_APPROVAL_REJECTED = -32004;
/** Tool output blocked by `policy.outputFilter` (action `block`). */
export const ERR_OUTPUT_BLOCKED = -32005;

/** Error codes produced by the gateway's own policy layer (REST maps them to 403). */
export const POLICY_ERROR_CODES = new Set([ERR_POLICY_DENIED, ERR_APPROVAL_REJECTED, ERR_OUTPUT_BLOCKED, ERR_PLUGIN_REJECTED, ERR_QUOTA_EXCEEDED]);
import { ERR_PLUGIN_REJECTED, PluginError, type PluginCall, type PluginHost } from '../plugins/index.js';
import { ERR_PII_BLOCKED, ERR_RESIDENCY, type ComplianceEngine } from '../policy/compliance.js';
POLICY_ERROR_CODES.add(ERR_RESIDENCY);
POLICY_ERROR_CODES.add(ERR_PII_BLOCKED);
export { ERR_PLUGIN_REJECTED };
import { logger } from '../utils/logger.js';
import { DEFAULT_TIMEOUT_MS, ERR_NOT_CONNECTED, markTransportFailure, requestCancelled, requestTimedOut, transportFailureOf } from '../proxy/index.js';
import type { FailureKind, LoadBalancer } from './balancer.js';
import type { RouteDecision, SmartRouter } from './routing.js';
import type { SecretManager } from '../secrets/index.js';
import type { Federation } from './federation.js';
import type { ToolCache } from './cache.js';
import { CallClock, type StageTimer } from './stages.js';
import { ERR_QUOTA_EXCEEDED, type UsageMeter } from './usage.js';
import { ERR_BUDGET_EXCEEDED, type CostLedger } from '../costs/index.js';
export { ERR_QUOTA_EXCEEDED };
import { NOOP_TRACER, type Tracer } from '../observability/tracing.js';
import { principalAttr, type Telemetry } from '../observability/telemetry.js';
import { ERR_FORBIDDEN as ERR_FORBIDDEN_TARGET } from '../auth/authorizer.js';
import type { ReplayRecorder } from './replay.js';
import { callGeneration, type ConfigGeneration, type GenerationPin } from './generation.js';
import type { GatewayPlugin } from '../plugins/index.js';
import { argsDigest, makeSnapshot, snapshotMismatch, type FinalCallSnapshot } from './final-call.js';
export type { FinalCallSnapshot } from './final-call.js';

export type CallKind = 'tool' | 'resource' | 'prompt';

/** A per-call credential could not be resolved (3.5). */
export const ERR_SECRET_UNAVAILABLE = -32010;
/** A security feature module the call depends on failed; its failure policy is `closed` (13.1). */
export const ERR_MODULE_UNAVAILABLE = -32026;
POLICY_ERROR_CODES.add(ERR_MODULE_UNAVAILABLE);

/**
 * The target a call was authorized for (13.1), frozen by the final authorization: the upstream send refuses a call
 * whose server / name / kind differ from it, so nothing can change the target after the last check.
 */
export type AuthorizedTarget = Readonly<{ serverId: string; name: string; kind: CallKind; principal: string }>;

export interface InvokeContext {
  serverId: string;
  /** Upstream tool / prompt name or resource URI. */
  name: string;
  kind: CallKind;
  /** JSON-RPC method (`tools/call`, `resources/read`, `prompts/get`). */
  method: string;
  /** Tool arguments (tools) or full request params (resources / prompts). */
  params: Record<string, unknown>;
  timeoutMs?: number;
  clientId?: string;
  via: 'rest' | 'mcp';
  /** Set only by authenticated, direct tool ingress. Never from request JSON. */
  directTrustIngress?: true;
  signal?: AbortSignal;
  onProgress?: (u: ProgressUpdate) => void;
  /** Downstream caller (MCP session) for sampling / elicitation / roots passthrough (3.1). */
  caller?: RelayCaller;
  /** Request id of the call this one replays (3.2). */
  replayOf?: string;
  /** Incoming W3C `traceparent` (parent span). */
  traceparent?: string;
  /** Extra `_meta` for the upstream request (3.5: injected credentials; never logged). */
  meta?: Record<string, unknown>;
  /** Set on calls that arrived from a peer gateway: never forwarded again (3.6). */
  fromPeer?: string;
  /**
   * Who the call is made for (11.1). Required: `invoke()` authorizes every call against it before anything else
   * (see auth/authorizer); a call without one is refused.
   */
  principal: Principal;
  /** Set by the invoker (13.1): the target of the last successful authorization. Callers must not set it. */
  authorizedTarget?: AuthorizedTarget;
  /**
   * Set by the invoker (13.1.2) from `principal` — callers must not set it. `clientId` is rewritten to
   * `identity.subject`, so every module (policy, tenancy, quotas, budgets, residency, credentials, caches, audit)
   * sees the same caller: the original one, never the agent that acts for it (see auth/identity).
   */
  identity?: CallIdentity;
  /**
   * Set by the invoker (13.1.3) — callers must not set it: the final security snapshot (principal, upstream server,
   * tool, approved business arguments, credential target). The upstream send refuses a call that differs from it.
   */
  snapshot?: FinalCallSnapshot;
  /** Final execution metadata, written only by the invoker after authorization. */
  execution?: ExecutionContext;
  /** Set by the invoker (13.1.3): argument names the credential injection added, and the server they belong to. */
  injected?: { target: string; arguments: readonly string[] };
  /** 14.8.0: time the HTTP layer spent authenticating this request (ms), for the call trace. */
  authMs?: number;
  /**
   * 15.1.0: the correlation id the client sent with the request (`X-Request-Id` / `X-Correlation-Id`), kept in the
   * call lineage of the operations console. Never used for authorization.
   */
  correlationId?: string;
  /** Set by the invoker (15.1.0) on top-level calls — callers must not set it: lineage values found while the call runs. */
  lineageSink?: LineageSink;
}

/** 15.1.0: lineage values found while a top-level call runs (15.3.0-canary.1: the approval that held it). */
export interface LineageSink {
  cost?: number;
  approval?: { id: string; status?: string; decidedBy?: string };
}

export interface InvokeResult extends ProxyResponse {
  /** `traceparent` of the gateway span (empty when tracing is off). */
  traceparent: string;
  /** Id of the history / audit record of this call. */
  requestId?: string;
}

export interface InvokerDeps {
  runtimeTrust?: RuntimeTrust;
  /** 5.6: running config, handed to call hooks (hooks are skipped without it). */
  config?: () => import('../utils/types.js').GatewayConfig;
  /** 4.3: cost accounting and budgets. */
  costs?: CostLedger;
  /** 13.3.0: reliability telemetry (final route, principal type, denial reasons, failovers, resends). */
  telemetry?: Telemetry;
  proxy: McpProxy;
  /** Captures calls for the replay debugger (3.2). */
  recorder?: ReplayRecorder;
  metrics: MetricsCollector;
  tracer?: () => Tracer;
  requestLog?: () => boolean;
  /** Current `policy` config (rules, approval, output filter). */
  policy?: () => ToolPolicyConfig | undefined;
  /** Queue for `approve` rules; created when absent. */
  approvals?: ApprovalQueue;
  /** Plugin hooks (`onToolCall` before policy, `onResponse` after the output filter). */
  plugins?: PluginHost;
  /** Secret resolution for per-call credential injection (3.5). */
  secrets?: SecretManager;
  /** Config of a server id (for `inject:`). */
  serverConfig?: (id: string) => McpServerConfig | undefined;
  /** Traffic splits (canary / A-B) across servers (3.4). */
  router?: SmartRouter;
  /** Cross-region failover to peer gateways (3.6). */
  federation?: Federation;
  /** PII scanning + data residency (3.7). */
  compliance?: ComplianceEngine;
  /** Routes calls on servers with `replicas:` (load balancing + failover). */
  balancer?: LoadBalancer;
  /** 13.8.0: per-stage latency of the call pipeline (GET /api/v1/metrics?view=stages). */
  stages?: StageTimer;
  /** 14.8.0: receives every top-level call's trace (operations console). Must not throw. */
  onTrace?: (t: import('./ops-console.js').TraceInput) => void;
  /** Tool result cache + in-flight de-duplication (`cache:` config). */
  cache?: ToolCache;
  /** Quotas + metering (`quotas:` config). */
  usage?: UsageMeter;
  /** Tenant ids of a client (for per-tenant quotas and metering). */
  tenantsOf?: (clientId: string | undefined) => string[];
  /**
   * 14.2.0: the acting tenant of a call to `serverId` (+ the sharing grant it uses). Every per-call tenant decision
   * (credentials, budgets, quotas, caches, hooks / policy, residency, audit) uses it — never the first membership.
   */
  tenantFor?: (clientId: string | undefined, serverId: string) => { tenant?: string; grant?: string };
  /** 11.1: server tool filter, enforced by the central authorizer for every caller. */
  exposed?: (serverId: string, tool: string) => boolean;
  /** 13.1: runtime / load failure of a feature module in this gateway's kernel (failure policies). */
  moduleFailure?: FailureLookup;
  /** 13.1.1: server ids connected by a hot reload that has not committed yet — never sent a call. */
  staged?: (serverId: string) => boolean;
  /**
   * 13.2.0: pins the current config generation for one call. Every config read of the call (the `config`, `policy`,
   * `tenantsOf`, `serverConfig`, `exposed`, `serverKey`, `pluginList` deps) resolves in the pinned generation while
   * the call runs — the gateway's closures read `callGeneration`.
   */
  generations?: { acquire(generation?: ConfigGeneration): GenerationPin };
  /** 13.2.0: identity of a server's config in the pinned generation (selects the upstream session of that config). */
  serverKey?: (serverId: string) => string | undefined;
  /** 13.2.0: plugin instances of the pinned generation (default: the host's active ones). */
  pluginList?: () => readonly GatewayPlugin[];
  /** 15.3.0-canary.0: the tool-list entry of a server's tool (schemas for `policy.toolSchemas`). */
  toolInfo?: (serverId: string, tool: string) => ToolInfo | undefined;
}

/** A routing-split decision made once per call and authorized before any cache lookup (13.1.1). */
interface PreRoute {
  route: RouteDecision;
  /** The call moved to `route.server`, with the frozen authorized target of the final authorization. */
  ctx: InvokeContext;
}

/** Why the final authorization refused a call (13.1). */
interface FinalDenial {
  code: number;
  message: string;
  data: Record<string, unknown>;
}

/** What the target-dependent and argument-dependent checks saw before the final authorization (13.1.3). */
interface CheckedState {
  /** Digest of the arguments the tool policy evaluated. */
  policyDigest?: string;
  /** The policy asked for an approval hold: held on the FINAL arguments in the final authorization. */
  approvalPending?: boolean;
  /** Guard hooks: target and argument digest each one approved. */
  guards?: Map<string, { serverId: string; digest: string }>;
  /** Hooks that rewrote the arguments after the policy check. */
  argsChangedBy?: string[];
}

/** Rounds of re-checking when guard hooks keep rewriting the arguments of each other (13.1.3). */
const MAX_FINAL_ROUNDS = 3;

export class ToolInvoker {
  readonly approvals: ApprovalQueue;
  private filter?: { config: unknown; filter: OutputFilter };
  /**
   * 15.3.0-canary.0: `policy.toolSchemas` (output validation, schema pins) and its counters — loaded on first use
   * (13.3.0 cold-start rule: a gateway without `policy.toolSchemas` never evaluates the governor or the validator).
   */
  private toolSchemaGov?: Promise<ToolSchemaGovernor>;
  private toolSchemaReady = false;
  /** Prompt-injection findings since start (per pattern). */
  readonly filterFindings = new Map<string, number>();
  /** Calls refused by the central authorizer since start (11.1). */
  authzDenials = 0;
  /** Rerouted calls refused by the final authorization since start (13.1). */
  rerouteDenials = 0;
  /** Calls refused because a `closed` feature module failed (13.1). */
  moduleFailureDenials = 0;
  /** Calls answered while a `degrade` feature module was failed (13.1). */
  degradedCalls = 0;

  /** Whether the `policy.toolSchemas` governor has been loaded (15.3.0-canary.0). */
  get toolSchemasLoaded(): boolean {
    return this.toolSchemaReady;
  }

  /** The `policy.toolSchemas` governor, imported and created once on first use (15.3.0-canary.0). */
  loadToolSchemas(): Promise<ToolSchemaGovernor> {
    this.toolSchemaGov ??= import('../policy/tool-schemas.js').then((m) => {
      this.toolSchemaReady = true;
      return new m.ToolSchemaGovernor();
    });
    return this.toolSchemaGov;
  }

  constructor(private readonly deps: InvokerDeps) {
    this.approvals = deps.approvals ?? new ApprovalQueue(deps.policy?.()?.approval);
  }

  /** Re-read `policy.approval` settings (hot reload). */
  refreshPolicy(): void {
    this.approvals.configure(this.deps.policy?.()?.approval);
  }

  private outputFilter(): OutputFilter | undefined {
    const cfg = this.deps.policy?.()?.outputFilter;
    if (!cfg || cfg.enabled === false) return undefined;
    if (this.filter?.config !== cfg) this.filter = { config: cfg, filter: new OutputFilter(cfg) };
    return this.filter.filter;
  }

  /** 13.3.0: a principal id as it may appear on a span (observability.principal). */
  private pid(id: string | undefined): string | undefined {
    if (id === undefined) return undefined;
    return this.deps.telemetry ? this.deps.telemetry.principalAttribute(id) : principalAttr(id);
  }

  /** 14.2.0: acting tenant of the call (see deps.tenantFor); legacy first membership when not wired. */
  private tenantOf(ctx: { clientId?: string; serverId: string }): string | undefined {
    return this.deps.tenantFor ? this.deps.tenantFor(ctx.clientId, ctx.serverId).tenant : this.deps.tenantsOf?.(ctx.clientId)?.[0];
  }

  /** 14.2.0: tenants a call is charged to / limited by — the acting tenant only (no cross-tenant spend). */
  private tenantList(ctx: { clientId?: string; serverId: string }): string[] {
    const t = this.tenantOf(ctx);
    return t ? [t] : [];
  }

  /** 14.2.0: tenant fields of the audit record. */
  private tenantAudit(ctx: { clientId?: string; serverId: string }): { tenant?: string; tenantGrant?: string } {
    const r = this.deps.tenantFor ? this.deps.tenantFor(ctx.clientId, ctx.serverId) : { tenant: this.tenantOf(ctx) };
    return { ...(r.tenant ? { tenant: r.tenant } : {}), ...(r.grant ? { tenantGrant: r.grant } : {}) };
  }

  /** Delegation / origin fields of the audit record (13.1.2): absent for plain direct calls. */
  private auditOf(ctx: InvokeContext): { actor?: string; chain?: string[] } {
    const id = ctx.identity;
    if (!id || (!id.actors.length && !id.origin)) return {};
    return { actor: actorOf(id), chain: id.origin ? [...id.chain, id.origin] : id.chain };
  }

  private executionCandidate(ctx: InvokeContext): ExecutionContext {
    return { target: { serverId: ctx.serverId, name: ctx.name, kind: ctx.kind, principal: ctx.principal?.id },
      subject: ctx.identity?.subject, tenant: this.tenantOf(ctx), delegation: ctx.identity?.actors ?? [],
      generation: callGeneration.getStore()?.id };
  }

  private runtimeTrustDecision(ctx: InvokeContext) {
    if (ctx.kind !== 'tool' || !this.deps.runtimeTrust) return undefined;
    return this.deps.runtimeTrust.refuse(ctx.principal.id, this.tenantOf(ctx), ctx.directTrustIngress === true &&
      ctx.principal.kind === 'client' && !ctx.principal.delegation?.length && !ctx.fromPeer && !ctx.replayOf);
  }

  /** Refuse a call without contacting the upstream server (still recorded). */
  private refuse(ctx: InvokeContext, code: number, message: string, data: Record<string, unknown>, span: ReturnType<Tracer['startSpan']>): InvokeResult {
    this.deps.telemetry?.deny(decisionOf(data) ?? 'refused');
    span.setAttribute('mcp.policy.deny_reason', decisionOf(data) ?? 'refused');
    const rec = this.deps.metrics.record({
      serverId: ctx.serverId,
      toolName: ctx.name,
      durationMs: 0,
      success: false,
      errorMessage: message,
      clientId: ctx.clientId,
      via: ctx.via,
      errorCode: code,
      decision: decisionOf(data) ?? 'refused',
      ...this.auditOf(ctx),
      ...this.tenantAudit(ctx),
    });
    if (decisionOf(data) === 'cross-tenant') logger.warn(`audit: cross-tenant ${ctx.name} -> ${ctx.serverId} refused for ${ctx.clientId ?? 'anonymous'} (owner ${String((data as { owner?: unknown }).owner ?? '?')})`);
    if (this.deps.requestLog?.() !== false) logger.info(`${ctx.name} → ${ctx.serverId} refused (${decisionOf(data) ?? 'refused'}): ${message}`);
    const hookCfg = ctx.kind === 'tool' ? this.deps.config?.() : undefined;
    if (hookCfg) {
      // 13.4.0: refused hooks get the same identity context as before / after hooks (subject + principal)
      const call: HookCall = { serverId: ctx.serverId, tool: ctx.name, clientId: ctx.clientId, tenant: this.tenantOf(ctx), args: ctx.params, principal: ctx.principal };
      for (const h of callHookPlan(hookCfg, this.deps.moduleFailure).hooks) {
        try {
          h.refused?.(call, { code, message, data }, hookCfg);
        } catch (err) {
          logger.warn(`call hook ${h.id} (refused) failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    span.setAttribute('mcp.policy.decision', String(data.decision ?? 'deny'));
    span.setError(message);
    span.end();
    return { success: false, durationMs: 0, error: { code, message, data }, traceparent: span.traceparent(), requestId: rec.id };
  }

  /** Policy rules + approval hold. Returns a refusal, or undefined to proceed. */
  private async checkPolicy(ctx: InvokeContext, span: ReturnType<Tracer['startSpan']>, defer?: { pending: boolean }): Promise<InvokeResult | undefined> {
    const d = await this.policyDenial(ctx, span, { deferApproval: defer });
    return d ? this.refuse(ctx, d.code, d.message, d.data, span) : undefined;
  }

  /** Policy rules + approval hold for `ctx`'s target (undefined = allowed). */
  private async policyDenial(ctx: InvokeContext, span: ReturnType<Tracer['startSpan']>, opts: { deferApproval?: { pending: boolean } } = {}): Promise<FinalDenial | undefined> {
    const policy = this.deps.policy?.();
    if (!policy || ctx.kind !== 'tool') return undefined;
    let decision: import('../policy/tool-policy.js').PolicyDecision = evaluatePolicy(policy, { clientId: ctx.clientId, serverId: ctx.serverId, tool: ctx.name, args: ctx.params });
    // 13.1.2: rules naming an actor of a delegated call (agent:<id>) may restrict it further, never widen it.
    const actors = ctx.identity?.actors ?? [];
    if (actors.length && decision.effect !== 'deny') {
      const a = evaluateActorPolicy(policy, actors, { clientId: ctx.clientId, serverId: ctx.serverId, tool: ctx.name, args: ctx.params });
      if (a && (a.effect === 'deny' || decision.effect === 'allow')) decision = { effect: a.effect, rule: a.rule, message: a.message ?? (a.effect === 'deny' ? `Tool call denied by policy (rule ${a.rule}, actor ${a.actor})` : undefined) };
    }
    if (decision.effect === 'allow') return undefined;
    if (decision.effect === 'deny') {
      const message = decision.message ?? `Tool call denied by policy${decision.rule ? ` (rule ${decision.rule})` : ''}`;
      return { code: ERR_POLICY_DENIED, message, data: { decision: 'deny', rule: decision.rule } };
    }
    // 13.1.3: the hold is placed in the final authorization, on the arguments the upstream will receive.
    if (opts.deferApproval) {
      opts.deferApproval.pending = true;
      return undefined;
    }
    logger.info(`${ctx.name} → ${ctx.serverId} held for approval (rule ${decision.rule ?? 'default'})`);
    const sink = ctx.lineageSink;
    const status = await this.approvals.request(
      { clientId: ctx.clientId, serverId: ctx.serverId, tool: ctx.name, args: ctx.params, rule: decision.rule, message: decision.message, via: ctx.via, ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}) },
      ctx.signal,
      // 15.3.0-canary.1: approval ↔ lineage link (the last hold of a call wins, e.g. a re-check after a rewrite)
      sink ? (req) => void (sink.approval = { id: req.id }) : undefined,
    );
    if (sink?.approval) {
      const a = this.approvals.get(sink.approval.id);
      sink.approval = { id: sink.approval.id, status, ...(a?.decidedBy ? { decidedBy: a.decidedBy } : {}) };
    }
    span.setAttribute('mcp.approval.status', status);
    if (status === 'approved') return undefined;
    const message =
      status === 'expired'
        ? 'Tool call was not approved in time'
        : status === 'cancelled'
          ? 'Tool call was cancelled while waiting for approval'
          : 'Tool call was denied by an operator';
    return { code: ERR_APPROVAL_REJECTED, message, data: { decision: 'approve', approval: status, rule: decision.rule } };
  }

  /** Data-residency check of `ctx`'s target (undefined = allowed). */
  private residencyDenial(ctx: InvokeContext): FinalDenial | undefined {
    const comp = this.deps.compliance;
    if (!comp || ctx.kind !== 'tool' || ctx.fromPeer) return undefined;
    const tenant = this.tenantOf(ctx);
    const region = this.deps.serverConfig?.(ctx.serverId)?.region;
    if (comp.residencyAllows(tenant, region)) return undefined;
    comp.noteResidencyBlock();
    const message = `Data residency: ${tenant ? `tenant "${tenant}"` : 'this client'} may not send data to region ${region ?? '(unknown)'}`;
    return { code: ERR_RESIDENCY, message, data: { decision: 'residency', region: region ?? null, allowed: comp.regionsFor(tenant) } };
  }

  /**
   * Final authorization (13.1), immediately before the upstream is contacted, against the FINAL target. The central
   * authorizer (client / tenant / delegation scope ∩ server tool exposure) always runs again. When the target differs
   * from the one last authorized — a call hook (rollouts, blue/green, self-healing, budget downgrade) or a routing
   * split rerouted it — the whole target-dependent decision runs again for the new target: tool policy rules (incl.
   * approval holds), data residency, and the `before` hooks of security guard modules that did not see the final
   * target (DLP, agent identity, confidential computing, policy engine, privacy, sanitize, approval flows). Any
   * refusal of a changed target is a reroute denial (audited, counted). On success the target is frozen into
   * `ctx.authorizedTarget`.
   */
  private async finalAuthorization(
    ctx: InvokeContext,
    span: ReturnType<Tracer['startSpan']>,
    reroute: { by: string[]; guardsSeen?: Map<string, { serverId: string; digest: string }>; plan?: CallHookPlan; checked?: CheckedState },
  ): Promise<{ ctx: InvokeContext } | { denial: FinalDenial }> {
    const prev = ctx.authorizedTarget;
    const changed = !prev || prev.serverId !== ctx.serverId || prev.name !== ctx.name || prev.kind !== ctx.kind;
    const checked = reroute.checked;
    // 13.1.3: arguments rewritten after the policy check (by a call hook) are checked again, also without a reroute.
    const argsChanged = ctx.kind === 'tool' && !!checked && checked.policyDigest !== undefined && checked.policyDigest !== argsDigest(ctx.params);
    const changedBy = argsChanged ? (checked?.argsChangedBy ?? []) : [];
    const wrap = (d: FinalDenial): FinalDenial => {
      const withArgs = changedBy.length ? { ...d, data: { ...d.data, argsChangedBy: changedBy } } : d;
      if (!changed) {
        if (argsChanged) logger.warn(`audit: ${ctx.name} -> ${ctx.serverId} refused for ${ctx.principal?.id} after its arguments were rewritten by ${changedBy.join(', ') || 'a call hook'}: ${d.message}`);
        return withArgs;
      }
      this.rerouteDenials++;
      const from = prev?.serverId ?? '(unauthorized)';
      logger.warn(`audit: rerouted call ${ctx.name} ${from} -> ${ctx.serverId} (by ${reroute.by.join(', ') || 'unknown'}) refused for ${ctx.principal?.id}: ${d.message}`);
      span.setAttribute('mcp.reroute.denied', `${from}->${ctx.serverId}`);
      return {
        code: d.code,
        message: `Rerouted call refused: ${d.message} (route "${from}" -> "${ctx.serverId}" by ${reroute.by.join(', ') || 'unknown'})`,
        data: { ...withArgs.data, decision: 'reroute-denied', reason: d.data.reason ?? d.data.decision ?? null, from, to: ctx.serverId, reroutedBy: reroute.by, chain: principalChain(ctx.principal) },
      };
    };
    const denied = authorize(ctx.principal, { serverId: ctx.serverId, name: ctx.name, kind: ctx.kind }, { exposed: this.deps.exposed });
    if (denied) {
      this.authzDenials++;
      return { denial: wrap({ code: denied.code, message: denied.message, data: { ...denied.data, chain: principalChain(ctx.principal) } }) };
    }
    if (ctx.kind === 'tool' && (changed || argsChanged || checked?.approvalPending)) {
      const cfgNow = this.deps.config?.();
      const plan = cfgNow ? (reroute.plan ?? callHookPlan(cfgNow, this.deps.moduleFailure)) : undefined;
      if (changed && plan) {
        // 13.1.1: a failed `closed` module that governs the NEW target refuses the moved call.
        const closed = closedFor(plan, { serverId: ctx.serverId, tool: ctx.name, clientId: ctx.clientId, tenant: this.tenantOf(ctx), principal: ctx.principal });
        if (closed.length) {
          this.moduleFailureDenials++;
          const ids = closed.map((m) => m.id);
          logger.error(`audit: ${ctx.name} -> ${ctx.serverId} refused for ${ctx.principal.id}: feature module(s) ${ids.join(', ')} failed (failure policy closed): ${closed.map((m) => m.error).join('; ')}`);
          return { denial: wrap({ code: ERR_MODULE_UNAVAILABLE, message: `Security module unavailable: ${ids.join(', ')} failed and its failure policy is closed; the call was refused`, data: { decision: 'module-failed', failurePolicy: 'closed', modules: ids } }) };
        }
      }
      if (changed) {
        const res = this.residencyDenial(ctx);
        if (res) return { denial: wrap(res) };
      }
      // Policy (deny rules) and the security guard hooks, until the arguments are stable: a guard that rewrites the
      // arguments (DLP redaction) makes the policy and the other guards look at the new ones.
      const approval = { pending: false };
      const seen = new Map(reroute.guardsSeen ?? []);
      let policyDigest: string | undefined = changed ? undefined : checked?.policyDigest;
      for (let round = 0; ; round++) {
        const digest = argsDigest(ctx.params);
        if (policyDigest !== digest) {
          approval.pending = false;
          const pol = await this.policyDenial(ctx, span, { deferApproval: approval });
          if (pol) return { denial: wrap(pol) };
          policyDigest = digest;
        } else if (round === 0 && checked?.approvalPending) approval.pending = true;
        let rewritten = false;
        if (cfgNow && plan) {
          const call: HookCall = { serverId: ctx.serverId, tool: ctx.name, clientId: ctx.clientId, tenant: this.tenantOf(ctx), args: ctx.params, principal: ctx.principal };
          for (const h of plan.hooks) {
            if (!h.before || !isGuardHook(h.id)) continue;
            const s = seen.get(h.id);
            if (s && s.serverId === ctx.serverId && s.digest === argsDigest(ctx.params)) continue;
            let out: Awaited<ReturnType<NonNullable<CallHook['before']>>>;
            try {
              out = await h.before(call, cfgNow);
            } catch (err) {
              return { denial: wrap({ code: ERR_MODULE_UNAVAILABLE, message: `security module ${h.id} failed: ${err instanceof Error ? err.message : String(err)}`, data: { decision: 'module-failed', module: h.id } }) };
            }
            if (out?.refuse) return { denial: wrap({ code: out.refuse.code, message: out.refuse.message, data: { decision: h.id, ...(out.refuse.data ?? {}) } }) };
            if (out?.serverId && out.serverId !== ctx.serverId) {
              // A guard may not move the call again: the target it was asked about is the one that gets the call.
              return { denial: wrap({ code: ERR_FORBIDDEN_TARGET, message: `security module ${h.id} tried to reroute the call during final authorization`, data: { decision: 'reroute-loop', module: h.id } }) };
            }
            if (out?.args && argsDigest(out.args) !== argsDigest(ctx.params)) {
              call.args = out.args;
              ctx = { ...ctx, params: out.args };
              rewritten = true;
            }
            seen.set(h.id, { serverId: ctx.serverId, digest: argsDigest(ctx.params) });
          }
        }
        if (!rewritten && policyDigest === argsDigest(ctx.params)) break;
        if (round + 1 >= MAX_FINAL_ROUNDS) {
          return { denial: wrap({ code: ERR_FORBIDDEN_TARGET, message: 'Call arguments did not settle: security modules kept rewriting them during final authorization', data: { decision: 'args-unstable' } }) };
        }
      }
      // 13.1.3: approval holds are placed last, on the final target and the final arguments.
      if (approval.pending) {
        const held = await this.policyDenial(ctx, span);
        if (held) return { denial: wrap(held) };
      }
      if (prev && changed) logger.info(`audit: call ${ctx.name} rerouted ${prev.serverId} -> ${ctx.serverId} (by ${reroute.by.join(', ') || 'unknown'}) re-authorized for ${ctx.principal?.id}`);
      if (argsChanged) logger.info(`audit: call ${ctx.name} -> ${ctx.serverId} re-checked for ${ctx.principal?.id} after its arguments were rewritten by ${changedBy.join(', ') || 'a call hook'}`);
    }
    const authorizedTarget: AuthorizedTarget = Object.freeze({ serverId: ctx.serverId, name: ctx.name, kind: ctx.kind, principal: ctx.principal.id });
    return { ctx: { ...ctx, authorizedTarget } };
  }

  private tracer(): Tracer {
    return this.deps.tracer?.() ?? NOOP_TRACER;
  }

  async invoke(ctx: InvokeContext): Promise<InvokeResult> {
    // 13.2.0: one config generation per call — pinned here, released when the call (and its plugin / hook `after`
    // steps) is done. A call that is already running in a generation (a nested feature call) keeps it.
    const running = callGeneration.getStore();
    // 13.8.0: stage timings of top-level calls only (a nested feature call is part of its parent's stages)
    const clock = new CallClock(running ? undefined : this.deps.stages);
    const pin = running ? undefined : this.deps.generations?.acquire();
    // 15.1.0: lineage values that only appear while the call runs (its cost) — top-level calls only, like the trace
    const sink: LineageSink | undefined = running || !this.deps.onTrace ? undefined : {};
    if (sink) ctx = { ...ctx, lineageSink: sink };
    let out: InvokeResult | undefined;
    try {
      if (!pin) return (out = await this.invokePinned(ctx, clock));
      return (out = await callGeneration.run(pin.generation, () => this.invokePinned(ctx, clock)));
    } finally {
      pin?.release();
      // 15.3.0-canary.1: the approval that held this call points at its history / lineage record
      if (sink?.approval && out?.requestId) this.approvals.link(sink.approval.id, out.requestId);
      // 14.8.0: the call trace of the operations console (top-level calls only, like the stage timings)
      if (!running && out?.requestId && this.deps.onTrace) {
        const v = clock.view();
        try {
          this.deps.onTrace({
            requestId: out.requestId,
            serverId: ctx.serverId,
            tool: ctx.name,
            kind: ctx.kind,
            via: ctx.via,
            clientId: identityOf(ctx.principal, ctx.clientId).subject,
            traceparent: out.traceparent,
            success: out.success,
            durationMs: out.durationMs,
            errorCode: out.error?.code,
            errorMessage: out.error?.message,
            data: out.error?.data && typeof out.error.data === 'object' ? (out.error.data as Record<string, unknown>) : undefined,
            stages: v.stages,
            notes: clock.notes,
            totalMs: v.totalMs + (ctx.authMs ?? 0),
            authMs: ctx.authMs,
            // 15.1.0: lineage
            ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
            tenant: this.tenantOf({ clientId: identityOf(ctx.principal, ctx.clientId).subject, serverId: ctx.serverId }),
            ...(pin ? { generation: pin.generation.id } : {}),
            chain: principalChain(ctx.principal),
            ...(sink?.cost !== undefined ? { cost: sink.cost } : {}),
            ...(sink?.approval ? { approval: { ...sink.approval } } : {}),
          });
        } catch {
          /* tracing never fails a call */
        }
      }
      clock.flush();
    }
  }

  /** Plugins of the call's generation (13.2.0). */
  private pluginSet(): readonly GatewayPlugin[] | undefined {
    if (!this.deps.plugins) return undefined;
    const list = this.deps.pluginList?.() ?? this.deps.plugins.list();
    return list.length ? list : undefined;
  }

  private async invokePinned(ctx: InvokeContext, clock: CallClock): Promise<InvokeResult> {
    // 13.1.2: one identity context. The principal is authoritative: `clientId` becomes the call's subject (the original
    // caller of a delegated call); a different label from the call site is kept only as the audit origin.
    const identity = identityOf(ctx.principal, ctx.clientId);
    ctx = { ...ctx, clientId: identity.subject, identity };
    const span = this.tracer().startSpan(`mcp.${ctx.method} ${ctx.name}`, {
      parent: ctx.traceparent,
      kind: 'server',
      attributes: {
        'mcp.method': ctx.method,
        'mcp.server.id': ctx.serverId,
        [ctx.kind === 'tool' ? 'mcp.tool.name' : ctx.kind === 'prompt' ? 'mcp.prompt.name' : 'mcp.resource.uri']: ctx.name,
        'mcp.via': ctx.via,
        // 13.3.0: the effective principal as a keyed hash by default (observability.principal), never raw PII
        'mcp.client.id': this.pid(ctx.clientId),
        'mcp.principal.subject': this.pid(identity.subject),
        'mcp.principal.type': principalType(identity),
      },
    });
    this.deps.telemetry?.principal(principalType(identity));
    // 11.1: the single, non-bypassable authorization decision point (fail-closed without a principal).
    clock.mark();
    const denied = authorize(ctx.principal, { serverId: ctx.serverId, name: ctx.name, kind: ctx.kind }, { exposed: this.deps.exposed });
    clock.lap('authz');
    if (denied) {
      this.authzDenials++;
      return this.refuse(ctx, denied.code, denied.message, { ...denied.data, chain: principalChain(ctx.principal) }, span);
    }
    const trustDenied = this.runtimeTrustDecision(ctx);
    if (trustDenied) return this.refuse(ctx, ERR_POLICY_DENIED, 'Runtime trust refused the tool call', { decision: trustDenied }, span);
    if (ctx.principal.delegation?.length) span.setAttribute('mcp.principal.chain', principalChain(ctx.principal).map((p) => this.pid(p) ?? '-').join(' > '));
    const actor = actorOf(identity);
    if (actor) {
      span.setAttribute('mcp.actor', this.pid(actor));
      span.setAttribute('mcp.principal.actor', this.pid(actor));
    }
    ctx = { ...ctx, authorizedTarget: Object.freeze({ serverId: ctx.serverId, name: ctx.name, kind: ctx.kind, principal: ctx.principal.id }) };
    const pluginSet = this.pluginSet();
    const plugins = pluginSet ? this.deps.plugins : undefined;
    const call: PluginCall | undefined = plugins
      ? { serverId: ctx.serverId, name: ctx.name, kind: ctx.kind, method: ctx.method, arguments: ctx.params, clientId: ctx.clientId, tenant: this.tenantOf(ctx), via: ctx.via, state: new Map() }
      : undefined;
    if (plugins && call) {
      try {
        const pre = await plugins.beforeCall(call, pluginSet);
        if (pre && 'deny' in pre) {
          return this.refuse(ctx, ERR_PLUGIN_REJECTED, pre.deny, { decision: 'deny', plugin: pre.plugin }, span);
        }
        if (pre && 'respond' in pre) {
          const reason = this.runtimeTrustDecision(ctx);
          if (reason) return this.refuse(ctx, ERR_POLICY_DENIED, 'Runtime trust refused the tool call', { decision: reason }, span);
          span.setAttribute('mcp.plugin.respond', pre.plugin);
          return this.finish(ctx, call, { success: true, durationMs: 0, result: pre.respond }, span);
        }
      } catch (err) {
        const plugin = err instanceof PluginError ? err.plugin : undefined;
        return this.refuse(ctx, ERR_PLUGIN_REJECTED, err instanceof Error ? err.message : String(err), { decision: 'error', plugin }, span);
      }
      ctx = { ...ctx, params: call.arguments };
    }
    const approvalHold = { pending: false };
    const refused = await this.checkPolicy(ctx, span, approvalHold);
    if (refused) return refused;
    const checked: CheckedState = { policyDigest: ctx.kind === 'tool' ? argsDigest(ctx.params) : undefined, approvalPending: approvalHold.pending, argsChangedBy: [] };
    const residency = this.residencyDenial(ctx);
    clock.lap('policy');
    if (residency) return this.refuse(ctx, residency.code, residency.message, residency.data, span);
    // 5.6: feature call hooks (before).
    const hookCfg = this.deps.config?.();
    // 13.1.1: one routing-split decision per (call, server), shared by cache keys, the final authorization and the send.
    const routes = new Map<string, RouteDecision | null>();
    const routeOf = (serverId: string): RouteDecision | undefined => {
      const router = ctx.kind === 'tool' ? this.deps.router : undefined;
      if (!router) return undefined;
      if (!routes.has(serverId)) routes.set(serverId, router.route(serverId, ctx.name, ctx.clientId) ?? null);
      return routes.get(serverId) ?? undefined;
    };
    const hookCall = (): HookCall => ({ serverId: ctx.serverId, tool: ctx.name, clientId: ctx.clientId, tenant: this.tenantOf(ctx), args: ctx.params, principal: ctx.principal, routedTo: () => routeOf(ctx.serverId)?.server ?? ctx.serverId });
    let preset: ProxyResponse | undefined;
    const plan = hookCfg && ctx.kind === 'tool' ? callHookPlan(hookCfg, this.deps.moduleFailure) : undefined;
    const rerouteBy: string[] = [];
    const guardsSeen = new Map<string, { serverId: string; digest: string }>();
    if (hookCfg && plan) {
      // 13.1: a failed security module never fails open. 13.1.1: only the calls in its failure scope are refused
      // (a module whose scope cannot be determined governs every call).
      const closed = closedFor(plan, { serverId: ctx.serverId, tool: ctx.name, clientId: ctx.clientId, tenant: this.tenantOf(ctx), principal: ctx.principal });
      if (closed.length) {
        this.moduleFailureDenials++;
        const ids = closed.map((m) => m.id);
        logger.error(`audit: ${ctx.name} -> ${ctx.serverId} refused for ${ctx.principal.id}: feature module(s) ${ids.join(', ')} failed (failure policy closed): ${closed.map((m) => m.error).join('; ')}`);
        return this.refuse(ctx, ERR_MODULE_UNAVAILABLE, `Security module unavailable: ${ids.join(', ')} failed and its failure policy is closed; the call was refused`, { decision: 'module-failed', failurePolicy: 'closed', modules: ids }, span);
      }
      for (const h of plan.hooks) {
        if (!h.before) continue;
        const out = await h.before(hookCall(), hookCfg);
        if (out?.refuse) return this.refuse(ctx, out.refuse.code, out.refuse.message, { decision: h.id, ...(out.refuse.data ?? {}) }, span);
        if (out?.args && argsDigest(out.args) !== argsDigest(ctx.params)) {
          ctx = { ...ctx, params: out.args };
          checked.argsChangedBy!.push(h.id);
          span.setAttribute('mcp.args.rewritten_by', checked.argsChangedBy!.join(','));
        }
        // What this hook approved: the target and the arguments as it left them.
        guardsSeen.set(h.id, { serverId: ctx.serverId, digest: argsDigest(ctx.params) });
        if (out?.serverId && out.serverId !== ctx.serverId) {
          span.setAttribute('mcp.rerouted', `${ctx.serverId}->${out.serverId}`);
          rerouteBy.push(h.id);
          ctx = { ...ctx, serverId: out.serverId };
        }
        if (out?.respond) {
          preset = out.respond;
          span.setAttribute('mcp.hook_response', h.id);
          break;
        }
      }
    }
    clock.lap('hooks');
    // 13.1: mandatory final authorization against the final target (re-runs the target checks after a reroute).
    const fin = await this.finalAuthorization(ctx, span, { by: rerouteBy, guardsSeen, plan, checked });
    if ('denial' in fin) return this.refuse(ctx, fin.denial.code, fin.denial.message, fin.denial.data, span);
    ctx = fin.ctx;
    // 13.1.1: a routing split that moves the call is decided and authorized BEFORE any cache lookup, so a cached answer
    // is never served for a target the caller was not authorized on, and split targets never share cache entries.
    let pre: PreRoute | undefined;
    const route = routeOf(ctx.serverId);
    if (route) {
      span.setAttribute('mcp.route.split', route.split);
      span.setAttribute('mcp.route.variant', route.variant);
      if (route.server !== ctx.serverId) {
        const moved = await this.finalAuthorization({ ...ctx, serverId: route.server }, span, { by: [`routing:${route.split}`] });
        if ('denial' in moved) {
          this.deps.router!.report(route, false, 0);
          return this.refuse(ctx, moved.denial.code, moved.denial.message, moved.denial.data, span);
        }
        pre = { route, ctx: moved.ctx };
      } else pre = { route, ctx };
    }
    // 13.1.3: the final security snapshot — what the upstream may receive, compared again at the send.
    const sendCtx = pre?.ctx ?? ctx;
    const finalTrust = this.runtimeTrustDecision(sendCtx);
    if (finalTrust) return this.refuse(sendCtx, ERR_POLICY_DENIED, 'Runtime trust refused the tool call', { decision: finalTrust }, span);
    const generation = callGeneration.getStore()?.id;
    const snapshot = makeSnapshot({ principal: ctx.principal.id, subject: identity.subject, actors: identity.actors, serverId: sendCtx.serverId, requestedServer: ctx.serverId, tool: sendCtx.name, kind: sendCtx.kind, args: sendCtx.params, ...(generation !== undefined ? { generation } : {}) });
    if (generation !== undefined) span.setAttribute('mcp.config.generation', generation);
    const execution = executionContext(this.executionCandidate(sendCtx));
    if (pre) pre = { route: pre.route, ctx: { ...pre.ctx, snapshot, execution } };
    else ctx = { ...ctx, snapshot, execution };
    span.setAttribute('mcp.final.server', snapshot.serverId);
    clock.note('route', snapshot.serverId === ctx.serverId ? snapshot.serverId : `${ctx.serverId} → ${snapshot.serverId}${pre ? ` (split ${pre.route.split})` : ''}`);
    clock.lap('routing');
    const usage = this.deps.usage;
    if (usage && ctx.kind === 'tool') {
      const over = usage.take({ clientId: ctx.clientId, tenants: this.tenantList(ctx), serverId: ctx.serverId, tool: ctx.name });
      if (over) {
        const message = `Quota "${over.rule}" exceeded for ${over.subject} (${over.limit} per period)`;
        return this.refuse(ctx, ERR_QUOTA_EXCEEDED, message, { decision: 'quota', quota: over.rule, limit: over.limit, resetsAt: new Date(over.resetsAt).toISOString() }, span);
      }
    }
    const costs = this.deps.costs;
    if (costs && ctx.kind === 'tool') {
      const over = costs.blocked(ctx.clientId, this.tenantList(ctx), ctx.serverId, ctx.name);
      if (over) {
        const message = `Budget "${over.budget}" exhausted for ${over.subject} (${over.spent} of ${over.limit}); resets ${over.resetsAt}`;
        return this.refuse(ctx, ERR_BUDGET_EXCEEDED, message, { decision: 'budget', budget: over.budget, limit: over.limit, spent: over.spent, resetsAt: over.resetsAt }, span);
      }
    }
    // 15.3.0-canary.0: schema pin — refused before the upstream call when the tool's schema drifted.
    const schemaCfg = ctx.kind === 'tool' ? this.deps.policy?.()?.toolSchemas : undefined;
    const schemaGov = schemaCfg ? await this.loadToolSchemas() : undefined;
    if (schemaGov && schemaCfg?.pins) {
      const drift = schemaGov.checkPin(schemaCfg, snapshot.serverId, snapshot.tool, this.deps.toolInfo?.(snapshot.serverId, snapshot.tool));
      if (drift) {
        span.setAttribute('mcp.tool_schema.drift', drift.key);
        const message = `Tool ${drift.key} no longer matches its pinned schema (pinned ${drift.expected.slice(0, 12)}…, now ${drift.actual ? `${drift.actual.slice(0, 12)}…` : 'not listed'})`;
        if (drift.block) return this.refuse(ctx, ERR_POLICY_DENIED, message, { decision: 'schema-drift', tool: drift.key, pinned: drift.expected, current: drift.actual }, span);
        logger.warn(`audit: ${message} — let through (policy.toolSchemas.onDrift: audit)`);
      }
    }
    clock.lap('policy');
    let result: ProxyResponse;
    try {
      const trustAtExecution = this.runtimeTrustDecision(pre?.ctx ?? ctx);
      if (trustAtExecution) return this.refuse(pre?.ctx ?? ctx, ERR_POLICY_DENIED, 'Runtime trust refused the tool call', { decision: trustAtExecution }, span);
      const cache = ctx.kind === 'tool' && !this.deps.runtimeTrust ? this.deps.cache : undefined;
      if (preset) {
        result = preset;
      } else if (cache) {
        let upMs = -1;
        const timedUpstream = async (signal?: AbortSignal) => {
          const pinned = callGeneration.getStore();
          const shared = signal !== ctx.signal;
          const lease = shared && pinned ? this.deps.generations?.acquire(pinned) : undefined;
          const u0 = performance.now();
          try {
            if (!shared) return await this.callUpstream(ctx, span, pre);
            const onProgress = ctx.onProgress && ((update: ProgressUpdate) => {
              if (!ctx.signal?.aborted) ctx.onProgress?.(update);
            });
            const upstream = { ...ctx, signal, onProgress };
            const routed = pre && { ...pre, ctx: { ...pre.ctx, signal, onProgress } };
            return await this.callUpstream(upstream, span, routed);
          } finally {
            lease?.release();
            upMs = performance.now() - u0;
          }
        };
        const c0 = performance.now();
        const out = await cache.run({
          generation,
          serverId: ctx.serverId,
          target: pre?.ctx.serverId,
          tool: ctx.name,
          args: pre?.ctx.params ?? ctx.params,
          clientId: ctx.clientId,
          tenant: this.tenantOf(ctx),
          principal: {
            kind: ctx.principal.kind,
            actors: ctx.identity?.actors ?? [],
            scope: ctx.principal.scope,
            delegation: ctx.principal.delegation,
          },
        }, timedUpstream, ctx.signal);
        const spent = performance.now() - c0;
        if (upMs >= 0) clock.add('upstream', upMs);
        clock.add('cache', Math.max(0, spent - Math.max(0, upMs)));
        clock.mark();
        if (out.status !== 'bypass') span.setAttribute('mcp.cache', out.status);
        clock.note('cache', out.status);
        result = out.status === 'hit' || out.status === 'shared' ? { ...out.result, durationMs: out.status === 'hit' ? 0 : out.result.durationMs } : out.result;
      } else {
        result = await this.callUpstream(ctx, span, pre);
        clock.lap('upstream');
      }
    } catch (err) {
      span.setError(err instanceof Error ? err.message : String(err));
      span.end();
      throw err;
    }
    const filter = ctx.kind === 'tool' && result.success ? this.outputFilter() : undefined;
    if (filter && filter.appliesTo(ctx.serverId, ctx.name)) {
      const out = filter.apply(result.result);
      if (out.findings.length > 0) {
        for (const f of out.findings) this.filterFindings.set(f.pattern, (this.filterFindings.get(f.pattern) ?? 0) + 1);
        const ids = [...new Set(out.findings.map((f) => f.pattern))];
        logger.warn(`Possible prompt injection in ${ctx.serverId}/${ctx.name} output (${ids.join(', ')}): ${filter.action}`);
        span.setAttribute('mcp.output_filter', ids.join(','));
        result = out.blocked
          ? {
              success: false,
              durationMs: result.durationMs,
              error: { code: ERR_OUTPUT_BLOCKED, message: 'Tool output blocked: possible prompt injection', data: { patterns: ids, result: out.result } },
            }
          : { ...result, result: out.result };
      } else if (out.result !== result.result) {
        // 15.3.0-canary.1: no finding, but the upstream's forged `mcp-gateway/flags` was dropped
        result = { ...result, result: out.result };
      }
    }
    // 15.3.0-canary.0: structuredContent against the tool's outputSchema (policy.toolSchemas.validateOutput).
    if (schemaGov && schemaCfg && result.success) {
      const bad = schemaGov.checkOutput(schemaCfg, snapshot.serverId, snapshot.tool, this.deps.toolInfo?.(snapshot.serverId, snapshot.tool), result.result);
      if (bad) {
        const where = bad.errors.slice(0, 3).map((e) => `${e.path || '(root)'}: ${e.message}`).join('; ');
        span.setAttribute('mcp.tool_schema.violation', bad.key);
        logger.warn(`audit: ${bad.key} result does not match its outputSchema (${where}): ${bad.enforce ? 'blocked' : 'passed (audit)'}`);
        if (bad.enforce) {
          result = {
            success: false,
            durationMs: result.durationMs,
            error: { code: ERR_OUTPUT_BLOCKED, message: "Tool output blocked: structuredContent does not match the tool's outputSchema", data: { decision: 'output-schema', tool: bad.key, errors: bad.errors } },
          };
        }
      }
    }
    // 5.6: feature call hooks (after).
    if (hookCfg && plan) {
      for (const h of plan.hooks) {
        if (!h.after) continue;
        const out = await h.after(hookCall(), result, hookCfg);
        if (out) result = out;
      }
      // 13.1: failure policy `degrade` — the call went through without the failed module; say so.
      if (plan.degraded.length) {
        this.degradedCalls++;
        const ids = plan.degraded.map((m) => m.id);
        span.setAttribute('mcp.degraded', ids.join(','));
        if (result.success && result.result && typeof result.result === 'object' && !Array.isArray(result.result)) {
          const o = result.result as Record<string, unknown>;
          result = { ...result, result: { ...o, _meta: { ...((o._meta as object) ?? {}), 'mcp-gateway/degraded': { modules: ids } } } };
        }
      }
    }
    clock.lap('hooks');
    const done = await this.finish(ctx, call, result, span);
    clock.lap('finish');
    // Non-enumerable: never serialized into API responses.
    Object.defineProperty(done, 'snapshot', { value: snapshot, enumerable: false });
    return done;
  }

  get compliance(): ComplianceEngine | undefined {
    return this.deps.compliance;
  }

  get cache(): ToolCache | undefined {
    return this.deps.cache;
  }

  get balancer(): LoadBalancer | undefined {
    return this.deps.balancer;
  }

  /** Active plugins (3.3: `GET /api/v1/plugins`). */
  get pluginHost(): PluginHost | undefined {
    return this.deps.plugins;
  }

  private send(ctx: InvokeContext, target: string): Promise<ProxyResponse> {
    // 13.1: the target is frozen by the final authorization; anything that changed it afterwards is refused.
    const t = ctx.authorizedTarget;
    if (!targetMatches(t, { serverId: ctx.serverId, name: ctx.name, kind: ctx.kind, principal: ctx.principal?.id })) {
      this.rerouteDenials++;
      const message = `Call target changed after final authorization (authorized ${t ? `${t.serverId}/${t.name}` : 'nothing'}, sending ${ctx.serverId}/${ctx.name}): refused`;
      logger.error(`audit: ${message} for ${ctx.principal?.id}`);
      return Promise.resolve({ success: false, durationMs: 0, error: { code: ERR_FORBIDDEN_TARGET, message, data: { decision: 'reroute-denied', reason: 'target-changed-after-authorization', from: t?.serverId ?? null, to: ctx.serverId } } });
    }
    // 13.1.3: the call must be the one the final security snapshot approved (business arguments, credential target).
    if (ctx.snapshot) {
      const why = snapshotMismatch(ctx.snapshot, { serverId: ctx.serverId, name: ctx.name, kind: ctx.kind, principal: ctx.principal?.id, params: ctx.params, generation: callGeneration.getStore()?.id }, ctx.injected);
      if (why) {
        this.rerouteDenials++;
        const message = `Call differs from its final security snapshot (${why}): refused`;
        logger.error(`audit: ${ctx.name} -> ${ctx.serverId}: ${message} for ${ctx.principal?.id}`);
        return Promise.resolve({ success: false, durationMs: 0, error: { code: ERR_FORBIDDEN_TARGET, message, data: { decision: 'snapshot-mismatch', reason: why, server: ctx.serverId } } });
      }
    }
    // 13.1.1: a server connected by a hot reload that has not committed is not routable yet.
    if (this.deps.staged?.(target) || this.deps.staged?.(ctx.serverId)) {
      return Promise.resolve(markTransportFailure({ success: false, durationMs: 0, error: { code: ERR_NOT_CONNECTED, message: `Server "${ctx.serverId}" not found`, data: { reason: 'not-committed' } } }, 'not-connected', 'not-sent'));
    }
    // 13.2.0: the session opened with the server config of the call's generation (never one of another generation).
    const checkDispatch = () => {
      const mismatch = dispatchRefusal(ctx.execution, this.executionCandidate(ctx), ctx.signal);
      if (mismatch) return { code: ERR_FORBIDDEN_TARGET, message: 'Execution differs from its final authorization', data: { decision: 'snapshot-mismatch', reason: mismatch } };
      const decision = this.runtimeTrustDecision(ctx);
      return decision ? { code: ERR_POLICY_DENIED, message: 'Runtime trust refused upstream dispatch', data: { decision } } : undefined;
    };
    if (ctx.signal?.aborted) return Promise.resolve(requestCancelled(0));
    const failure = checkDispatch();
    if (failure) return Promise.resolve({ success: false, durationMs: 0, error: failure });
    // The semaphore can suspend execution. Recheck live authority after it grants the slot.
    const beforeDispatch = () => {
      if (ctx.snapshot) {
        const why = snapshotMismatch(ctx.snapshot, { serverId: ctx.serverId, name: ctx.name, kind: ctx.kind,
          principal: ctx.principal?.id, params: ctx.params, generation: callGeneration.getStore()?.id }, ctx.injected);
        if (why) return { code: ERR_FORBIDDEN_TARGET, message: 'Execution changed while queued', data: { decision: 'snapshot-mismatch', reason: why } };
      }
      return checkDispatch();
    };
    const configKey = this.deps.serverKey?.(target);
    return ctx.kind === 'tool'
      ? this.deps.proxy.callTool(target, ctx.name, ctx.params, ctx.timeoutMs, { signal: ctx.signal, onProgress: ctx.onProgress, caller: ctx.caller, meta: ctx.meta, configKey, beforeDispatch })
      : this.deps.proxy.request(target, ctx.method, ctx.meta ? { ...ctx.params, _meta: { ...((ctx.params._meta as Record<string, unknown>) ?? {}), ...ctx.meta } } : ctx.params, ctx.timeoutMs, { signal: ctx.signal, caller: ctx.caller, configKey, beforeDispatch });
  }

  /** One upstream call, spread over replicas and failed over when the server has `replicas:`. */
  /**
   * Per-call credentials (`inject:`), added after plugins, policy, cache keys and capture saw the call (3.5). 13.1.3:
   * always the credentials of the server the call is SENT to (`ctx.serverId` after reroutes and splits) — the
   * credentials of the server the caller asked for never cross to another upstream.
   */
  private async injectSecrets(ctx: InvokeContext): Promise<InvokeContext> {
    const secrets = this.deps.secrets;
    const server = this.deps.serverConfig?.(ctx.serverId);
    if (!secrets || !server?.inject?.length) return ctx;
    const values = await secrets.injections(server, { tenant: this.tenantOf(ctx), clientId: ctx.clientId });
    let params = ctx.params;
    let meta = ctx.meta;
    const names: string[] = [];
    for (const v of values) {
      if (v.argument && ctx.kind === 'tool') {
        params = { ...params, [v.argument]: v.value };
        names.push(v.argument);
      }
      if (v.meta) meta = { ...(meta ?? {}), [v.meta]: v.value };
    }
    return { ...ctx, params, meta, injected: { target: ctx.serverId, arguments: names } };
  }

  private async callUpstream(ctx: InvokeContext, span: ReturnType<Tracer['startSpan']>, pre?: PreRoute): Promise<ProxyResponse> {
    const fed = this.deps.federation;
    const canFailover = ctx.kind === 'tool' && !this.deps.runtimeTrust && !ctx.fromPeer && !!fed?.failsOver(ctx.serverId);
    if (!canFailover) return this.callLocal(ctx, span, pre);
    const start = Date.now();
    const timeout = ctx.timeoutMs ?? this.deps.serverConfig?.(pre?.ctx.serverId ?? ctx.serverId)?.timeout ?? DEFAULT_TIMEOUT_MS;
    const local = await this.callLocal(ctx, span, pre);
    if (!canRetryDisconnect(local)) return local;
    const tenant = this.tenantOf(ctx);
    const peers = fed!.candidates(ctx.serverId, ctx.name).filter((p) => this.deps.compliance?.residencyAllows(tenant, p.region) ?? true);
    let last = local;
    for (const peer of peers) {
      const elapsed = Math.max(0, Date.now() - start);
      if (ctx.signal?.aborted) return requestCancelled(elapsed);
      const remaining = timeout - elapsed;
      if (remaining <= 0) return requestTimedOut(timeout, elapsed);
      logger.warn(`${ctx.serverId}/${ctx.name}: local server unavailable; failing over to peer gateway "${peer.id}"`);
      const r = await fed!.forward(peer, { server: ctx.serverId, tool: ctx.name, arguments: ctx.params, clientId: ctx.clientId, tenant }, remaining, ctx.signal);
      span.setAttribute('mcp.federation.peer', peer.id);
      const { peer: _p, ...result } = r;
      last = { ...result, durationMs: Math.max(0, Date.now() - start) };
      if (!canRetryDisconnect(result)) break;
    }
    return last;
  }

  get federation(): Federation | undefined {
    return this.deps.federation;
  }

  private async callLocal(ctx: InvokeContext, span: ReturnType<Tracer['startSpan']>, pre?: PreRoute): Promise<ProxyResponse> {
    let routed: InvokeContext | undefined;
    try {
      // 13.1.3: the split target's own credentials (13.1.2 and earlier injected the requested server's).
      if (pre) routed = await this.injectSecrets(pre.ctx);
      else ctx = await this.injectSecrets(ctx);
    } catch (err) {
      const message = `Credential injection failed: ${err instanceof Error ? err.message : String(err)}`;
      logger.warn(`${ctx.serverId}/${ctx.name}: ${message}`);
      return { success: false, durationMs: 0, error: { code: ERR_SECRET_UNAVAILABLE, message } };
    }
    // 13.1.1: the routing split was decided and authorized in invoke(), before the cache (see PreRoute).
    if (pre && routed) {
      try {
        const r = await this.balancedCall(routed, span);
        this.deps.router!.report(pre.route, r.success, r.durationMs);
        return r;
      } catch (err) {
        this.deps.router!.report(pre.route, false, 0);
        throw err;
      }
    }
    return this.balancedCall(ctx, span);
  }

  get router(): SmartRouter | undefined {
    return this.deps.router;
  }

  private async balancedCall(ctx: InvokeContext, span: ReturnType<Tracer['startSpan']>): Promise<ProxyResponse> {
    const lb = this.deps.balancer;
    const targets = lb ? lb.order(ctx.serverId) : [ctx.serverId];
    if (!lb || targets.length === 1) {
      const r = await this.sendWithResend(ctx, ctx.serverId, span);
      this.routed(ctx, ctx.serverId, span);
      return r;
    }
    const { failoverOn, retries } = lb.settings(ctx.serverId);
    const attempts = Math.min(targets.length, retries + 1);
    const tried: string[] = [];
    for (let i = 0; i < attempts; i++) {
      const target = targets[i]!;
      tried.push(target);
      let result: ProxyResponse | undefined;
      let failure: FailureKind | undefined;
      let thrown: unknown;
      try {
        result = await this.send(ctx, target);
        failure = classifyFailure(result);
      } catch (err) {
        thrown = err;
        failure = 'error';
      }
      lb.report(target, ctx.serverId, failure, result?.durationMs ?? 0);
      const last = i === attempts - 1 || ctx.signal?.aborted;
      const uncertainTool = ctx.kind === 'tool' && failure === 'not-connected' && !canRetryDisconnect(result);
      if (failure === undefined || !failoverOn.includes(failure) || uncertainTool || last) {
        this.routed(ctx, target, span);
        if (tried.length > 1) this.deps.telemetry?.failovers.inc({ server: ctx.serverId }, tried.length - 1);
        span.setAttribute('mcp.upstream.id', target);
        if (tried.length > 1) span.setAttribute('mcp.upstream.attempts', tried.length);
        if (thrown !== undefined) throw thrown;
        return result!;
      }
      logger.warn(`${ctx.name} → ${target} failed (${failure}); failing over to ${targets[i + 1]}`);
    }
    /* c8 ignore next */
    throw new Error('unreachable');
  }

  /**
   * 13.3.0: one upstream send; when the server refused this very request unprocessed because its session expired
   * (the server restarted and forgot it — HTTP 404) the call waits for the supervisor to
   * reconnect, within the call's own timeout and at most {@link RESEND_WAIT_MS}, and is sent ONCE more. A request
   * that may have been delivered is never resent.
   */
  private async sendWithResend(ctx: InvokeContext, target: string, span: ReturnType<Tracer['startSpan']>): Promise<ProxyResponse> {
    const t0 = Date.now();
    const first = await this.send(ctx, target);
    const tf = transportFailureOf(first);
    if (tf?.delivery !== 'session-expired' || tf.kind !== 'not-connected' || !this.deps.proxy.waitReconnected) return first;
    const timeout = ctx.timeoutMs ?? this.deps.serverConfig?.(target)?.timeout ?? DEFAULT_TIMEOUT_MS;
    const deadline = t0 + timeout;
    const waitMs = Math.min(RESEND_WAIT_MS, deadline - Date.now());
    const connected = waitMs > 0 && (await this.deps.proxy.waitReconnected(target, t0 - 1, waitMs, ctx.signal));
    const durationMs = Date.now() - t0;
    if (ctx.signal?.aborted) {
      return requestCancelled(durationMs);
    }
    const remaining = timeout - durationMs;
    if (remaining <= 0) {
      return requestTimedOut(timeout, durationMs);
    }
    if (!connected) return { ...first, durationMs };
    this.resends++;
    this.deps.telemetry?.resends.inc();
    span.setAttribute('mcp.upstream.resent', true);
    logger.info(`${ctx.name} → ${target}: request never reached the server (${first.error?.message}); resent after reconnect`);
    const second = await this.send({ ...ctx, timeoutMs: remaining }, target);
    return { ...second, durationMs: Date.now() - t0 };
  }

  /** 13.3.0: calls resent once after a provably-undelivered attempt (see sendWithResend). */
  resends = 0;

  /** 13.3.0: final route of a call — the logical server (after reroutes / splits) and the member that answered. */
  private routed(ctx: InvokeContext, upstream: string, span: ReturnType<Tracer['startSpan']>): void {
    span.setAttribute('mcp.route.final.server', ctx.serverId);
    span.setAttribute('mcp.route.final.upstream', upstream);
    this.deps.telemetry?.route(ctx.serverId, upstream);
  }

  get usage(): UsageMeter | undefined {
    return this.deps.usage;
  }

  /** `onResponse` hooks, metrics, request log and span end. */
  private async finish(ctx: InvokeContext, call: PluginCall | undefined, result: ProxyResponse, span: ReturnType<Tracer['startSpan']>): Promise<InvokeResult> {

    if (call && this.deps.plugins) {
      try {
        result = await this.deps.plugins.afterCall(call, result, this.pluginSet() ?? []);
      } catch (err) {
        const plugin = err instanceof PluginError ? err.plugin : undefined;
        result = { success: false, durationMs: result.durationMs, error: { code: ERR_PLUGIN_REJECTED, message: err instanceof Error ? err.message : String(err), data: { plugin } } };
      }
    }
    if (ctx.kind === 'tool') {
      this.deps.usage?.record({ clientId: ctx.clientId, tenants: this.tenantList(ctx), serverId: ctx.serverId, tool: ctx.name, success: result.success, durationMs: result.durationMs });
      if (result.success && this.deps.costs?.enabled) {
        const c = this.deps.costs.record({ clientId: ctx.clientId, tenants: this.tenantList(ctx), serverId: ctx.serverId, tool: ctx.name, result: result.result });
        if (c.cost) span.setAttribute('mcp.cost', c.cost);
        if (ctx.lineageSink) ctx.lineageSink.cost = c.cost;
        if (c.usage) span.setAttribute('gen_ai.usage.input_tokens', c.usage.inputTokens), span.setAttribute('gen_ai.usage.output_tokens', c.usage.outputTokens);
      }
    }
    const record = this.deps.metrics.record({
      serverId: ctx.serverId,
      toolName: ctx.name,
      durationMs: result.durationMs,
      success: result.success,
      errorMessage: result.error?.message,
      ...(result.success ? {} : { errorCode: result.error?.code, decision: decisionOf(result.error?.data) ?? 'upstream-error' }),
      clientId: ctx.clientId,
      via: ctx.via,
      ...(ctx.kind === 'tool' ? {} : { kind: ctx.kind }),
      ...this.auditOf(ctx),
      ...this.tenantAudit(ctx),
    });
    this.deps.recorder?.capture({
      id: record.id,
      timestamp: record.timestamp.toISOString(),
      serverId: ctx.serverId,
      tool: ctx.name,
      kind: ctx.kind,
      clientId: ctx.clientId,
      via: ctx.via,
      durationMs: result.durationMs,
      success: result.success,
      arguments: ctx.params,
      ...(result.success ? { result: result.result } : { error: result.error ? { code: result.error.code, message: record.errorMessage ?? result.error.message } : undefined }),
      ...(ctx.replayOf ? { replayOf: ctx.replayOf } : {}),
    });
    if (this.deps.requestLog?.() !== false) {
      const label = ctx.kind === 'tool' ? ctx.name : `${ctx.method} ${ctx.name}`;
      logger.info(`${label} → ${ctx.serverId} ${result.success ? 'ok' : 'failed'} ${result.durationMs}ms${ctx.via === 'mcp' ? ' (mcp)' : ''}`);
    }
    // 13.3.0: refusals produced at the upstream send (final authorization, snapshot mismatch, …) count as denials too
    if (!result.success && result.error && (POLICY_ERROR_CODES.has(result.error.code) || result.error.code === ERR_FORBIDDEN_TARGET) && !transportFailureOf(result)) {
      const reason = decisionOf(result.error.data) ?? 'refused';
      this.deps.telemetry?.deny(reason);
      span.setAttribute('mcp.policy.deny_reason', reason);
    }
    span.setAttribute('mcp.duration_ms', result.durationMs);
    span.setAttribute('mcp.success', result.success);
    if (!result.success) {
      span.setAttribute('mcp.error.code', result.error?.code);
      span.setError(result.error?.message ?? 'error');
    }
    span.end();
    return { ...result, traceparent: span.traceparent(), requestId: record.id };
  }

  get recorder(): ReplayRecorder | undefined {
    return this.deps.recorder;
  }
}

function canRetryDisconnect(result: ProxyResponse | undefined): boolean {
  const failure = transportFailureOf(result);
  return failure?.kind === 'not-connected' && failure.delivery !== 'unknown';
}

/**
 * Failure kind of an upstream result (undefined = success or an application-level tool error inside a result).
 * 13.3.0: `not-connected` / `timeout` only for failures the gateway itself produced (see proxy
 * `markTransportFailure`); an upstream's own JSON-RPC error is `error` whatever its code — before 13.3.0 an upstream
 * answering -32000 was taken for `not-connected`, so the tool was re-run on the next replica / peer gateway.
 */
export function classifyFailure(r: ProxyResponse): FailureKind | undefined {
  if (r.success) return undefined;
  return transportFailureOf(r)?.kind ?? 'error';
}

/** 13.3.0: principal type of a call for telemetry (never the id itself). */
export function principalType(identity: CallIdentity): 'direct' | 'delegated' | 'anonymous' {
  if (identity.actors.length) return 'delegated';
  return !identity.subject || identity.subject === 'anonymous' ? 'anonymous' : 'direct';
}

/** 13.3.0: longest wait for a reconnect before resending a provably-undelivered call. */
export const RESEND_WAIT_MS = 3_000;

/** Traceable reason of a refusal for the audit record (13.1.3): `decision`, else `reason`, else `refused`. */
export function decisionOf(data: Record<string, unknown> | unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const d = data as Record<string, unknown>;
  const v = typeof d.decision === 'string' && d.decision ? d.decision : typeof d.reason === 'string' && d.reason ? d.reason : undefined;
  return v;
}
