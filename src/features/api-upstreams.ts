import { callHookPlan } from '../gateway/hooks.js';
import { authorize, clientPrincipal } from '../auth/authorizer.js';
import { evaluatePolicy } from '../policy/tool-policy.js';
import { hash } from '../security/witness-v2.js';
import { ExecutionScheduler } from '../runtime/execution-scheduler.js';
import { challengeInput, statusArguments, statusChallengeInput, workloadArgumentsDigest, workloadCall, workloadOperationRequest, WorkloadProofs } from '../security/workload-proof.js';
import { WorkloadAuditAdmissionRefused, workloadOperationKey, type WorkloadExecutionJournal } from '../security/workload-execution-journal.js';
import type { WorkloadBinding } from '../security/runtime-trust.js';
import type { FeatureContext } from '../gateway/features.js';
import type { Router } from 'express';
import { dispatchRefusal, executionContext, executionPermit, type ExecutionContext } from '../runtime/execution.js';
import { readBoundedJson, ResponseTooLarge } from '../transport/bounded-json.js';
/**
 * GraphQL / gRPC upstreams (6.1): expose GraphQL operations and gRPC methods as tools, without an MCP server.
 *
 * - **GraphQL:** each configured operation (a query or mutation document) becomes a tool; its input schema is derived
 *   from the operation's variable definitions (`$id: ID!` → required string, `Int` → integer, `[String]` → array …).
 *   Calls POST `{ query, variables, operationName }` to the endpoint; GraphQL `errors` turn the call into an error.
 * - **gRPC:** unary methods over the [Connect protocol](https://connectrpc.com/docs/protocol) or gRPC-JSON
 *   transcoding (`POST <url>/<package.Service>/<Method>` with a JSON body) — what Connect, Envoy's transcoder and
 *   gRPC-Gateway serve. Methods carry a JSON Schema for their request message (optional). Non-2xx responses with a
 *   Connect error body (`{ code, message }`) become errors.
 *
 * ```yaml
 * apiUpstreams:
 *   - id: shop
 *     kind: graphql
 *     url: https://shop.example/graphql
 *     headers: { authorization: "Bearer ${SHOP_TOKEN}" }
 *     operations:
 *       - name: product
 *         description: Look up a product
 *         document: "query product($id: ID!, $locale: String) { product(id: $id) { id title price } }"
 *   - id: billing
 *     kind: grpc
 *     url: https://billing.example
 *     methods:
 *       - { name: getInvoice, service: billing.v1.Invoices, method: Get, inputSchema: { type: object, properties: { id: { type: string } } } }
 * ```
 *
 * - `GET  /admin/api-upstreams` — upstreams and their tools (`<upstream>.<operation>`) with input schemas.
 * - `POST /admin/api-upstreams/call` — `{ tool, arguments }` → `{ success, result | error, durationMs }`.
 *
 * @module features/api-upstreams
 */

import type { z } from 'zod';
import { registerFeature, objectBody, badRequest, principalOf } from '../gateway/features.js';
import type { GatewayConfig } from '../utils/types.js';
import { type ApiUpstreamsConfig, ApiUpstreamsSchema } from './schemas/api-upstreams.js';
export { type ApiUpstreamsConfig, ApiUpstreamsSchema } from './schemas/api-upstreams.js';
type Upstream = z.output<typeof ApiUpstreamsSchema>[number];

export interface ApiUpstreamTool {
  name: string;
  upstream: string;
  kind: 'graphql' | 'grpc';
  description?: string;
  inputSchema: Record<string, unknown>;
}

const SCALARS: Record<string, Record<string, unknown>> = { ID: { type: 'string' }, String: { type: 'string' }, Int: { type: 'integer' }, Float: { type: 'number' }, Boolean: { type: 'boolean' } };

function gqlType(t: string): { schema: Record<string, unknown>; required: boolean } {
  t = t.trim();
  const required = t.endsWith('!');
  if (required) t = t.slice(0, -1).trim();
  if (t.startsWith('[') && t.endsWith(']')) return { schema: { type: 'array', items: gqlType(t.slice(1, -1)).schema }, required };
  return { schema: SCALARS[t] ?? { description: `GraphQL input type ${t}` }, required };
}

