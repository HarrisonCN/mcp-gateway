import { callHookPlan } from '../gateway/hooks.js';
import { authorize, clientPrincipal } from '../auth/authorizer.js';
import { evaluatePolicy } from '../policy/tool-policy.js';
import { hash } from '../security/witness-v2.js';
import { ExecutionScheduler } from '../runtime/execution-scheduler.js';
import { challengeInput, statusArguments, statusChallengeInput, workloadArgumentsDigest, workloadCall, workloadOperationRequest, WorkloadProofs } from '../security/workload-proof.js';
import { WorkloadAuditAdmissionRefused, workloadOperationKey, type WorkloadExecutionJournal } from '../security/workload-execution-journal.js';
import { executionAdmissionReceiptDigest } from '../security/execution-admission.js';
import type { WorkloadBinding } from '../security/runtime-trust.js';
import type { FeatureContext } from '../gateway/features.js';
import type { Router } from 'express';
import { dispatchRefusal, executionContext, executionPermit, type ExecutionContext } from '../runtime/execution.js';
import { parseSignedJson, readBoundedJson, ResponseBodyUnavailable, ResponseTooLarge } from '../transport/bounded-json.js';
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
type PreDispatch = (operation: Registered, serialized: string) => Promise<string | undefined>;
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

type UpstreamObservation = 'attempted' | 'response-observed' | 'application-failure' | 'application-partial' | 'protocol-invalid';
type CallFailure = (code: string, message: string, details?: unknown) => CallOutcome;
const jsonObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const onlyFields = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).every(key => names.includes(key));
const integerAtLeast = (value: unknown, min: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const jsonMedia = /^(application\/(?:json|graphql-response\+json))(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i;

// Connect unary response status/codec rules, not a generic HTTP-to-business-outcome mapping.
const CONNECT_ERROR_STATUS: Readonly<Record<string, number>> = Object.freeze({
  canceled: 499, unknown: 500, invalid_argument: 400, deadline_exceeded: 504,
  not_found: 404, already_exists: 409, permission_denied: 403, resource_exhausted: 429,
  failed_precondition: 400, aborted: 409, out_of_range: 400, unimplemented: 501,
  internal: 500, unavailable: 503, data_loss: 500, unauthenticated: 401,
});
function connectError(value: Record<string, unknown>): number | undefined {
  if (!onlyFields(value, ['code', 'message', 'details']) || typeof value.code !== 'string' ||
      (Object.hasOwn(value, 'message') && typeof value.message !== 'string') ||
      (Object.hasOwn(value, 'details') && (!Array.isArray(value.details) || !value.details.every(jsonObject)))) return undefined;
  return Object.hasOwn(CONNECT_ERROR_STATUS, value.code) ? CONNECT_ERROR_STATUS[value.code] : undefined;
}
function graphQLError(value: unknown): boolean {
  if (!jsonObject(value) || typeof value.message !== 'string' || value.message.length === 0 ||
      !onlyFields(value, ['message', 'locations', 'path', 'extensions'])) return false;
  return (!Object.hasOwn(value, 'locations') || (Array.isArray(value.locations) && value.locations.every(location =>
    jsonObject(location) && onlyFields(location, ['line', 'column']) && integerAtLeast(location.line, 1) && integerAtLeast(location.column, 1)))) &&
    (!Object.hasOwn(value, 'path') || (Array.isArray(value.path) && value.path.every(part => typeof part === 'string' || integerAtLeast(part, 0)))) &&
    (!Object.hasOwn(value, 'extensions') || jsonObject(value.extensions));
}

async function parseWitnessedUpstreamResponse(
  res: Response, protocol: Registered['protocol'], fail: CallFailure, success: (value: unknown) => CallOutcome,
  observe: (state: UpstreamObservation) => void,
): Promise<CallOutcome> {
  const unknownHttp = () => fail('http_' + res.status, 'Upstream HTTP status did not establish an application outcome');
  const invalid = (code = 'invalid_response') => {
    observe('protocol-invalid');
    return fail(code, 'Upstream response did not match the witnessed response protocol');
  };
  const media = jsonMedia.exec(res.headers.get('content-type')?.trim() ?? '')?.[1]?.toLowerCase();
  if (!media || (protocol === 'connect' && media !== 'application/json')) {
    await res.body?.cancel().catch(() => undefined);
    return invalid();
  }
  // With the legacy GraphQL JSON media type, non-200 may be an intermediary, not a GraphQL response.
  if (protocol === 'graphql' && media === 'application/json' && res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    return res.ok ? invalid() : unknownHttp();
  }
  if (protocol === 'connect' && res.status !== 200 && !res.body) return res.ok ? invalid() : unknownHttp();
  let body: unknown;
  try { body = await readBoundedJson(res, MAX_RESPONSE_BYTES, parseSignedJson); }
  catch (error) {
    if (error instanceof ResponseBodyUnavailable) return fail('response_body_unavailable', 'Upstream response body was interrupted');
    return invalid(error instanceof ResponseTooLarge ? 'response_too_large' : 'invalid_response');
  }
  if (!jsonObject(body)) return invalid();

  if (protocol === 'connect') {
    const status = connectError(body);
    if (res.status === 200) {
      // An error-shaped envelope does not become a successful business payload simply because the status is 200.
      const errorShaped = Object.hasOwn(body, 'code') && (onlyFields(body, ['code', 'message', 'details']) ||
        (typeof body.code === 'string' && Object.hasOwn(CONNECT_ERROR_STATUS, body.code) &&
          (Object.hasOwn(body, 'message') || Object.hasOwn(body, 'details'))));
      return errorShaped ? invalid() : success(body);
    }
    if (res.ok) return invalid();
    if (status === undefined) return unknownHttp();
    if (res.status !== status) return invalid();
    observe('application-failure');
    return fail('connect_error', 'Upstream returned a Connect application error');
  }

  if (!onlyFields(body, ['data', 'errors', 'extensions']) ||
      (Object.hasOwn(body, 'extensions') && !jsonObject(body.extensions))) return invalid();
  const data = Object.hasOwn(body, 'data') ? body.data : undefined;
  if (data !== undefined && data !== null && !jsonObject(data)) return invalid();
  if (Object.hasOwn(body, 'errors')) {
    if (!Array.isArray(body.errors) || body.errors.length === 0 || !body.errors.every(graphQLError)) return invalid();
    if (jsonObject(data)) {
      if (!res.ok) return invalid();
      observe('application-partial');
      return fail('graphql_partial', 'Upstream returned a partial GraphQL result');
    }
    observe('application-failure');
    return fail('graphql', 'Upstream returned a GraphQL application error');
  }
  // A null or missing data envelope without errors cannot establish successful execution.
  return res.ok && jsonObject(data) ? success(data) : invalid();
}

async function invokeApiUpstream(cfg: GatewayConfig, tool: string, args: Record<string, unknown>, fetchImpl: typeof fetch,
  authorizeDispatch?: Gate, cancellation?: AbortSignal, observe?: (state: UpstreamObservation) => void,
  prepareDispatch?: PreDispatch): Promise<CallOutcome | undefined> {
  const registered = resolveOperation(cfg, tool);
  if (!registered) return undefined;
  const { upstream: u, url } = registered;
  const t0 = Date.now();
  const fail = (code: string, message: string, details?: unknown): CallOutcome => ({ success: false, error: { code, message, ...(details === undefined ? {} : { details }) }, durationMs: Date.now() - t0 });
  const serialized = JSON.stringify(registered.encode(args));
  if (Buffer.byteLength(serialized) > MAX_REQUEST_BYTES) return fail('request_too_large', 'API upstream request is too large');
  if (prepareDispatch) {
    const refused = await prepareDispatch(registered, serialized);
    if (refused) return fail('dispatch_denied', refused);
  }
  const denied = authorizeDispatch?.(registered, serialized);
  if (denied) return fail('dispatch_denied', denied);
  let res: Response;
  const deadline = AbortSignal.timeout(u.timeoutMs);
  try {
    observe?.('attempted');
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        accept: observe && registered.protocol === 'graphql' ? 'application/graphql-response+json, application/json' : 'application/json',
        ...(u.kind === 'grpc' ? { 'connect-protocol-version': '1' } : {}), ...u.headers },
      body: serialized,
      signal: cancellation ? AbortSignal.any([deadline, cancellation]) : deadline,
      redirect: 'error',
    });
    observe?.('response-observed');
  } catch (e) {
    return fail('unavailable', `upstream ${u.id} unreachable: ${(e as Error).message}`);
  }
  if (observe) return parseWitnessedUpstreamResponse(res, registered.protocol, fail,
    result => ({ success: true, result, durationMs: Date.now() - t0 }), observe);

  // The unprotected admin/public helper retains compatibility with existing response codecs.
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
      return fail('graphql', j.errors.map(e => e && typeof e.message === 'string' ? e.message : 'error').join('; '),
        { errors: j.errors, data: j.data ?? null });
    }
    if (!res.ok) return fail('http_' + res.status, `upstream ${u.id} returned ${res.status}`);
    return { success: true, result: j.data ?? null, durationMs: Date.now() - t0 };
  }
  if (!res.ok) {
    return fail(typeof j.code === 'string' ? j.code : 'http_' + res.status,
      typeof j.message === 'string' ? j.message : `upstream ${u.id} returned ${res.status}`, j.details);
  }
  return { success: true, result: json, durationMs: Date.now() - t0 };
}

function mountWorkload(router: Router, ctx: FeatureContext) {
  const trust = ctx.workloadTrust;
  const network = ctx.net;
  if (!trust?.workloadAudience || !network) return;
  const independent = trust.workloadIndependentAdmission();
  const admissionClient = ctx.workloadAdmissionClient;
  if (independent && (!admissionClient || !ctx.workloadEvidence || !ctx.workloadAudit)) {
    throw new Error('Strict independent admission was configured but not initialized');
  }
  let admitting = false, recovering = 0;
  let admissionState: 'unobserved' | 'available' | 'unavailable' = 'unobserved';
  let admissionObservedAt = -Infinity;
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
  ctx.setWorkloadAdmissionStatus?.(() => performance.now() - admissionObservedAt < 5000 ? admissionState : 'unobserved');
  router.post('/challenge', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!loopback(req.socket.remoteAddress)) return void res.sendStatus(403);
    const input = challengeInput.safeParse(req.body);
    const generation = ctx.reloadState?.().generation;
    if (!input.success || generation === undefined) return void res.sendStatus(400);
    const cfg = ctx.config();
    if (independent && !input.data.operationId) return void res.status(403).json({ error: 'workload-operation-id-required' });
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
      if (independent && !('operationId' in ref)) return void res.status(403).json({ error: 'workload-operation-id-required' });
      const digest = workloadArgumentsDigest(ref)!;
      const challenge = proofs.issue(workload, digest, generation, w => allowed(ctx.config(), w), true,
        'operationId' in ref ? ref.operationId : undefined);
      if (!challenge) return void res.status(403).json({ error: 'workload-not-authorized' });
      res.json(challenge);
    });
    router.post('/status', async (req, res) => {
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
        if (independent) {
          if (!('operationId' in ref)) return void res.status(403).json({ error: 'workload-operation-id-required' });
          if (recovering >= 4) return void res.status(429).json({ error: 'workload-recovery-busy', retryable: false });
          recovering++;
          try {
            const receipt = await admissionClient!.lookup({ ...owner, stream: journal.stream,
              operationKey: workloadOperationKey(owner, ref.operationId) }, journal.admissionFloor());
            if (!trust.workloadKey(binding) || !allowed(ctx.config(), binding) ||
                ctx.reloadState?.().generation !== generation || performance.now() >= verified.until) {
              return void res.status(403).json({ error: 'workload-not-authorized' });
            }
            if (!receipt) {
              const local = journal.lookupOperation(ref.operationId, owner);
              return void (local ? res.status(202).json({ state: 'admission-outcome-unknown', retryable: false }) :
                res.status(404).json({ error: 'execution-not-found' }));
            }
            const local = journal.lookup(receipt.payload.executionId, owner);
            return void res.json({ ...(local ?? { executionId: receipt.payload.executionId, state: 'outcome-unknown',
              evidence: 'recovery-required', externalOutcome: 'unknown', retryable: false }), admission: 'independent-historical' });
          } finally { recovering--; }
        }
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
    if (independent && challenge.format !== 4) return void res.status(403).json({ error: 'workload-operation-id-required' });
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
    let applicationObservation: 'failure' | 'partial' | 'invalid' | undefined;
    const admission: { result?: Exclude<ReturnType<WorkloadExecutionJournal['admit']>, { state: 'new' }> } = {};
    let evidenceUnavailable = false;
    let auditUnavailable = false;
    let independentFailure: 'unavailable' | 'conflict' | 'busy' | 'outcome-unknown' | undefined;
    let historicalId: string | undefined;
    let newIndependentDecision = false;
    const targetMatches = (registered: Registered, encoded: string) => {
      const wire = JSON.parse(encoded);
      const args = registered.protocol === 'graphql' ? wire.variables : wire;
      return registered.url === challenge.target && workloadArgumentsDigest(args) === challenge.argumentsDigest &&
        (challenge.format === 1 || registered.protocol === challenge.protocol) &&
        (binding.format !== 2 || binding.protocol !== 'graphql' || hash(wire.query) === binding.documentDigest);
    };
    const prepareIntent = (registered: Registered) => {
      if (!journal) return false;
      const reservation = ctx.workloadAudit?.reserve();
      if (ctx.workloadAudit && !reservation) throw new WorkloadAuditAdmissionRefused('Independent audit lease is unavailable');
      const { revision } = trust.status();
      if (!revision) return false;
      const evidenceIntent = { protocol: registered.protocol, generation, revision, workload: binding.id,
        domain: challenge.domain, tenant: binding.tenant, subject: binding.subject, operation: challenge.operation };
      if (challenge.format === 4) {
        const result = journal.admit(evidenceIntent, { key: workloadOperationKey(evidenceIntent, challenge.operationId),
          request: workloadOperationRequest(challenge) }, reservation);
        if (result.state !== 'new') {
          admission.result = result;
          return false;
        }
        intent = result.handle;
      } else intent = journal.begin(evidenceIntent, reservation);
      return true;
    };
    const prepareIndependent: PreDispatch | undefined = independent && admissionClient && journal && challenge.format === 4 ?
      async (registered, encoded) => {
        if (!targetMatches(registered, encoded) || !permitted() || controller.signal.aborted ||
            ctx.reloadState?.().generation !== generation) return 'workload-not-authorized';
        if (admitting) {
          independentFailure = 'busy';
          return 'workload-admission-busy';
        }
        admitting = true;
        try {
          const owner = { stream: journal.stream, domain: challenge.domain, tenant: binding.tenant, workload: binding.id,
            subject: binding.subject, operation: challenge.operation, operationKey: workloadOperationKey(challenge, challenge.operationId) };
          const prior = journal.admissionFloor();
          if (!permitted() || controller.signal.aborted || ctx.reloadState?.().generation !== generation) return 'workload-not-authorized';
          journal.checkAdmissionCapacity();
          if (!prepareIntent(registered)) {
            if (admission.result?.state === 'conflict') independentFailure = 'conflict';
            else if (admission.result?.state === 'existing') {
              const seen = await admissionClient.lookup(owner, prior);
              if (seen) historicalId = seen.payload.executionId;
              else independentFailure = 'outcome-unknown';
            }
            return 'workload-admission-already-recorded';
          }
          if (!intent || !permitted() || controller.signal.aborted) return 'workload-not-authorized';
          const claim = await admissionClient.claim({ ...owner, protocol: challenge.protocol,
            requestDigest: workloadOperationRequest(challenge), executionId: intent.executionId }, prior);
          admissionState = 'available';
          admissionObservedAt = performance.now();
          if (claim.disposition === 'historical') {
            historicalId = claim.receipt.payload.executionId;
            return 'workload-admission-already-recorded';
          }
          if (claim.receipt.payload.executionId !== intent.executionId) throw new Error('Independent admission execution ID mismatch');
          journal.installAdmissionFloor({ sequence: claim.receipt.payload.sequence,
            digest: executionAdmissionReceiptDigest(claim.receipt) }, prior);
          // Only the original, nonce-bound network response can arm this one in-memory dispatch.
          newIndependentDecision = true;
          return undefined;
        } catch (error) {
          if (error instanceof WorkloadAuditAdmissionRefused) { auditUnavailable = true; return 'workload-audit-ineligible'; }
          admissionState = 'unavailable';
          admissionObservedAt = performance.now();
          independentFailure = typeof error === 'object' && error && 'status' in error && error.status === 409
            ? 'conflict' : intent ? 'outcome-unknown' : 'unavailable';
          return 'workload-independent-admission-denied';
        } finally { admitting = false; }
      } : undefined;
    try {
      const result = await scheduler.run(binding.tenant, until, controller.signal, () =>
        invokeApiUpstream(cfg, challenge.operation, params, network.fetch, (registered, encoded) => {
          if (!targetMatches(registered, encoded)) return 'workload-dispatch-mismatch';
          const actual: ExecutionContext = { ...approved, target: { ...approved.target, serverId: registered.upstream.id, name: registered.operation },
            generation: ctx.reloadState?.().generation };
          if (!permit.consume(actual, controller.signal)) return 'workload-not-authorized';
          if (!journal) return challenge.format === 4 || independent ? 'workload-not-authorized' : undefined;
          try {
            if (independent) {
              if (!newIndependentDecision || !intent) return 'workload-independent-admission-denied';
              newIndependentDecision = false;
            } else if (!prepareIntent(registered) || !intent) return 'workload-admission-already-recorded';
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
          // No asynchronous gap after final policy, trust and audit checks.
          return !controller.signal.aborted && permitted() ? undefined : 'workload-not-authorized';
        }, controller.signal, state => {
          if (state === 'attempted') attempted = true;
          else if (state === 'response-observed') responseObserved = true;
          else applicationObservation = state === 'application-failure' ? 'failure' : state === 'application-partial' ? 'partial' : 'invalid';
        }, prepareIndependent));
      const out = result.admitted ? result.value : undefined;
      const state = !attempted ? 'not-dispatched' : responseObserved ? 'upstream-response-observed' : 'outcome-unknown';
      if (journal && intent) {
        try { journal.finish(intent, state, out?.success === true, applicationObservation ?? false); }
        catch { evidenceUnavailable = true; }
        if (!evidenceUnavailable && trust.workloadAuditConfigured) {
          // A checkpoint is a distinct assurance layer; failure leaves the recorded tail unsigned.
          try { const state = journal.checkpoint(head => trust.signWorkloadCheckpoint(head)); ctx.noteWorkloadSigning?.(state); }
          catch { ctx.noteWorkloadSigning?.('error'); }
        }
      }
      if (res.destroyed) return;
      if (independentFailure) {
        if (independentFailure === 'conflict') return void res.status(409).json({ error: 'workload-operation-conflict', retryable: false });
        return void res.status(independentFailure === 'busy' ? 429 : 503).json({
          error: 'workload-independent-admission-' + independentFailure, state: 'not-dispatched', retryable: false,
        });
      }
      if (historicalId) {
        if (!permitted()) return void res.status(403).json({ error: 'workload-not-authorized' });
        res.set('Sigilrail-Execution-Id', historicalId);
        return void res.status(202).json({ executionId: historicalId, duplicate: true, admission: 'independent-historical',
          state: 'outcome-unknown', retryable: false });
      }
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
      if (!out.success) return void res.status(502).json({ error: 'workload-upstream-failed', ...evidence, ...(applicationObservation ? { applicationObservation } : {}), externalOutcome: attempted ? 'unknown' : 'not-dispatched' });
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
    router.get('/assurance', (_req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(ctx.workloadAssurance?.() ?? { mode: 'disabled', mayEvaluateProtectedDispatch: false });
    });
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