/** JSON Schema for a GraphQL operation's variables (`query q($a: Int!, $b: [String])`). */
export function graphqlVariables(document: string): Record<string, unknown> {
  const head = /^\s*(?:query|mutation|subscription)\s*[A-Za-z_]\w*\s*\(([^)]*)\)/.exec(document);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  if (head) {
    for (const m of head[1]!.matchAll(/\$([A-Za-z_]\w*)\s*:\s*([\w[\]!\s]+?)(?:\s*=\s*[^,$]+)?(?=,|\s*\$|$)/g)) {
      const t = gqlType(m[2]!);
      properties[m[1]!] = t.schema;
      if (t.required && !/=/.test(m[0])) required.push(m[1]!);
    }
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

const upstreams = (cfg: GatewayConfig): Upstream[] => (cfg.apiUpstreams ? ApiUpstreamsSchema.parse(cfg.apiUpstreams) : []);

/** Every tool exposed by the configured upstreams. */
export function apiUpstreamTools(cfg: GatewayConfig): ApiUpstreamTool[] {
  return upstreams(cfg).flatMap((u): ApiUpstreamTool[] =>
    u.kind === 'graphql'
      ? u.operations.map((o) => ({ name: `${u.id}.${o.name}`, upstream: u.id, kind: 'graphql', description: o.description, inputSchema: graphqlVariables(o.document) }))
      : u.methods.map((m) => ({ name: `${u.id}.${m.name}`, upstream: u.id, kind: 'grpc', description: m.description ?? `${m.service}/${m.method}`, inputSchema: m.inputSchema ?? { type: 'object' } })),
  );
}

export type CallOutcome = { success: true; result: unknown; durationMs: number } | { success: false; error: { code: string; message: string; details?: unknown }; durationMs: number };

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
type Registered = { upstream: Upstream; operation: string; url: string; protocol: 'connect' | 'graphql';
  encode: (args: Record<string, unknown>) => unknown; service?: string; rpc?: string; documentDigest?: string };
type Gate = (operation: Registered, serialized: string) => string | undefined;
const registryByConfig = new WeakMap<GatewayConfig, ReadonlyMap<string, Registered>>();

/** The operator's normalized config owns registration. No request URLs or documents are registered. */
function resolveOperation(cfg: GatewayConfig, tool: string): Registered | undefined {
  let registry = registryByConfig.get(cfg);
  if (!registry) {
    const entries = new Map<string, Registered>();
    for (const upstream of upstreams(cfg)) {
      if (upstream.kind === 'graphql') {
        for (const op of upstream.operations) {
          const operationName = /^\s*(?:query|mutation|subscription)\s*([A-Za-z_]\w*)/.exec(op.document)?.[1];
          entries.set(upstream.id + '.' + op.name, { upstream, operation: op.name, url: upstream.url,
            protocol: 'graphql', documentDigest: hash(op.document),
            encode: variables => ({ query: op.document, variables, operationName }) });
        }
      } else {
        for (const m of upstream.methods) {
          const endpoint = new URL(upstream.url);
          const path = endpoint.pathname;
          let end = path.length;
          while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
          endpoint.pathname = path.slice(0, end) + '/' + m.service + '/' + m.method;
          entries.set(upstream.id + '.' + m.name, { upstream, operation: m.name, url: endpoint.href,
            protocol: 'connect', service: m.service, rpc: m.method, encode: args => args });
        }
      }
    }
    registryByConfig.set(cfg, registry = entries);
  }
  return registry.get(tool);
}

/** Call `<upstream>.<operation>`; `fetchImpl` is injectable for tests. */
export async function callApiUpstream(cfg: GatewayConfig, tool: string, args: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<CallOutcome | undefined> {
  return invokeApiUpstream(cfg, tool, args, fetchImpl);
}

async function invokeApiUpstream(cfg: GatewayConfig, tool: string, args: Record<string, unknown>, fetchImpl: typeof fetch,
  authorizeDispatch?: Gate, cancellation?: AbortSignal, observe?: (state: 'attempted' | 'response-observed' | 'application-failure') => void): Promise<CallOutcome | undefined> {
  const registered = resolveOperation(cfg, tool);
  if (!registered) return undefined;
  const { upstream: u, url } = registered;
  const t0 = Date.now();
  const fail = (code: string, message: string, details?: unknown): CallOutcome => ({ success: false, error: { code, message, ...(details === undefined ? {} : { details }) }, durationMs: Date.now() - t0 });
  const serialized = JSON.stringify(registered.encode(args));
  if (Buffer.byteLength(serialized) > MAX_REQUEST_BYTES) return fail('request_too_large', 'API upstream request is too large');
  const denied = authorizeDispatch?.(registered, serialized);
  if (denied) return fail('dispatch_denied', denied);
  let res: Response;
  const deadline = AbortSignal.timeout(u.timeoutMs);
  try {
    observe?.('attempted');
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(u.kind === 'grpc' ? { 'connect-protocol-version': '1' } : {}), ...u.headers },
      body: serialized,
      signal: cancellation ? AbortSignal.any([deadline, cancellation]) : deadline,
      redirect: 'error',
    });
    observe?.('response-observed');
  } catch (e) {
    return fail('unavailable', `upstream ${u.id} unreachable: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = await readBoundedJson(res, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLarge) return fail('response_too_large', 'API upstream response is too large');
    return fail(res.ok ? 'invalid_response' : 'http_' + res.status, `upstream ${u.id} returned ${res.status} without a JSON body`);
  }
  const j = (json ?? {}) as Record<string, unknown>;
  if (u.kind === 'graphql') {
    if (Array.isArray(j.errors) && j.errors.length) {
      if (j.errors.every(e => e && typeof e.message === 'string')) observe?.('application-failure');
      return fail('graphql', j.errors.map(e => e && typeof e.message === 'string' ? e.message : 'error').join('; '),
        { errors: j.errors, data: j.data ?? null });
    }
    if (!res.ok) return fail('http_' + res.status, `upstream ${u.id} returned ${res.status}`);
    return { success: true, result: j.data ?? null, durationMs: Date.now() - t0 };
  }
  if (!res.ok) {
    if (typeof j.code === 'string' && typeof j.message === 'string') observe?.('application-failure');
    return fail(typeof j.code === 'string' ? j.code : 'http_' + res.status,
      typeof j.message === 'string' ? j.message : `upstream ${u.id} returned ${res.status}`, j.details);
  }
  return { success: true, result: json, durationMs: Date.now() - t0 };
}

function mountWorkload(router: Router, ctx: FeatureContext) {
  const trust = ctx.workloadTrust;
  const network = ctx.net;
  if (!trust?.workloadAudience || !network) return;
  const proofs = new WorkloadProofs(trust);
  const scheduler = new ExecutionScheduler();
  const loopback = (address?: string) => address === '127.0.0.1' || address === '::ffff:127.0.0.1';
  const allowed = (cfg: GatewayConfig, bind: WorkloadBinding) => {
    // Don't claim compatibility with policies this first loopback adapter cannot yet evaluate.
    if (!cfg.runtimeTrust || cfg.host !== '127.0.0.1' || cfg.postQuantumTls?.mode === 'require' ||
        cfg.postQuantumTls?.runtimePolicy || cfg.mtls || cfg.compliance || cfg.policyEngine || cfg.dlp ||
        cfg.sanitize || cfg.confidential || cfg.privacy || cfg.approvalFlows ||
        cfg.tenancy?.isolation || cfg.plugins?.length || cfg.quotas || cfg.costs ||
        cfg.policy?.outputFilter || cfg.policy?.toolSchemas || cfg.policy?.toolDescriptions) return false;
    const modules = ctx.kernel?.();
    const plan = callHookPlan(cfg, id => modules?.find(module => module.id === id && module.state === 'failed')?.error);
    if (plan.closed.length || plan.hooks.some(hook => hook.before || hook.after)) return false;
    const registered = resolveOperation(cfg, bind.upstream + '.' + bind.operation);
    if (!registered || registered.upstream.destinationPolicy !== 'loopback-only' || registered.upstream.timeoutMs > 10_000) return false;
    if (bind.format === 2 && registered.url !== bind.target) return false;
    if (bind.format === 2 && bind.protocol === 'graphql') {
      return registered.protocol === 'graphql' && registered.documentDigest === bind.documentDigest;
    }
    return registered.protocol === 'connect' && registered.service === bind.service && registered.rpc === bind.method;
  };
  router.post('/challenge', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!loopback(req.socket.remoteAddress)) return void res.sendStatus(403);
    const input = challengeInput.safeParse(req.body);
    const generation = ctx.reloadState?.().generation;
    if (!input.success || generation === undefined) return void res.sendStatus(400);
    const cfg = ctx.config();
    if (input.data.operationId && !ctx.workloadEvidence) return void res.status(403).json({ error: 'workload-not-authorized' });
    const challenge = proofs.issue(input.data.workload, input.data.argumentsDigest, generation, w => allowed(cfg, w), false, input.data.operationId);
    if (!challenge) return void res.status(403).json({ error: 'workload-not-authorized' });
    res.json(challenge);
  });
  if (ctx.workloadEvidence) {
    const journal = ctx.workloadEvidence;
    router.post('/status-challenge', (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!loopback(req.socket.remoteAddress)) return void res.sendStatus(403);
      const input = statusChallengeInput.safeParse(req.body);
      const generation = ctx.reloadState?.().generation;
      if (!input.success || generation === undefined) return void res.sendStatus(400);
      // A challenge never looks up an execution, and cannot reveal whether it exists.
      const { workload, ...ref } = input.data;
      const digest = workloadArgumentsDigest(ref)!;
      const challenge = proofs.issue(workload, digest, generation, w => allowed(ctx.config(), w), true,
        'operationId' in ref ? ref.operationId : undefined);
      if (!challenge) return void res.status(403).json({ error: 'workload-not-authorized' });
      res.json(challenge);
    });
    router.post('/status', (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!loopback(req.socket.remoteAddress)) return void res.sendStatus(403);
      const input = workloadCall.safeParse(req.body);
      const generation = ctx.reloadState?.().generation;
      if (!input.success || generation === undefined) return void res.sendStatus(400);
      const verified = proofs.verify(input.data, generation, w => allowed(ctx.config(), w), true);
      if (!verified) return void res.status(403).json({ error: 'workload-not-authorized' });
      try {
        const { binding, challenge } = verified;
        const ref = statusArguments.parse(input.data.arguments);
        const owner = { domain: challenge.domain, tenant: binding.tenant, workload: binding.id, subject: binding.subject, operation: challenge.operation };
        const evidence = 'operationId' in ref ? journal.lookupOperation(ref.operationId, owner) : journal.lookup(ref.executionId, owner);
        if (!evidence) return void res.status(404).json({ error: 'execution-not-found' });
        res.json(evidence);
      } catch {
        res.status(503).json({ error: 'workload-evidence-unavailable', retryable: false });
      }
    });
  }
  router.post('/call', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!loopback(req.socket.remoteAddress)) return void res.sendStatus(403);
    const input = workloadCall.safeParse(req.body);
    const generation = ctx.reloadState?.().generation;
    if (!input.success || generation === undefined) return void res.sendStatus(400);
    const cfg = ctx.config();
    const authenticated = proofs.verify(input.data, generation, w => allowed(cfg, w));
    if (!authenticated) return void res.status(403).json({ error: 'workload-not-authorized' });
    const { binding, challenge, until } = authenticated;
    const params = input.data.arguments as Record<string, unknown>; // verified bounded JSON object
    const principal = clientPrincipal('workload:' + binding.id, { servers: [binding.upstream], tools: [binding.operation] });
    const approved = executionContext({ target: { principal: principal.id, serverId: binding.upstream,
      name: binding.operation, kind: challenge.format === 1 ? 'workload-connect' : 'workload-' + challenge.protocol }, subject: binding.subject, tenant: binding.tenant, generation });
    const permitted = () => ctx.config() === cfg && allowed(cfg, binding) && performance.now() < until &&
      !!trust.workloadKey(binding) &&
      !authorize(principal, { serverId: binding.upstream, name: binding.operation, kind: 'tool' }) &&
      evaluatePolicy(cfg.policy, { clientId: principal.id, serverId: binding.upstream, tool: binding.operation, args: params }).effect === 'allow';
    if (!permitted()) return void res.status(403).json({ error: 'workload-not-authorized' });
    const permit = executionPermit(approved, permitted);
    const controller = new AbortController();
    const disconnected = () => { if (!res.writableFinished) controller.abort(); };
    res.once('close', disconnected);
    const journal = ctx.workloadEvidence;
    let intent: ReturnType<NonNullable<typeof journal>['begin']> | undefined;
    let attempted = false;
    let responseObserved = false;
    let applicationFailure = false;
    const admission: { result?: Exclude<ReturnType<WorkloadExecutionJournal['admit']>, { state: 'new' }> } = {};
    let evidenceUnavailable = false;
    let auditUnavailable = false;
    try {
      const result = await scheduler.run(binding.tenant, until, controller.signal, () =>
        invokeApiUpstream(cfg, challenge.operation, params, network.fetch, (registered, encoded) => {
          const wire = JSON.parse(encoded);
          const args = registered.protocol === 'graphql' ? wire.variables : wire;
          if (registered.url !== challenge.target || workloadArgumentsDigest(args) !== challenge.argumentsDigest ||
              (challenge.format !== 1 && registered.protocol !== challenge.protocol) ||
              (binding.format === 2 && binding.protocol === 'graphql' && hash(wire.query) !== binding.documentDigest)) {
            return 'workload-dispatch-mismatch';
          }
          const actual: ExecutionContext = { ...approved, target: { ...approved.target, serverId: registered.upstream.id, name: registered.operation },
            generation: ctx.reloadState?.().generation };
          if (!permit.consume(actual, controller.signal)) return 'workload-not-authorized';
          if (!journal) return challenge.format === 4 ? 'workload-not-authorized' : undefined;
          try {
            const reservation = ctx.workloadAudit?.reserve();
            if (ctx.workloadAudit && !reservation) throw new WorkloadAuditAdmissionRefused('Independent audit lease is unavailable');
            const { revision } = trust.status();
            if (!revision) return 'workload-not-authorized';
            const evidenceIntent = { protocol: registered.protocol, generation, revision, workload: binding.id,
              domain: challenge.domain, tenant: binding.tenant, subject: binding.subject, operation: challenge.operation };
            if (challenge.format === 4) {
              const result = journal.admit(evidenceIntent, { key: workloadOperationKey(evidenceIntent, challenge.operationId),
                request: workloadOperationRequest(challenge) }, reservation);
              if (result.state !== 'new') {
                admission.result = result;
                return 'workload-admission-already-recorded';
              }
              intent = result.handle;
            } else intent = journal.begin(evidenceIntent, reservation);
            journal.dispatchBoundary(intent);
            if (ctx.workloadAudit) {
              const finalAudit = ctx.workloadAudit.reserve();
              if (!finalAudit) throw new WorkloadAuditAdmissionRefused('Independent audit lease expired before dispatch');
              journal.recheckAuditTail(finalAudit);
            }
          } catch (error) {
            if (error instanceof WorkloadAuditAdmissionRefused) { auditUnavailable = true; return 'workload-audit-ineligible'; }
            evidenceUnavailable = true;
            return 'workload-evidence-unavailable';
          }
          if (ctx.workloadAudit && !ctx.workloadAudit.reserve()) {
            auditUnavailable = true;
            return 'workload-audit-ineligible';
          }
          // Synchronous persistence can cross a security deadline. Re-check the live policy before sending bytes.
          return !controller.signal.aborted && permitted() ? undefined : 'workload-not-authorized';
        }, controller.signal, state => {
          if (state === 'attempted') attempted = true;
          else if (state === 'response-observed') responseObserved = true;
          else applicationFailure = true;
        }));
      const out = result.admitted ? result.value : undefined;
      const state = !attempted ? 'not-dispatched' : responseObserved ? 'upstream-response-observed' : 'outcome-unknown';
      if (journal && intent) {
        try { journal.finish(intent, state, out?.success === true, applicationFailure); }
        catch { evidenceUnavailable = true; }
        if (!evidenceUnavailable && trust.workloadAuditConfigured) {
          // A checkpoint is a distinct assurance layer; failure leaves the recorded tail unsigned.
          try { journal.checkpoint(head => trust.signWorkloadCheckpoint(head)); }
          catch { /* The evidence itself remains durable. Export reports the actual signed coverage. */ }
        }
      }
      if (res.destroyed) return;
      if (admission.result?.state === 'conflict') {
        return void res.status(409).json({ error: 'workload-operation-conflict', retryable: false });
      }
      if (admission.result?.state === 'existing') {
        const { status } = admission.result;
        // Never replay the original remote operation or return historic business payload.
        if (!permitted()) return void res.status(403).json({ error: 'workload-not-authorized' });
        res.set('Sigilrail-Execution-Id', status.executionId);
        return void res.status(202).json({ ...status, duplicate: true });
      }
      if (intent) res.set('Sigilrail-Execution-Id', intent.executionId);
      const evidence = { executionId: intent?.executionId, state, retryable: false };
      if (auditUnavailable && !evidenceUnavailable) return void res.status(503).json({
        error: 'workload-audit-ineligible', ...evidence, externalOutcome: 'not-dispatched',
      });
      if (evidenceUnavailable) return void res.status(503).json({
        error: attempted ? 'workload-evidence-commit-failed' : 'workload-intent-unavailable',
        ...evidence, evidence: 'incomplete', externalOutcome: attempted ? 'unknown' : 'not-dispatched',
      });
      if (!result.admitted) return void res.status(result.reason === 'busy' ? 429 : 403).json({
        error: result.reason === 'busy' ? 'workload-queue-full' : 'workload-expired-or-cancelled', ...evidence,
      });
      if (!out || (!out.success && out.error.code === 'dispatch_denied')) return void res.status(403).json({ error: 'workload-not-authorized', ...evidence });
      if (!out.success) return void res.status(502).json({ error: 'workload-upstream-failed', ...evidence, externalOutcome: attempted ? 'unknown' : 'not-dispatched' });
      res.json({ success: true, result: out.result });
    } finally {
      res.off('close', disconnected);
    }
  });
}

registerFeature({
  id: 'api-upstreams',
  mountWorkload,
  since: '6.1.0',
  summary: 'GraphQL and gRPC (Connect / JSON transcoding) upstreams exposed as tools',
  mount: (router, ctx) => {
    router.get('/', (_req, res) => {
      const cfg = ctx.config();
      res.json({ upstreams: upstreams(cfg).map((u) => ({ id: u.id, kind: u.kind, url: u.url })), tools: apiUpstreamTools(cfg) });
    });
    router.post('/call', async (req, res) => {
      const b = objectBody(req, res);
      if (!b) return;
      if (typeof b.tool !== 'string') return badRequest(res, '"tool" must be "<upstream>.<operation>"');
      if (b.arguments !== undefined && (typeof b.arguments !== 'object' || b.arguments === null || Array.isArray(b.arguments))) return badRequest(res, '"arguments" must be an object');
      const cfg = ctx.config();
      // The admin route already applied its operator gate. Strict runtime deployments cannot use this
      // adapter until it supports witnessed non-MCP identity/authorization, even for an operator.
      if (cfg.runtimeTrust) return void res.status(403).json({ error: 'Forbidden', message: 'Strict runtime trust does not authorize API upstream dispatch' });
      const principal = principalOf(req);
      const gen = ctx.reloadState?.().generation;
      const dot = b.tool.indexOf('.');
      const approved = executionContext({ target: { serverId: b.tool.slice(0, dot), name: b.tool.slice(dot + 1),
        principal: principal.id, kind: 'api-operation' }, generation: gen });
      if (!ctx.net) return void res.status(503).json({ error: 'API upstream network capability unavailable' });
      const cancellation = new AbortController();
      const close = () => { if (!res.writableFinished) cancellation.abort(); };
      res.once('close', close);
      let out: CallOutcome | undefined;
      try {
        out = await invokeApiUpstream(cfg, b.tool, (b.arguments as Record<string, unknown>) ?? {}, ctx.net.fetch,
          ({ upstream, operation }) => {
            if (ctx.config().runtimeTrust) return 'API upstream has no witnessed runtime authorization';
            if (ctx.config() !== cfg) return 'API upstream configuration changed before dispatch';
            if (upstream.destinationPolicy === 'loopback-only' && principal.id === 'anonymous') return 'Controlled upstream requires authenticated operator';
            const current: ExecutionContext = { ...approved, target: { serverId: upstream.id, name: operation,
              principal: principalOf(req).id, kind: 'api-operation' }, generation: ctx.reloadState?.().generation };
            return dispatchRefusal(approved, current, cancellation.signal);
          }, cancellation.signal);
      } finally { res.off('close', close); }
      if (res.destroyed) return;
      if (out && !out.success && out.error.code === 'dispatch_denied') return void res.status(403).json({ error: 'Forbidden', message: out.error.message });
      if (!out) return void res.status(404).json({ error: 'Not Found', message: `no API upstream tool "${b.tool}"` });
      res.status(out.success ? 200 : 502).json({ tool: b.tool, ...out });
    });
  },
});
