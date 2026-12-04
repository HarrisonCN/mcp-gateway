import { parseSignedJson } from '../transport/bounded-json.js';
/**
 * Gateway bootstrap — wires together all subsystems
 */

import type { RuntimeTrust } from '../security/runtime-trust.js';
import { InstanceScope, runInScope } from '../kernel/instance.js';
import { schemaNotice } from '../config/v12-deprecations.js';
import express, { type Request } from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import type { GatewayConfig, McpServerConfig, RequestMetric } from '../utils/types.js';
import { ServerRegistry } from '../registry/index.js';
import { McpProxy, type PreparedSession, type RetiredSession } from '../proxy/index.js';
import { Generations, callGeneration, frozenCopy, serverKey, type ConfigGeneration } from './generation.js';
import { isToolAllowed } from '../utils/tool-filter.js';
import { MetricsCollector, registerMetricSource } from '../monitor/index.js';
import { createApiRouter, serverStateSamples, type ApiRouter, type ToolCallResponse } from './api.js';
import { createOpenAIRouter } from '../bridges/openai.js';
import { createAdminRouter } from './admin.js';
import { createGitopsRouter } from './gitops.js';
import { gitopsEnforced, GITOPS_ENFORCED_MESSAGE } from '../config/gitops.js';
import { createEdgeControlRouter } from './edge-control.js';
import { loadFailureOf, loadFeature, loadRecord, ModuleFailures } from './kernel-runtime.js';
import { Telemetry, setCurrentTelemetry } from '../observability/telemetry.js';
import { FEATURE_MANIFEST } from '../features/manifest.js';
import { createFeatureRouter, featureSections, principalOf, clientIdOf, isFeatureActive, type FeatureRouter } from './features.js';
import { clientPrincipal, deniedPrincipal, systemPrincipal, type Principal } from '../auth/authorizer.js';
import { deprecate } from '../utils/deprecations.js';
import { nodeDeprecation } from '../config/v16-deprecations.js';
import { createA2ARouter } from '../bridges/a2a.js';
import { ServerSupervisor, type SessionSecurity } from './supervisor.js';
import { createLiveRouter, type LiveRouter } from './live.js';
import { corsMiddleware } from '../middleware/cors.js';
import { requestIdMiddleware } from '../middleware/request-id.js';
import { createErrorHandler, notFoundHandler } from '../middleware/error-handler.js';
import { dashboardCsp, securityHeadersMiddleware } from '../security/headers.js';
import { OpsTimeline, TraceStore, buildTrace, createOpsConsoleRouter, emitOpsEvent, explainDenial as explainOpsDenial, lineageOf, opsSettings } from './ops-console.js';
import { decisionOf as decisionOfData } from './invoker.js';
import { crossSiteGuardMiddleware, defaultAllowedHosts, effectiveRebindingProtection, hostCheckMiddleware, ipAllowlistMiddleware, LOOPBACK_ORIGIN_PATTERN } from '../security/network.js';
import { configureRedaction } from '../security/redact.js';
import { experimentalFeatureWarnings, insecureBindError, securityWarnings } from '../security/posture.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { VERSION } from '../utils/version.js';
import { McpEndpoint } from '../mcp/endpoint.js';
import { SqliteAuditStore } from '../monitor/audit.js';
import { AuditExporter, type ExporterStats } from '../monitor/siem.js';
import { createStateStore, type StateStore } from '../state/index.js';
import { createTracer, NOOP_TRACER, type Tracer } from '../observability/tracing.js';
import { ToolInvoker } from './invoker.js';
import { LoadBalancer, expandReplicas } from './balancer.js';
import { SmartRouter } from './routing.js';
import { SecretManager } from '../secrets/index.js';
import { Federation } from './federation.js';
import { ComplianceEngine } from '../policy/compliance.js';
import { ToolDescriptionGuard } from '../policy/tool-descriptions.js';
import { PortalStore } from '../portal/index.js';
import { ToolCache } from './cache.js';
import { ReplayRecorder } from './replay.js';
import { UsageMeter } from './usage.js';
import { membershipsOf, resolveTenant } from '../auth/tenants.js';
import { Catalog, InstalledServers, buildServerConfig, type InstallRequest } from '../catalog/index.js';
import { ChainService } from '../orchestration/service.js';
import { MtlsManager } from '../security/mtls.js';
import type { PqTlsSettings } from '../security/pq-transport.js';
import { compileRuntimeUpstreamPolicy } from '../security/runtime-upstream-policy.js';
import { PqTlsSchema } from '../features/schemas/pq-tls.js';
import { CostLedger, costsRouter } from '../costs/index.js';
import { PluginHost, type GatewayPlugin, type PluginSource } from '../plugins/index.js';
import { PROTECTED_RESOURCE_METADATA_PATH, protectedResourceMetadata } from '../auth/oauth.js';
import { createControlPlaneRouter, DataPlaneSync, roleOf } from './control-plane.js';
import { diffAgainst, portableConfig, prepareConfig } from './admin.js';
import { validateConfig } from '../config/loader.js';
import { StageTimer } from './stages.js';
import { ERR_OVERLOADED, OverloadController } from './overload.js';
import type { AuthedRequest } from '../auth/middleware.js';
import type { RequestHandler } from 'express';

function findDashboard(): string | undefined {
  // src/gateway → ../../dashboard (tsx) and dist/gateway → ../../dashboard (built)
  const here = dirname(fileURLToPath(import.meta.url));
  const file = resolve(here, '../../dashboard/index.html');
  return existsSync(file) ? file : undefined;
}

/** 13.2.0: phases of a hot reload (fault injection points, see {@link Gateway.faults}). */
export type ReloadPhase =
  | 'prepare:catalog'
  | 'prepare:plugins'
  | 'prepare:modules'
  | 'prepare:servers'
  | 'commit:router'
  | 'commit:modules'
  | 'commit:plugins'
  | 'commit:servers'
  | 'commit:final';

export interface GatewayOptions {
  /** Use this state store instead of building one from `config.state` (embedding / custom backends). */
  stateStore?: StateStore;
  /** Plugins supplied in code (run before the ones from `config.plugins`). */
  plugins?: PluginSource[];
  /** Re-read the config from its source (enables `POST /api/v1/admin/reload`; set by the CLI). */
  reloadFromDisk?: () => Promise<GatewayConfig>;
}

/** 13.3.0: default `health.restartAfter`. */
export const DEFAULT_RESTART_AFTER = 3;

function pqTlsSettings(config: GatewayConfig): PqTlsSettings | undefined {
  const p = config.postQuantumTls && PqTlsSchema.parse(config.postQuantumTls);
  return p?.mode === 'off' && !p.runtimePolicy ? undefined : p;
}

function upstreamTlsFor(config: GatewayConfig, pq = pqTlsSettings(config), tlsRevision = 0): MtlsManager {
  const mtls = frozenCopy(config.mtls);
  const base = config.configDir ?? process.cwd();
  return new MtlsManager(() => mtls, () => base, Date.now, compileRuntimeUpstreamPolicy(pq, tlsRevision));
}

export class Gateway {
  private readonly app = express();
  private readonly server: Server = createServer(this.app);
  private readonly registry: ServerRegistry;
  /** 17.1.0: `policy.toolDescriptions` — scans and change-tracks tool descriptions before they are registered. */
  private readonly toolDescriptions: ToolDescriptionGuard;
  private readonly proxy: McpProxy;
  private readonly metrics: MetricsCollector;
  private auditExporter?: AuditExporter;
  private onMetric?: (m: RequestMetric) => void;
  private readonly supervisor: ServerSupervisor;
  private router?: ApiRouter;
  private mcp?: McpEndpoint;
  private live?: LiveRouter;
  /** Data-plane config sync (7.0, `controlPlane.role: data`). */
  dataPlane?: DataPlaneSync;
  /** 14.1.0: control-plane router (its `rollout` coordinator feeds the cluster metrics). */
  controlPlaneRouter?: ReturnType<typeof createControlPlaneRouter>;
  private cors: express.RequestHandler;
  private ipFilter?: express.RequestHandler;
  private jsonParser: express.RequestHandler;
  /** 5.2: cleanups registered by feature modules. */
  private stopWorkloadAudit?: () => Promise<void>;
  private readonly featureStops: Array<() => void | Promise<void>> = [];
  /** 10.9: feature router (mounts modules that become active on reload). */
  private featureRouter?: FeatureRouter;

  /** 13.2.0: the config of the running call's pinned generation, else the current config. */
  private cfgNow(): GatewayConfig {
    return (callGeneration.getStore()?.config as GatewayConfig | undefined) ?? this.config;
  }

  /** 13.2.0: the committed config generation (number, frozen config snapshot, servers, plugins). */
  get generation(): ConfigGeneration {
    return this.gens.current;
  }

  /** 13.2.0: generation bookkeeping (current id, generations still alive because calls pin them). */
  generations(): { current: number; alive: number; pinned: Record<string, number>; committed: number; rollbacks: number } {
    return { ...this.gens.stats(), committed: this.gens.committed, rollbacks: this.rollbacks };
  }

  /** Snapshot of the running config for the next generation. */
  private snapshot(): Omit<ConfigGeneration, 'id' | 'committedAt'> {
    const config = frozenCopy(this.config);
    const servers = new Map(
      expandReplicas(this.withInstalled(this.config.servers))
        .filter((s) => s.enabled !== false)
        .map((s) => [s.id, frozenCopy(s)] as const),
    );
    return { config, servers, upstreamTlsRevision: this.upstreamSecurity.tlsRevision, plugins: Object.freeze([...this.plugins.list()]) };
  }

  /** Current principal of a client id (11.1): api-key scope + tenants re-resolved; unknown or unresolvable ids may call nothing. */
  principalFor(clientId: string | undefined): Principal {
    const r = this.router?.resolveClient(clientId);
    return r?.known ? clientPrincipal(clientId, r.scope) : deniedPrincipal(clientId);
  }
  private readonly reloadLock = new Mutex();
  /** 13.2.0: committed config generations (immutable snapshots); calls pin one. */
  private gens!: Generations;
  /**
   * 13.2.0 fault injection (tests / chaos drills): a function per reload phase, called when the reload reaches it; a
   * throw fails the reload there. Phases: prepare:catalog, prepare:plugins, prepare:modules, prepare:servers,
   * commit:router, commit:modules, commit:plugins, commit:servers, commit:final.
   */
  faults?: Partial<Record<ReloadPhase, () => void>>;
  /** Developer portal keys (3.8). */
  readonly portal: PortalStore;
  /** Peer gateways (3.6). */
  federation?: Federation;
  /** Secret providers, resolution and rotation (3.5). */
  readonly secrets: SecretManager;
  private started = false;
  private stopping?: Promise<void>;
  private stateStore?: StateStore;
  private tracer: Tracer = NOOP_TRACER;
  private invoker?: ToolInvoker;
  /** Per-gateway upstream TLS policy, SPIFFE identity and connection pools. */
  private upstreamSecurity: SessionSecurity & { upstreamTls: MtlsManager };
  get mtls(): MtlsManager {
    return this.upstreamSecurity.upstreamTls;
  }
  /** 4.3: cost accounting and budgets. */
  readonly costs = new CostLedger(() => this.cfgNow().costs);
  /** 4.2: tool chains. */
  readonly chains = new ChainService({
    config: () => this.config.chains,
    invoke: (serverId, name, params, clientId, via, scope) =>
      this.invoker!.invoke({ serverId, name, kind: 'tool', method: 'tools/call', params, clientId, principal: clientPrincipal(clientId, scope), via, timeoutMs: this.registry.getServer(serverId)?.timeout }),
  });
  private readonly plugins = new PluginHost({
    resolveSecret: (ref, plugin) => this.secrets.get(ref, { user: `plugin:${plugin}` }),
    tenantOf: (clientId, serverId) => {
      if (!this.config.tenants?.length) return undefined;
      const ms = membershipsOf(this.config.tenants, clientId);
      // 14.2.0: the acting tenant of the call (not simply the first membership)
      const t = serverId ? resolveTenant(this.config.tenants, this.config.tenancy, clientId, serverId).tenant : ms[0]?.tenant;
      const m = ms.find((x) => x.tenant === t) ?? ms[0];
      return m ? { id: m.tenant, name: m.name, role: m.role } : undefined;
    },
  });
  private readonly catalog = new Catalog(() => this.config.catalog, () => this.config.configDir);
  private readonly installed = new InstalledServers(() => {
    const f = this.config.catalog?.serversFile;
    return f ? resolve(this.config.configDir ?? process.cwd(), f) : undefined;
  });

  constructor(
    private config: GatewayConfig,
    private readonly options: GatewayOptions = {},
  ) {
    this.overload.configure(config.overload ?? {});
    this.registry = new ServerRegistry(config.health?.intervalMs ?? 30_000);
    this.toolDescriptions = new ToolDescriptionGuard(() => this.cfgNow().policy?.toolDescriptions);
    this.registry.setToolGuard((serverId, tools) => this.toolDescriptions.apply(serverId, tools));
    this.upstreamSecurity = { tlsRevision: 0, upstreamTls: upstreamTlsFor(config) };
    this.proxy = new McpProxy({
      stdio: () => ({ envPassthrough: this.config.security?.stdioEnvPassthrough, baseDir: this.config.configDir }),
    });
    this.metrics = new MetricsCollector(config.monitor);
    this.portal = new PortalStore(() => this.config.portal, {
      baseDir: () => this.config.configDir,
      onChange: () => this.router?.update(this.withPortalKeys(this.config)),
    });
    this.secrets = new SecretManager(() => this.config.secrets, { baseDir: () => this.config.configDir });
    this.supervisor = new ServerSupervisor(this.proxy, this.registry, {
      reconnect: config.reconnect,
      security: () => this.upstreamSecurity,
      prepare: (c) => (SecretManager.usesSecrets(c) ? this.secrets.resolveServer(c) : Promise.resolve(c)),
    });
    this.cors = corsMiddleware({ origins: this.corsOrigins(config) });
    this.jsonParser = express.json({ limit: this.maxBodyBytes() });
    configureRedaction(config.security?.redactPatterns);
    this.gens = new Generations(this.snapshot());
    this.ipFilter = config.security?.ipAllowlist ? ipAllowlistMiddleware(config.security.ipAllowlist) : undefined;
  }

  private maxBodyBytes(): number {
    return this.config.security?.maxBodyBytes ?? 10 * 1024 * 1024;
  }

  /** Host header patterns to enforce (undefined = no check). */
  private allowedHosts(): readonly string[] | undefined {
    const sec = this.config.security;
    if (sec?.allowedHosts) return sec.allowedHosts;
    return effectiveRebindingProtection(this.config) ? defaultAllowedHosts(this.config.host) : undefined;
  }

  /** CORS origins: configured, else `*` — or only loopback origins while DNS-rebinding protection is on (10.2). */
  private corsOrigins(config: GatewayConfig = this.config): string[] {
    return config.cors?.origins ?? (effectiveRebindingProtection(config) ? [LOOPBACK_ORIGIN_PATTERN] : ['*']);
  }

  private applyTrustProxy(): void {
    const tp = this.config.security?.trustProxy ?? false;
    try {
      this.app.set('trust proxy', tp);
    } catch (err) {
      throw new Error(`Invalid security.trustProxy: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 14.0.0: this gateway's module state (F3) — entered for start / reload / stop and every HTTP request. */
  readonly instanceScope = new InstanceScope();

  async start(): Promise<void> {
    return runInScope(this.instanceScope, () => this.startInScope().catch(async error => {
      await this.stopWorkloadAudit?.();
      throw error;
    }));
  }

  private async startInScope(): Promise<void> {
    if (this.started) throw new Error('Gateway already started');
    const insecure = insecureBindError(this.config);
    if (insecure) throw new Error(insecure);
    if (this.config.runtimeTrust && this.config.auth?.strategy !== 'api-key') {
      throw new Error('Runtime trust requires API-key authentication');
    }
    const runtimeTrust: RuntimeTrust | undefined = this.config.runtimeTrust
      ? new (await import('../security/runtime-trust.js')).RuntimeTrust(this.config.runtimeTrust.settingsFile) : undefined;
    if (runtimeTrust?.workloadAudience && this.config.host !== '127.0.0.1') {
      throw new Error('Workload proof ingress requires explicit IPv4 loopback binding');
    }
    const evidenceFile = this.config.runtimeTrust?.workloadEvidenceFile;
    if ((runtimeTrust?.workloadAuditConfigured || runtimeTrust?.workloadEvidenceStream) && !evidenceFile) throw new Error('A workload audit signer requires a local execution journal');
    if (evidenceFile && !runtimeTrust?.workloadAudience) throw new Error('Workload evidence requires witnessed workload ingress');
    const workloadEvidence = evidenceFile
      ? new (await import('../security/workload-execution-journal.js')).WorkloadExecutionJournal(evidenceFile, false, runtimeTrust?.workloadEvidenceStream) : undefined;
    const continuity = runtimeTrust?.workloadAuditContinuity();
    let workloadAdmissionClient: ReturnType<typeof import('../security/execution-admission-service.js').bindExecutionAdmissionClients> | undefined;
    let acceptingAudit = true;
    let auditTick: NodeJS.Timeout | undefined;
    let auditController: import('../security/workload-audit-controller.js').WorkloadAuditController | undefined;
    if (continuity) {
      // Commission only after independently anchoring a real checkpoint. Bind to the actual verified local prefix
      // before resources are opened or any protected route is exposed.
      if (!workloadEvidence) throw new Error('Audit continuity requires local execution evidence');
      try {
        const { checkExecutionWitnessCoverage, fetchExecutionWitnessHead, submitExecutionWitnessCheckpointObject } =
          await import('../security/execution-witness-service.js');
        const { protectedText } = await import('../security/trust-service-io.js');
        const floor = continuity.retainedReceiptFile ? JSON.parse(protectedText(continuity.retainedReceiptFile, 8192, false)) : undefined;
        const startupHead = await checkExecutionWitnessCoverage(continuity.readerFile, workloadEvidence.exportLocal().checkpoints, floor);
        const admission = runtimeTrust?.workloadIndependentAdmission();
        if (admission && runtimeTrust) {
          const { bindExecutionAdmissionClients, executionAdmissionClientRoots } = await import('../security/execution-admission-service.js');
          const { ed25519PublicKey } = await import('../security/pq.js');
          const writer = executionAdmissionClientRoots(admission.writerFile), reader = executionAdmissionClientRoots(admission.readerFile);
          const auditReader = JSON.parse(protectedText(continuity.readerFile, 16384, true));
          const key = reader.roots.publicKey;
          runtimeTrust.assertIndependentAdmissionKey(key);
          if (JSON.stringify(writer.roots) !== JSON.stringify(reader.roots) || key.mldsa.pub === auditReader.publicKey.mldsa.pub ||
              ed25519PublicKey(key.ed25519).equals(ed25519PublicKey(auditReader.publicKey.ed25519)) ||
              reader.roots.stream !== workloadEvidence.stream || writer.endpoint.port !== reader.endpoint.port ||
              writer.endpoint.caFile !== reader.endpoint.caFile || writer.endpoint.tokenFile === reader.endpoint.tokenFile ||
              reader.endpoint.port === auditReader.endpoint.port) throw new Error('Independent admission client and audit pins conflict');
          workloadAdmissionClient = bindExecutionAdmissionClients(writer, reader);
        }
        if (continuity.continuous) {
          if (startupHead.payload.format !== 2) throw new Error('Continuous audit requires a live-signer witness receipt');
          const { WorkloadAuditController } = await import('../security/workload-audit-controller.js');
          const c = continuity.continuous;
          auditController = new WorkloadAuditController(workloadEvidence, {
            read: previous => fetchExecutionWitnessHead(continuity.readerFile,
              previous && previous.payload.sequence >= startupHead.payload.sequence ? previous : startupHead),
            submit: checkpoint => submitExecutionWitnessCheckpointObject(c.writerFile, checkpoint),
          }, c);
          if (!await auditController.start()) throw new Error('Continuous audit cannot install the commissioned head');
        }
      } catch {
        await auditController?.stop();
        throw new Error('Independent audit continuity check failed before Gateway startup');
      }
    }
    const auditConfig = continuity?.continuous;
    let stoppingAudit: Promise<void> | undefined;
    if (auditController && auditConfig && workloadEvidence && runtimeTrust) {
      this.stopWorkloadAudit = () => stoppingAudit ??= (async () => {
        acceptingAudit = false;
        clearInterval(auditTick);
        // Best effort, before stopping the live signer, with admission already disabled.
        if (auditTick) {
          try {
            workloadEvidence.checkpoint(head => runtimeTrust.signWorkloadCheckpoint(head), 0);
            await auditController?.refresh();
          } catch { /* Leave committed, unpublished evidence for recovery. */ }
        }
        await auditController?.stop();
      })();
    }
    const workloadAudit = auditController && auditConfig ? { reserve: () => {
      const lease = acceptingAudit ? auditController?.lease() : undefined;
      return lease ? { receiptSequence: lease.sequence, receiptDigest: lease.receiptDigest,
        maxUnanchoredEvents: auditConfig.maxUnanchoredEvents, maxUnanchoredAgeMs: auditConfig.maxUnanchoredAgeMs,
        maxUnsignedEvents: auditConfig.maxUnsignedEvents, maxUnsignedAgeMs: auditConfig.maxUnsignedAgeMs } : undefined;
    } } : undefined;
    let signingState: 'unobserved' | 'recorded' | 'capacity-exhausted' | 'signer-ineligible' | 'error' = 'unobserved';
    const noteWorkloadSigning = (state: typeof signingState | 'not-due') => {
      if (state !== 'not-due') signingState = state;
    };
    let workloadAdmissionStatus: () => 'unobserved' | 'available' | 'unavailable' = () => 'unobserved';
    const workloadAssurance = () => {
      const currentTrust = runtimeTrust?.status().fresh ?? false;
      const witness = auditController?.diagnostics();
      const admission = runtimeTrust?.workloadIndependentAdmission() ? workloadAdmissionStatus() : 'disabled';
      let localEvidence, storageHeadroom: boolean | null = null;
      try {
        localEvidence = workloadEvidence?.auditState();
        if (admission !== 'disabled' && workloadEvidence) {
          storageHeadroom = false;
          workloadEvidence.checkAdmissionCapacity();
          storageHeadroom = true;
        }
      } catch { /* Reports unavailable, never healthy by default. */ }
      return { mode: auditController ? 'continuous-witness' : continuity ? 'startup-witness' : workloadEvidence ? 'local' : 'disabled',
        recordingAvailable: Boolean(localEvidence), trustFresh: currentTrust, signing: signingState,
        witnessFresh: witness?.fresh ?? false, witnessFailure: witness?.lastFailure ?? null, admissionLastObserved: admission, storageHeadroom,
        mayEvaluateProtectedDispatch: currentTrust && Boolean(localEvidence) && (!auditController || Boolean(witness?.fresh)) &&
          (admission === 'disabled' || (admission === 'available' && storageHeadroom === true)),
        recordedSequence: localEvidence?.sequence ?? 0, signedSequence: localEvidence?.checkpointedThrough ?? 0,
        anchoredSequence: localEvidence?.receipt?.payload.sequence ?? 0,
      };
    };
    this.started = true;
    logger.setLevel(this.config.logLevel ?? 'info');
    this.stateStore = this.options.stateStore ?? createStateStore(this.config.state, this.config.configDir ?? process.cwd());
    const shared = this.stateStore.kind === 'memory' ? undefined : { store: this.stateStore, failureMode: this.config.state?.failureMode };
    if (shared) {
      try {
        await this.stateStore.ping();
        logger.info(`Shared state store: ${this.stateStore.kind}`);
      } catch (err) {
        logger.warn(
          `Shared state store (${this.stateStore.kind}) is not reachable yet: ${err instanceof Error ? err.message : String(err)}` +
            ` — failing ${this.config.state?.failureMode ?? 'open'} until it is`,
        );
      }
    }

    try {
      await this.plugins.set(await PluginHost.build(this.config.plugins, this.options.plugins, this.config.configDir, this.config.pluginTrust));
    } catch (err) {
      this.started = false;
      if (!this.options.stateStore) await this.stateStore.close().catch(() => undefined);
      await this.stopWorkloadAudit?.();
      throw err;
    }
    this.mtls.start();
    if (this.plugins.size > 0) logger.info(`Plugins: ${this.plugins.list().map((p) => p.name).join(', ')}`);
    // 13.2.0: generation 1 = the config the gateway started with, with its plugin instances.
    this.gens = new Generations(this.snapshot());

    this.tracer = await createTracer(this.config.observability?.tracing);
    if (this.tracer.enabled) logger.info(`Tracing enabled (${this.config.observability?.tracing?.exporter ?? 'otlp-http'})`);
    this.setupTelemetry();
    registerMetricSource('authz', () => [
      '# HELP mcp_gateway_authz_denials_total Calls refused by the central authorizer',
      '# TYPE mcp_gateway_authz_denials_total counter',
      `mcp_gateway_authz_denials_total ${this.invoker?.authzDenials ?? 0}`,
      '# HELP mcp_gateway_reroute_denials_total Rerouted calls refused by the final authorization (13.1)',
      '# TYPE mcp_gateway_reroute_denials_total counter',
      `mcp_gateway_reroute_denials_total ${this.invoker?.rerouteDenials ?? 0}`,
      '# HELP mcp_gateway_module_failure_denials_total Calls refused because a fail-closed feature module failed (13.1)',
      '# TYPE mcp_gateway_module_failure_denials_total counter',
      `mcp_gateway_module_failure_denials_total ${this.invoker?.moduleFailureDenials ?? 0}`,
      '# HELP mcp_gateway_degraded_calls_total Calls answered while a degrade-policy feature module was failed (13.1)',
      '# TYPE mcp_gateway_degraded_calls_total counter',
      `mcp_gateway_degraded_calls_total ${this.invoker?.degradedCalls ?? 0}`,
      ...(runtimeTrust ? [
        `mcp_gateway_runtime_trust_fresh ${Number(runtimeTrust.status().fresh)}`,
        `mcp_gateway_runtime_trust_revision ${runtimeTrust.status().revision}`,
      ] : []),
      ...(auditController && workloadEvidence ? (() => {
        const fresh = auditController.lease();
        const lines = [`mcp_gateway_workload_audit_witness_fresh ${Number(Boolean(fresh))}`];
        try {
          const state = workloadEvidence.auditState();
          const anchored = state.receipt?.payload.sequence ?? 0;
          return [...lines, 'mcp_gateway_workload_audit_recording_available 1',
            `mcp_gateway_workload_audit_recorded_sequence ${state.sequence}`,
            `mcp_gateway_workload_audit_signed_sequence ${state.checkpointedThrough}`,
            `mcp_gateway_workload_audit_anchored_sequence ${anchored}`,
            `mcp_gateway_workload_audit_unanchored_events ${Math.max(0, state.sequence - anchored)}`,
            `mcp_gateway_workload_audit_publication_pending ${Number(Boolean(state.pendingCheckpoint))}`];
        } catch { return [...lines, 'mcp_gateway_workload_audit_recording_available 0']; }
      })() : []),
    ]);
    // 14.8.0: the incident timeline listens from the start (restarts, config applies, revocations, circuits, regions)
    this.opsTimeline = new OpsTimeline(() => opsSettings(this.config).timelineBuffer);
    this.featureStops.push(() => this.opsTimeline?.stop());
    if (auditController && auditConfig && workloadEvidence && runtimeTrust) {
      const flush = () => {
        try {
          noteWorkloadSigning(workloadEvidence.checkpoint(head => runtimeTrust.signWorkloadCheckpoint(head), auditConfig.signAfterMs));
        } catch { noteWorkloadSigning('error'); }
      };
      auditTick = setInterval(flush, Math.min(1000, auditConfig.signAfterMs));
      auditTick.unref();
      this.featureStops.push(() => this.stopWorkloadAudit?.());
    }
    if (runtimeTrust) this.featureStops.push(() => runtimeTrust.stop());
    if (runtimeTrust) runtimeTrust.start();
    this.invoker = new ToolInvoker({
      runtimeTrust,
      proxy: this.proxy,
      metrics: this.metrics,
      onTrace: (t) => {
        if (opsSettings(this.config).enabled) this.traceStore.add(buildTrace(t, this.config));
      },
      tracer: () => this.tracer,
      telemetry: this.telemetry,
      // 13.2.0: every config read of a call resolves in the generation the call pinned (cfgNow / callGeneration).
      requestLog: () => this.cfgNow().monitor?.requestLog !== false,
      policy: () => this.cfgNow().policy,
      plugins: this.plugins,
      pluginList: () => callGeneration.getStore()?.plugins ?? this.plugins.list(),
      toolInfo: (serverId, tool) => this.registry.getTools(serverId).find((t) => t.name === tool),
      generations: this.gens,
      cache: new ToolCache(() => this.cfgNow().cache),
      recorder: new ReplayRecorder(() => this.cfgNow().replay),
      usage: new UsageMeter(() => this.cfgNow().quotas),
      costs: this.costs,
      stages: this.stages,
      tenantsOf: (clientId) => {
        const tenants = this.cfgNow().tenants;
        return tenants?.length ? membershipsOf(tenants, clientId).map((m) => m.tenant) : [];
      },
      tenantFor: (clientId, serverId) => {
        const c = this.cfgNow();
        return c.tenants?.length ? resolveTenant(c.tenants, c.tenancy, clientId, serverId) : {};
      },
      secrets: this.secrets,
      serverConfig: (id) => {
        const g = callGeneration.getStore();
        return g ? g.servers.get(id) : this.registry.getServer(id);
      },
      serverKey: (id) => {
        const generation = callGeneration.getStore();
        return serverKey(generation?.servers.get(id), generation?.upstreamTlsRevision);
      },
      compliance: new ComplianceEngine(() => this.cfgNow().compliance),
      config: () => this.cfgNow(),
      exposed: (serverId, tool) => {
        const pinned = callGeneration.getStore()?.servers.get(serverId);
        return pinned ? !this.registry.isStaged(serverId) && !this.registry.isToolHidden(serverId, tool) && isToolAllowed(tool, pinned.tools) : this.registry.isToolExposed(serverId, tool);
      },
      moduleFailure: (id) => (this.featureRouter ? this.featureRouter.failureOf(id) : loadFailureOf(id)),
      staged: (id) => this.registry.isStaged(id),
      federation: (this.federation = new Federation({
        config: () => this.config.federation,
        version: VERSION,
        localServers: () =>
          this.registry
            .getAllServers()
            .filter((s) => s.enabled !== false && !s.replicaOf)
            .map((s) => ({
              id: s.id,
              name: s.name,
              status: this.invoker?.balancer?.anyConnected(s.id) ?? this.proxy.isConnected(s.id) ? 'online' : (this.registry.getHealth(s.id)?.status ?? 'offline'),
              tools: this.registry.getTools(s.id).filter((t) => this.registry.isToolExposed(s.id, t.name)).map((t) => t.name),
            })),
      })),
      router: new SmartRouter(() => this.cfgNow().routing, { isConnected: (id) => this.proxy.isConnected(id) && !this.registry.isStaged(id) }),
      balancer: new LoadBalancer({
        servers: () => this.registry.getAllServers(),
        isConnected: (id) => this.proxy.isConnected(id) && !this.registry.isStaged(id),
        healthStatus: (id) => this.registry.getHealth(id)?.status,
      }),
    });

    // Builds auth/rate-limit; throws on insecure misconfiguration (fail closed)
    this.router = createApiRouter(this.withPortalKeys(this.config), this.registry, this.proxy, this.metrics, {
      stages: this.stages,
      admit: this.admitFor('rest'),
      // 14.8.0: denial explanations in refused-call error data — admin flag + operator callers only
      explainDenial: (req, call, err) => {
        const st = opsSettings(this.config);
        if (!st.enabled || !st.explainDenials || !this.router?.isOperator(req)) return undefined;
        const data = err.data && typeof err.data === 'object' ? (err.data as Record<string, unknown>) : {};
        return explainOpsDenial(call, decisionOfData(data), data, err.message, this.config);
      },
      perf: () => this.perfReport(),
      portal: this.portal,
      supervisor: this.supervisor,
      isShuttingDown: () => this.stopping !== undefined,
      shared,
      invoker: this.invoker,
      onTenantsChanged: () => this.mcp?.refreshClients(),
      secrets: {
        providers: () => this.secrets.providerList(),
        status: () => this.secrets.status() as unknown as Array<Record<string, unknown>>,
        rotationSeconds: () => this.config.secrets?.rotation?.intervalSeconds,
        rotate: () => this.rotateSecrets(),
      },
      catalog: {
        installEnabled: () => this.catalog.installEnabled(),
        entries: () =>
          this.catalog.list().map((e) => ({
            ...e,
            installed: this.withInstalled(this.config.servers).filter((s) => s.tags?.includes(`catalog:${e.id}`)).map((s) => s.id),
          })),
        install: (id, req) => this.installFromCatalog(id, req),
        uninstall: (id) => this.uninstallCatalogServer(id),
        installedIds: () => this.installed.list().map((s) => s.id),
      },
    });

    this.app.disable('x-powered-by');
    this.applyTrustProxy();
    // 14.0.0: every request runs in this gateway's instance scope (per-instance module state, F3)
    this.app.use((_req, _res, next) => runInScope(this.instanceScope, next));
    this.app.use(requestIdMiddleware);
    this.app.use(securityHeadersMiddleware(() => this.config.security));
    // Network guards first: nothing else (not even CORS preflights) runs for
    // a disallowed client address or Host header.
    this.app.use((req, res, next) => (this.ipFilter ? this.ipFilter(req, res, next) : next()));
    this.app.use(hostCheckMiddleware(() => this.allowedHosts()));
    this.app.use(crossSiteGuardMiddleware(() => effectiveRebindingProtection(this.config), () => this.config.cors?.origins));
    // 7.0 data plane: the admin API lives on the control plane; nothing is served before the first config arrives.
    if (roleOf(this.config) === 'data') {
      const cp = this.config.controlPlane!;
      this.dataPlane = new DataPlaneSync({
        config: cp,
        apply: async (raw) => {
          this.preApplyOnline = this.serverCounts().online;
          await this.applyPulledConfig(raw);
        },
        servers: () => this.serverCounts(),
        // 14.1.0: post-apply health check — a config that leaves every upstream offline (when some were online before
        // it was applied) is rolled back locally and reported to the control plane as a failed generation
        healthCheck: () => this.postApplyHealthy(Math.min(5_000, Math.floor((cp.pullIntervalMs ?? 10_000) / 2))),
      });
      const dp = this.dataPlane;
      this.app.use((req, res, next) => {
        if (req.path === '/api/v1/admin' || req.path.startsWith('/api/v1/admin/')) {
          return void res.status(403).json({ error: 'Forbidden', message: `This gateway is a data plane; the admin API is served by the control plane (${cp.url})`, controlPlane: cp.url });
        }
        if (dp.ready || req.path === '/' || req.path === '/api/v1/health' || req.path === '/api/v1/health/live' || req.path === '/api/v1/data-plane') return next();
        res.status(503).set('Retry-After', '5').json({ error: 'Service Unavailable', message: 'Data plane is waiting for its first config from the control plane', controlPlane: cp.url });
      });
    }
    // Plugin onRequest hooks: after the network guards, before CORS, auth and routes.
    const pluginMiddleware = this.plugins.middleware();
    this.app.use((req, res, next) => (this.plugins.size > 0 ? pluginMiddleware(req, res, next) : next()));
    // Previously an inline handler joined multiple origins into one
    // Access-Control-Allow-Origin value, which browsers reject.
    // Indirection so CORS origins can be hot reloaded.
    this.app.use((req, res, next) => this.cors(req, res, next));

    // OAuth 2.1 Protected Resource Metadata (RFC 9728), public. Served at the
    // root well-known URL and at the path-suffixed form for the MCP endpoint.
    const mcpPath = () => this.config.mcp?.path ?? '/mcp';
    this.app.get([PROTECTED_RESOURCE_METADATA_PATH, `${PROTECTED_RESOURCE_METADATA_PATH}/*`], (req, res, next) => {
      const auth = this.config.auth;
      if (auth?.strategy !== 'oauth2' || !auth.oauth) return next();
      const suffix = req.path.slice(PROTECTED_RESOURCE_METADATA_PATH.length);
      if (suffix && suffix !== mcpPath()) return next();
      res.set('Cache-Control', 'public, max-age=300');
      res.json(protectedResourceMetadata(auth.oauth, req, mcpPath()));
    });

    // Downstream MCP endpoint (parses its own body so JSON errors become JSON-RPC errors).
    if (this.config.mcp?.enabled !== false) {
      const router = this.router;
      this.mcp = new McpEndpoint(this.config.mcp, {
        registry: this.registry,
        proxy: this.proxy,
        metrics: this.metrics,
        authenticate: router.authenticate,
        takeRateLimit: (req) => router.takeRateLimit(req),
        corsOrigins: () => this.config.cors?.origins,
        resolveClient: (clientId) => router.resolveClient(clientId),
        requestLog: () => this.config.monitor?.requestLog !== false,
        strictOrigins: () => effectiveRebindingProtection(this.config),
        maxBodyBytes: () => this.maxBodyBytes(),
        maxArgumentsBytes: () => this.config.security?.maxToolArgumentsBytes ?? 0,
        sessionStore: shared?.store,
        invoker: this.invoker,
        chains: this.chains,
        admit: this.admitFor('mcp'),
      });
      this.app.use(this.mcp.router());
    }

    if (runtimeTrust?.workloadAudience) {
      this.app.use('/api/v1/workload/api-upstreams', express.raw({ type: 'application/json', limit: 16 * 1024, inflate: false }),
        (req, res, next) => {
          if (!Buffer.isBuffer(req.body)) return void res.sendStatus(415);
          try { req.body = parseSignedJson(req.body); }
          catch { return void res.status(400).json({ error: 'invalid-workload-json' }); }
          next();
        });
    }
    this.app.use((req, res, next) => this.jsonParser(req, res, next));

    // Live dashboard data: GET /api/v1/stats and the /api/v1/events SSE stream.
    this.live = createLiveRouter(this.metrics, this.registry, { authenticate: this.router.authenticate });
    this.app.use('/api/v1', this.live);
    this.app.use(
      '/api/v1',
      createAdminRouter({
        config: () => this.config,
        apply: (next) => this.reload(next),
        reloadFromDisk: this.options.reloadFromDisk,
        authenticate: this.router.authenticate,
        isOperator: (req) => this.router!.isOperator(req),
        store: () => this.stateStore as unknown as { kind: string; stats?: () => unknown; compact?: () => void } | undefined,
      }),
    );
    // 14.7.0: GitOps — signed releases, enforcement, drift detection (controlPlane.gitops)
    const gitops = createGitopsRouter({
      config: () => this.config,
      apply: (next) => this.reload(next),
      authenticate: this.router.authenticate,
      isOperator: (req) => this.router!.isOperator(req),
      record: (m) => void this.metrics.record(m),
      capturedCalls: () => this.invoker?.recorder?.list() ?? [],
      recent: (limit) => this.metrics.getRecent(limit),
    });
    this.featureStops.push(() => gitops.stop());
    this.app.use('/api/v1', gitops);
    // 7.0: control plane — data-plane list, config distribution (role: control) and heartbeats.
    this.app.use(
      '/api/v1',
      (this.controlPlaneRouter = createControlPlaneRouter({
        config: () => this.config,
        portable: () => portableConfig(this.config),
        authenticate: this.router.authenticate,
        isOperator: (req) => this.router!.isOperator(req),
      })),
    );
    this.app.get('/api/v1/data-plane', this.router.authenticate, (req, res) => {
      if (!this.router!.isOperator(req)) return void res.status(403).json({ error: 'Forbidden', message: 'Operator access required' });
      if (!this.dataPlane) return void res.status(404).json({ error: 'Not Found', message: 'Not a data plane (controlPlane.role: data)' });
      res.set('Cache-Control', 'no-store').json(this.dataPlane.status());
    });
    const edgeControl = createEdgeControlRouter({
      config: () => this.config,
      tools: () => this.registry.getAllTools(),
      record: (m) => void this.metrics.record(m),
      authenticate: this.router.authenticate,
      isOperator: (req) => this.router!.isOperator(req),
    });
    this.app.use('/api/v1', edgeControl);
    // 14.8.0: operations console (/api/v1/admin/ops/*): cluster, traces, explain, timeline, troubleshooting wizard
    this.app.use(
      '/api/v1',
      createOpsConsoleRouter({
        config: () => this.config,
        authenticate: this.router.authenticate,
        isOperator: (req) => this.router!.isOperator(req),
        traces: this.traceStore,
        timeline: this.opsTimeline!,
        recent: (limit) => this.metrics.getRecent(limit),
        principalFor: (clientId) => this.principalFor(clientId),
        resolveClient: (clientId) => this.router?.resolveClient(clientId),
        generations: () => this.generations(),
        committedAt: () => this.gens.current.committedAt,
        dataPlanes: () => this.controlPlaneRouter?.summary() ?? { total: 0, online: 0, inSync: 0, diverged: [] },
        ...(this.dataPlane ? { dataPlane: () => this.dataPlane!.status() } : {}),
        edges: () => [...edgeControl.nodes.values()],
        plugins: () => this.plugins.status(),
        servers: () => this.registry.getAllServers().map((s) => ({ id: s.id, status: this.invoker?.balancer?.anyConnected(s.id) ?? this.proxy.isConnected(s.id) ? 'online' : (this.registry.getHealth(s.id)?.status ?? 'offline') })),
        serverInfo: (id) => {
          const s = this.registry.getServer(id);
          if (!s) return { exists: false, connected: false, tools: [] };
          const connected = this.invoker?.balancer?.anyConnected(id) ?? this.proxy.isConnected(id);
          return { exists: true, connected, status: this.registry.getHealth(id)?.status, tools: this.registry.getTools(id).map((t) => t.name) };
        },
        exposed: (serverId, tool) => this.registry.isToolExposed(serverId, tool),
        failedModules: () => this.moduleFailures.ids(),
        portable: () => portableConfig(this.config),
        costs: { currency: () => this.cfgNow().costs?.currency ?? 'USD', rollup: (by, since, tenants) => this.costs.rollup(by, since, tenants) },
        region: () => (this.cfgNow().regions as { self?: string } | undefined)?.self,
        toolSchemas: async () => (await this.invoker!.loadToolSchemas()).report(this.cfgNow().policy?.toolSchemas, this.registry.getAllTools()),
        toolDescriptions: () => this.toolDescriptions.report(),
      }),
    );
    // 5.1: feature modules under /api/v1/admin/<id> (src/features).
    this.featureRouter = createFeatureRouter({
        failures: this.moduleFailures,
        authenticate: this.router.authenticate,
        isOperator: (req) => this.router!.isOperator(req),
        context: {
          instanceScope: this.instanceScope,
          workloadTrust: runtimeTrust, workloadEvidence, workloadAudit, workloadAssurance, noteWorkloadSigning, workloadAdmissionClient,
          setWorkloadAdmissionStatus: read => { workloadAdmissionStatus = read; },
          config: () => this.config,
          upstreamTls: () => ({ manager: this.mtls, config: this.gens.current.config }),
          upstreamServers: () => this.registry.getAllServers(),
          tools: () => this.registry.getAllTools(),
          invoke: (serverId, name, args, principal, clientId) =>
            this.invoker!.invoke({ serverId, name, kind: 'tool', method: 'tools/call', params: args, clientId: clientId ?? principal?.id ?? 'feature', principal, via: 'rest', timeoutMs: this.registry.getServer(serverId)?.timeout }),
          principalFor: (clientId) => this.principalFor(clientId),
          reloadState: () => {
            const g = this.generations();
            return { generation: g.current, committedAt: this.gens.current.committedAt, alive: g.alive, pinned: g.pinned, committed: g.committed, rollbacks: g.rollbacks };
          },
          store: () => this.stateStore,
          resolveScope: (clientId) => this.router?.resolveClient(clientId),
          recent: (limit) => this.metrics.getRecent(limit),
          onlineServers: () => this.registry.getAllServers().filter((s) => this.registry.getHealth(s.id)?.status === 'online').map((s) => s.id),
          onStop: (fn) => void this.featureStops.push(fn),
          edgeNodes: () => [...edgeControl.nodes.values()],
          capturedCalls: () => this.invoker?.recorder?.list() ?? [],
          // 16.2.0: regions rollup + region-qualified lineage
          costRollup: (since) => {
            const r = this.costs.rollup('tenant', since);
            return { currency: this.cfgNow().costs?.currency ?? 'USD', total: r.total, byTenant: r.totals };
          },
          lineageSummary: () => {
            const out = { kept: 0, ok: 0, denied: 0, error: 0 };
            for (const t of this.traceStore.list()) {
              out.kept++;
              out[t.outcome]++;
            }
            return out;
          },
          lineage: (requestId) => {
            const t = this.traceStore.get(requestId);
            return t ? lineageOf(t) : undefined;
          },
          applyConfig: async (raw, dryRun) => {
            const next = await prepareConfig(raw, this.config);
            const changes = diffAgainst(this.config, next);
            if (!dryRun && gitopsEnforced(this.config)) throw new Error(GITOPS_ENFORCED_MESSAGE);
            if (!dryRun) await this.reload(next);
            return { changes };
          },
          baseUrl: () => {
            const a = this.address();
            if (!a) return undefined;
            const host = a.address === '::' || a.address === '0.0.0.0' ? '127.0.0.1' : a.address.includes(':') ? `[${a.address}]` : a.address;
            return `http://${host}:${a.port}`;
          },
        },
      });
    this.app.use('/api/v1', this.featureRouter);
    // 13.0: evaluate, initialise and mount the modules that run from the start (dependency order, failure isolated).
    await this.featureRouter.activate();
    // 10.5: kernel plugin SDK routes.
    this.plugins.setRouteEnv({
      tools: () => this.registry.getAllTools().map((t) => ({ serverId: t.serverId, name: t.name, description: t.description })),
      invoke: (serverId, name, args, caller, plugin) => {
        const principal = caller === undefined ? systemPrincipal(`plugin:${plugin}`) : typeof caller === 'string' ? this.principalFor(caller) : principalOf(caller);
        const clientId = typeof caller === 'string' ? caller : caller ? clientIdOf(caller) : `plugin:${plugin}`;
        return this.invoker!.invoke({ serverId, name, kind: 'tool', method: 'tools/call', params: args, clientId, principal, via: 'rest', timeoutMs: this.registry.getServer(serverId)?.timeout });
      },
    });
    const operatorGuard: express.RequestHandler = (req, res, next) =>
      this.router!.isOperator(req) ? next() : void res.status(403).json({ error: 'Forbidden', message: 'The admin API is for operators (unscoped keys)' });
    this.app.use('/api/v1/admin/plugins/:plugin', this.router.authenticate, operatorGuard, this.plugins.routeHandler('admin'));
    this.app.use('/api/v1/features/plugins/:plugin', this.router.authenticate, this.plugins.routeHandler('client'));
    this.app.use('/api/v1', this.router);
    this.app.use('/api/v1', this.chains.router(this.router.authenticate));
    this.app.get('/api/v1/mtls', this.router.authenticate, (req, res) => {
      if (!this.router!.isOperator(req)) return void res.status(403).json({ error: 'Forbidden', message: 'Operator access required' });
      res.json({
        ...this.mtls.status(),
        servers: this.registry.getAllServers().map((s) => ({ id: s.id, mtls: this.mtls.applies(s), spiffeId: s.tls?.spiffeId ?? null })),
      });
    });
    this.app.use('/api/v1', costsRouter(this.costs, () => this.config.costs, this.router.authenticate, (req) => this.router!.isOperator(req)));

    // Bridges: OpenAI-compatible tools proxy and A2A agent card / JSON-RPC (after the JSON parser).
    const bridgeBase = {
      tools: () => this.registry.getAllTools(),
      naming: () => this.config.mcp?.toolNaming ?? 'auto',
      authenticate: this.router.authenticate,
      runToolCall: (req: Request, body: Record<string, unknown>, res: ToolCallResponse) => this.router!.runToolCall(req, body, res),
    } as const;
    this.app.use(this.config.openai?.path ?? '/openai/v1', createOpenAIRouter({ ...bridgeBase, config: () => this.config.openai }));
    this.app.use(
      createA2ARouter({
        ...bridgeBase,
        config: () => this.config.a2a,
        takeRateLimit: this.router.takeRateLimit,
        authRequired: () => (this.config.auth?.strategy ?? 'none') !== 'none',
      }),
    );

    // Conventional Prometheus scrape path (same data as GET /api/v1/metrics?format=prometheus).
    this.app.get('/metrics', (req, res, next) => {
      if (!this.config.monitor?.prometheus) return next();
      const send = () =>
        res
          .set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
          .send(this.metrics.toPrometheusText(serverStateSamples(this.registry, this.proxy)));
      if (this.config.auth?.protect?.metrics) return this.router!.authenticate(req, res, () => send());
      send();
    });

    const dashboard = this.config.controlPlane?.dashboard === false ? undefined : findDashboard();
    // 3.8: developer portal page (same CSP as the dashboard).
    const portalPage = dashboard ? resolve(dirname(dashboard), 'portal.html') : undefined;
    this.app.get('/portal', (_req, res, next) => {
      if (!this.config.portal?.enabled || !portalPage || !existsSync(portalPage)) return next();
      readFile(portalPage, 'utf8').then((html) => {
        if (this.config.security?.headers !== false) res.setHeader('Content-Security-Policy', dashboardCsp(html));
        res.type('html').set('Cache-Control', 'no-cache').send(html);
      }, next);
    });
    if (dashboard) {
      this.app.get('/dashboard', (_req, res, next) => {
        // Read per request (small file) so the CSP hash always matches the served script.
        readFile(dashboard, 'utf8').then((html) => {
          if (this.config.security?.headers !== false) res.setHeader('Content-Security-Policy', dashboardCsp(html));
          res.type('html').set('Cache-Control', 'no-cache').send(html);
        }, next);
      });
    }

    this.app.get('/', (_req, res) => {
      res.json({
        name: 'mcp-gateway',
        version: VERSION,
        docs: '/api/v1/health',
        mcp: this.mcp ? this.mcp.path : 'disabled',
        dashboard: dashboard
          ? '/dashboard'
          : this.config.controlPlane?.dashboard === false
            ? 'disabled'
            : 'not available (dashboard/index.html missing)',
      });
    });

    this.app.use(notFoundHandler);
    this.app.use(createErrorHandler(() => this.config.security?.exposeErrorDetails === true));

    for (const d of this.config.deprecations ?? []) deprecate(d);
    // 15.9.0-canary.0: 16.0.0 needs Node.js 24
    { const n = nodeDeprecation(); if (n) deprecate(n); }
    // 14.0.0: one notice when the config file is schema v11 (migrated in memory; read until 15.0.0)
    { const n = schemaNotice(this.config); if (n) deprecate({ id: 'schema.v11', message: n, removedIn: '15.0.0' } as never); }

    this.metrics.start();
    if (this.config.audit?.enabled) {
      try {
        const store = new SqliteAuditStore(this.config.audit.path ?? 'mcp-gateway-audit.db');
        this.metrics.setAuditStore(store, this.config.audit.retentionDays ?? 30);
        logger.info(`Audit log: ${store.path}`);
      } catch (err) {
        await this.shutdownInternals();
        throw err;
      }
    }

    if (this.config.audit?.export?.length) {
      const exporter = new AuditExporter(this.config.audit.export);
      if (exporter.size > 0) {
        this.auditExporter = exporter;
        this.onMetric = (m: RequestMetric) => exporter.push(m);
        this.metrics.on('metric', this.onMetric);
        logger.info(`Audit export: ${exporter.stats().map((s) => `${s.type} ${s.target}`).join(', ')}`);
      }
    }

    this.installed.load();
    await this.catalog.refresh();
    await this.connectServers(expandReplicas(this.withInstalled(this.config.servers)));
    this.startSecretRotation();
    this.federation?.start();

    this.registry.startHealthChecks((serverId) => this.checkHealth(serverId));

    // Reject on listen errors (EADDRINUSE, EACCES) instead of hanging forever
    // and crashing with an unhandled 'error' event.
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        this.server.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        this.server.off('error', onError);
        const { port } = this.address() ?? { port: this.config.port };
        logger.info(`mcp-gateway v${VERSION} listening on http://${this.config.host}:${port}`);
        emitOpsEvent({ kind: 'restart', severity: 'info', detail: `mcp-gateway v${VERSION} started (role ${this.config.controlPlane?.role ?? 'all'}, generation ${this.gens.current.id})`, source: 'gateway' });
        logger.info(`API: http://${this.config.host}:${port}/api/v1`);
        const experimental = new Set(experimentalFeatureWarnings(this.config).map((w) => w.id));
        for (const w of securityWarnings(this.config)) {
          if (w.level === 'warn') logger.warn(`Security: ${w.message}`);
          else if (experimental.has(w.id)) logger.warn(`Experimental: ${w.message}`);
          else logger.info(`Security hint: ${w.message}`);
        }
        if (this.config.security?.insecure && (this.config.auth?.strategy ?? 'none') === 'none') logger.warn('Started with --insecure: authentication is off on a non-loopback address.');
        resolveListen();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.config.port, this.config.host);
    }).catch(async (err) => {
      await this.shutdownInternals();
      throw err;
    });

    this.server.on('error', (err) => logger.error(`HTTP server error: ${err.message}`));
    if (this.dataPlane) {
      logger.info(`Data plane ${this.dataPlane.nodeId}: pulling config from ${this.config.controlPlane!.url}`);
      this.dataPlane.start();
    }
  }

  /** Data plane (7.0): validate a config pulled from the control plane and hot-apply it (own controlPlane/port/host kept). */
  private serverCounts(): { online: number; total: number } {
    const all = this.registry.getAllServers();
    return { total: all.length, online: all.filter((s) => this.registry.getHealth(s.id)?.status === 'online').length };
  }

  /** Upstreams online just before the last pulled config was applied (14.1.0 data-plane health check). */
  private preApplyOnline = 0;

  /**
   * 14.1.0: healthy unless the applied config has servers, none of them comes online within `graceMs`, and at least
   * one was online before the apply (an upstream outage that predates the change does not block a new generation).
   */
  private async postApplyHealthy(graceMs: number): Promise<boolean> {
    const deadline = Date.now() + graceMs;
    for (;;) {
      const { online, total } = this.serverCounts();
      if (total === 0 || online > 0 || this.preApplyOnline === 0) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async applyPulledConfig(raw: Record<string, unknown>): Promise<void> {
    const { controlPlane: _c, port: _p, host: _h, ...rest } = raw;
    const next = validateConfig({ ...rest, controlPlane: this.config.controlPlane });
    await this.reload({ ...next, port: this.config.port, host: this.config.host, controlPlane: this.config.controlPlane, configDir: this.config.configDir });
  }

  /** Bound address (useful when listening on port 0). */
  address(): AddressInfo | undefined {
    const a = this.server.address();
    return a && typeof a === 'object' ? a : undefined;
  }

  /** Idempotent: concurrent/double calls (e.g. SIGINT twice) share one shutdown. */
  stop(): Promise<void> {
    this.stopping ??= runInScope(this.instanceScope, () => this._stop()).finally(() => this.instanceScope.clear());
    return this.stopping;
  }

  private async _stop(): Promise<void> {
    logger.info('Shutting down mcp-gateway...');
    this.overload.close();
    await this.dataPlane?.stop();
    for (const fn of this.featureStops.splice(0)) await Promise.resolve(fn()).catch(() => {});
    await this.featureRouter?.dispose().catch(() => {});
    const closed = this.server.listening
      ? new Promise<void>((res, rej) => this.server.close((err) => (err ? rej(err) : res())))
      : Promise.resolve();
    // Idle keep-alive sockets would otherwise hold close() open indefinitely.
    this.server.closeIdleConnections?.();
    await this.shutdownInternals();
    const force = setTimeout(() => this.server.closeAllConnections?.(), 5_000);
    force.unref();
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
    logger.info('Gateway stopped.');
  }

  /**
   * One health check: an MCP `ping` for connected servers (records latency,
   * marks `degraded` when it fails); disconnected servers are `reconnecting`
   * while the supervisor is on it, otherwise `offline`.
   */
  /** 13.3.0: reliability telemetry (Prometheus `/metrics` + optional OTLP push). */
  telemetry = new Telemetry();
  /** 13.8.0: per-stage latency of the call pipeline (GET /api/v1/metrics?view=stages, `mcp_gateway_stage_duration_ms`). */
  readonly stages = new StageTimer();
  /** 13.8.0: load protection (`overload:`): adaptive concurrency limit + bounded per-tenant weighted fair queue. */
  readonly overload = new OverloadController();

  /** 13.8.0: per-stage latency + load protection state (`GET /api/v1/metrics?view=stages`); flows are tenant ids only. */
  perfReport(): Record<string, unknown> {
    const o = this.overload.stats();
    const byTenant: Record<string, number> = {};
    for (const [k, v] of Object.entries(o.queuedByTenant)) {
      const label = k.startsWith('client:') || k === 'anonymous' ? '_none' : k;
      byTenant[label] = (byTenant[label] ?? 0) + v;
    }
    return { ...this.stages.report(), overload: { ...o, queuedByTenant: byTenant } };
  }

  /** 13.8.0: admission control middleware (after authentication); a no-op unless `overload.enabled`. */
  private admitFor(kind: 'rest' | 'mcp'): RequestHandler {
    return (req, res, next) => {
      const t0 = res.locals.mgwAuthT0;
      if (typeof t0 === 'number') {
        const ms = performance.now() - t0;
        res.locals.mgwAuthMs = ms; // 14.8.0: per-call trace
        this.stages.record('auth', ms);
      }
      const o = this.overload;
      if (!o.enabled) return next();
      const clientId = (req as AuthedRequest).clientId;
      const tenants = clientId && this.config.tenants?.length ? membershipsOf(this.config.tenants, clientId).map((m) => m.tenant) : [];
      const flow = tenants[0] ?? (clientId ? `client:${clientId}` : 'anonymous');
      const ac = new AbortController();
      const onGone = () => ac.abort();
      res.once('close', onGone);
      void o.acquire(flow, { signal: ac.signal }).then((a) => {
        res.off('close', onGone);
        if (!a.ok) {
          if (a.reason === 'aborted' || res.headersSent || res.writableEnded) return;
          const message = `Gateway overloaded (${a.reason}); retry after ${a.retryAfterSeconds} s`;
          res.set('Retry-After', String(a.retryAfterSeconds)).status(503);
          if (kind === 'mcp') res.json({ jsonrpc: '2.0', id: null, error: { code: ERR_OVERLOADED, message, data: { reason: a.reason, retryAfterSeconds: a.retryAfterSeconds } } });
          else res.json({ error: 'Service Unavailable', message, reason: a.reason, retryAfterSeconds: a.retryAfterSeconds });
          return;
        }
        this.stages.record('queue', a.waitedMs);
        res.once('finish', a.release);
        res.once('close', a.release);
        if (res.destroyed) return a.release();
        next();
      });
    };
  }
  /** 13.3.0: this gateway's module failure registry (feeds `mcp_gateway_module_failures_total`). */
  private readonly moduleFailures = new ModuleFailures();
  /** 14.8.0: operations console — recent call traces and the incident timeline of this gateway. */
  private readonly traceStore = new TraceStore(() => opsSettings(this.config).traceBuffer);
  private opsTimeline?: OpsTimeline;

  /** 13.3.0: consecutive failed health pings per connected server (see `health.restartAfter`). */
  private readonly failedPings = new Map<string, number>();
  /** 13.3.0: sessions recycled because they stopped answering health pings. */
  recycles = 0;

  /** 13.3.0: telemetry per `observability.principal` / `observability.metrics`, its gauges and the metric source. */
  private setupTelemetry(): void {
    const obs = this.config.observability;
    const t = (this.telemetry = new Telemetry(obs?.principal));
    setCurrentTelemetry(t);
    this.moduleFailures.onFail = (id) => t.moduleFailures.inc({ module: id });
    t.gauge({ name: 'mcp_gateway_config_generation', help: 'Committed config generation (13.3)', read: () => [{ labels: {}, value: this.gens?.current.id ?? 0 }] });
    t.gauge({ name: 'mcp_gateway_config_generations_alive', help: 'Config generations still alive: the current one plus those draining pinned calls (13.3)', read: () => [{ labels: {}, value: this.gens?.stats().alive ?? 0 }] });
    t.gauge({
      name: 'mcp_gateway_module_failed',
      help: 'Feature modules currently failed (1 per module) (13.3)',
      read: () => (this.featureRouter?.modules() ?? []).filter((m) => m.state === 'failed').map((m) => ({ labels: { module: m.id }, value: 1 })),
    });
    t.gauge({
      name: 'mcp_gateway_state_store_up',
      help: 'Shared state store reachable (0 while its breaker is open) (13.3)',
      read: () => {
        const h = this.stateStore?.health?.();
        return this.stateStore && this.stateStore.kind !== 'memory' ? [{ labels: { backend: this.stateStore.kind }, value: h && h.state !== 'closed' ? 0 : 1 }] : [];
      },
    });
    // 14.1.0 cluster rollout: generation this node distributes (control) or runs (data), rollout state, divergence
    const clusterRole = () => (roleOf(this.config) === 'control' ? 'control' : roleOf(this.config) === 'data' ? 'data' : undefined);
    t.gauge({
      name: 'mcp_gateway_cluster_config_generation',
      help: 'Cluster config generation: the newest one on a control plane, the one running on a data plane (14.1)',
      read: () => {
        const role = clusterRole();
        const g = role === 'control' ? this.controlPlaneRouter?.rollout.current()?.generation : role === 'data' ? this.dataPlane?.status().generation : undefined;
        return role && g !== undefined ? [{ labels: { role }, value: g }] : [];
      },
    });
    t.gauge({
      name: 'mcp_gateway_cluster_rollout_state',
      help: 'Config rollout state on a control plane (1 for the current state) (14.1)',
      read: () => {
        const r = clusterRole() === 'control' ? this.controlPlaneRouter?.rollout : undefined;
        if (!r) return [];
        const cur = r.status().state;
        return (['idle', 'canary', 'complete', 'failed', 'rolled-back'] as const).map((state) => ({ labels: { state }, value: state === cur ? 1 : 0 }));
      },
    });
    t.gauge({
      name: 'mcp_gateway_cluster_diverged_nodes',
      help: 'Data planes off their target generation for longer than controlPlane.rollout.maxDivergenceMs (14.1)',
      read: () => {
        const r = clusterRole() === 'control' ? this.controlPlaneRouter?.rollout : undefined;
        return r ? [{ labels: {}, value: r.status().diverged.length }] : [];
      },
    });
    t.onCollect(() => {
      const role = clusterRole();
      const r = role === 'control' ? this.controlPlaneRouter?.rollout : undefined;
      if (r) {
        Telemetry.set(t.clusterRollbacks, { role: 'control', trigger: 'automatic' }, r.rollbacks.automatic);
        Telemetry.set(t.clusterRollbacks, { role: 'control', trigger: 'manual' }, r.rollbacks.manual);
      }
      if (role === 'data' && this.dataPlane) Telemetry.set(t.clusterRollbacks, { role: 'data', trigger: 'health_check' }, this.dataPlane.status().rollbacks);
    });
    t.onCollect(() => {
      const h = this.stateStore?.health?.();
      if (h && this.stateStore) Telemetry.set(t.storeFailures, { backend: this.stateStore.kind }, h.failures);
      Telemetry.set(t.recycles, {}, this.recycles);
    });
    registerMetricSource('stages', () => this.stages.prometheus());
    registerMetricSource('overload', () => {
      const s = this.overload.stats();
      if (!s.enabled) return [];
      const out = [
        '# HELP mcp_gateway_overload_limit Current concurrency limit of the load protection (13.8)',
        '# TYPE mcp_gateway_overload_limit gauge',
        `mcp_gateway_overload_limit ${s.limit}`,
        '# HELP mcp_gateway_overload_inflight Tool calls admitted and running (13.8)',
        '# TYPE mcp_gateway_overload_inflight gauge',
        `mcp_gateway_overload_inflight ${s.inflight}`,
        '# HELP mcp_gateway_overload_queue_depth Requests waiting for admission, per tenant flow (13.8)',
        '# TYPE mcp_gateway_overload_queue_depth gauge',
        `mcp_gateway_overload_queue_depth ${s.queued}`,
        // tenant ids only: flows of clients without a tenant are summed as "_none" (client names never become labels)
        ...Object.entries(
          Object.entries(s.queuedByTenant).reduce<Record<string, number>>((acc, [k, v]) => {
            const label = k.startsWith('client:') || k === 'anonymous' ? '_none' : k.replace(/["\\\n]/g, '_');
            acc[label] = (acc[label] ?? 0) + v;
            return acc;
          }, {}),
        ).map(([k, v]) => `mcp_gateway_overload_queue_depth{tenant="${k}"} ${v}`),
        '# HELP mcp_gateway_overload_admitted_total Requests admitted by the load protection (13.8)',
        '# TYPE mcp_gateway_overload_admitted_total counter',
        `mcp_gateway_overload_admitted_total ${s.admitted}`,
        '# HELP mcp_gateway_overload_shed_total Requests shed with 503 + Retry-After, by reason (13.8)',
        '# TYPE mcp_gateway_overload_shed_total counter',
        ...Object.entries(s.shed).map(([k, v]) => `mcp_gateway_overload_shed_total{reason="${k}"} ${v}`),
        '# HELP mcp_gateway_overload_queue_wait_ms Time admitted requests waited in the queue (recent window) (13.8)',
        '# TYPE mcp_gateway_overload_queue_wait_ms summary',
        `mcp_gateway_overload_queue_wait_ms{quantile="0.5"} ${s.queueWaitMs.p50}`,
        `mcp_gateway_overload_queue_wait_ms{quantile="0.99"} ${s.queueWaitMs.p99}`,
      ];
      return out;
    });
    registerMetricSource('reliability', () => t.prometheus());
    t.startExport(obs?.metrics?.otlp, { 'service.name': obs?.tracing?.serviceName ?? 'mcp-gateway', 'service.version': VERSION });
  }

  private async checkHealth(serverId: string): Promise<void> {
    if (this.proxy.isConnected(serverId)) {
      const timeout = Math.min(this.registry.getServer(serverId)?.timeout ?? 5_000, 5_000);
      try {
        const latency = await this.proxy.ping(serverId, timeout);
        this.failedPings.delete(serverId);
        if (this.proxy.isConnected(serverId)) this.registry.updateHealth(serverId, 'online', latency);
      } catch (err) {
        if (!this.proxy.isConnected(serverId)) return; // the disconnect handler owns the status now
        const msg = err instanceof Error ? err.message : String(err);
        this.registry.updateHealth(serverId, 'degraded', undefined, `health ping failed: ${msg}`);
        // 13.3.0: a session that stays "connected" but never answers (hung child, stalled remote) is recycled.
        const n = (this.failedPings.get(serverId) ?? 0) + 1;
        const limit = this.config.health?.restartAfter ?? DEFAULT_RESTART_AFTER;
        if (limit > 0 && n >= limit) {
          this.failedPings.delete(serverId);
          this.recycles++;
          await this.proxy.recycle(serverId, `unresponsive: ${n} consecutive health pings failed (${msg})`);
        } else this.failedPings.set(serverId, n);
      }
      return;
    }
    if (this.supervisor.isRecovering(serverId)) return;
    const prev = this.registry.getHealth(serverId);
    this.registry.updateHealth(serverId, 'offline', undefined, prev?.errorMessage);
  }

  private async shutdownInternals(): Promise<void> {
    await this.stopWorkloadAudit?.();
    this.telemetry.stop();
    this.invoker?.approvals.close();
    await this.plugins.close();
    this.mcp?.close();
    this.live?.close();
    this.supervisor.stop();
    this.registry.stopHealthChecks();
    this.metrics.stop();
    if (this.onMetric) this.metrics.off('metric', this.onMetric);
    this.onMetric = undefined;
    await this.auditExporter?.close();
    this.auditExporter = undefined;
    const audit = this.metrics.getAuditStore();
    if (audit) {
      this.metrics.setAuditStore(undefined);
      try {
        audit.close();
      } catch {
        /* already closed */
      }
    }
    this.router?.close();
    this.secrets.stopRotation();
    this.federation?.stop();
    await this.gens.drainAll();
    await this.proxy.disconnectAll();
    this.mtls.stop();
    if (this.stateStore && !this.options.stateStore) await this.stateStore.close().catch(() => undefined);
    await this.tracer.shutdown().catch(() => undefined);
  }

  /**
   * Apply a new configuration without restarting:
   *  - servers that were removed or disabled are disconnected, new or changed
   *    ones (re)connected;
   *  - auth (strategy, keys, secret, protect flags), rate limits, CORS origins,
   *    monitor.requestLog / monitor.prometheus, reconnect policy, logLevel and
   *    `security` (headers, trustProxy, ipAllowlist, allowedHosts,
   *    dnsRebindingProtection, body / argument limits, lockout, redaction)
   *    take effect immediately.
   * port, host, monitor.retentionHours, health and controlPlane
   * still require a restart.
   */
  async reload(next: GatewayConfig): Promise<void> {
    return runInScope(this.instanceScope, async () => {
      try {
        await this.reloadInScope(next);
      } catch (err) {
        emitOpsEvent({ kind: 'config-apply', severity: 'error', detail: `config apply failed: ${err instanceof Error ? err.message : String(err)}`, source: 'gateway' });
        throw err;
      }
      if (this.stopping) return;
      emitOpsEvent({ kind: 'config-apply', severity: 'info', detail: `config generation ${this.gens.current.id} committed`, source: 'gateway' });
    });
  }

  private async reloadInScope(next: GatewayConfig): Promise<void> {
    // 13.9.0: deprecated fields introduced by a reload are warned about too (once per field per process)
    for (const d of next.deprecations ?? []) deprecate(d);
    { const n = schemaNotice(next); if (n) deprecate({ id: 'schema.v11', message: n, removedIn: '15.0.0' } as never); }
    const insecure = insecureBindError({ ...next, host: this.config.host, security: { ...next.security, insecure: next.security?.insecure ?? this.config.security?.insecure } });
    if (insecure) throw new Error(insecure.replace('Refusing to start', 'Refusing to reload'));
    // Concurrent reloads (admin API, file watcher, control plane, catalog installs) are serialized: each one prepares
    // and commits against the generation the previous one published.
    await this.reloadLock.runExclusive(async () => {
      if (this.stopping) return;
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      const pq = pqTlsSettings(next);
      const configDir = next.configDir ?? this.config.configDir;
      // A reload cannot silently install, remove or change the replica's independently provisioned trust.
      if (!same(this.config.runtimeTrust, next.runtimeTrust)) throw new Error('Runtime trust changes require restart');
      const tlsChanged = !same(pqTlsSettings(this.config), pq) || !same(this.config.mtls, next.mtls) || configDir !== this.config.configDir;
      const previousSecurity = this.upstreamSecurity;
      const nextSecurity = tlsChanged
        ? { tlsRevision: previousSecurity.tlsRevision + 1, upstreamTls: upstreamTlsFor({ ...next, configDir }, pq, previousSecurity.tlsRevision + 1) }
        : previousSecurity;
      const key = (s: McpServerConfig) => JSON.stringify(s);
      const current = new Map(expandReplicas(this.withInstalled(this.config.servers)).filter((s) => s.enabled !== false).map((s) => [s.id, s]));
      const wanted = new Map(expandReplicas(this.withInstalled(next.servers)).filter((s) => s.enabled !== false).map((s) => [s.id, s]));

      const toRemove = [...current.keys()].filter((id) => !wanted.has(id));
      const reconnectChanged = !same(this.config.reconnect, next.reconnect);
      const toAdd = [...wanted.values()].filter((s) => !current.has(s.id));
      const toChange = [...wanted.values()].filter((s) => {
        const prev = current.get(s.id);
        return !!prev && (key(prev) !== key(s) || (tlsChanged && s.transport !== 'stdio'));
      });

      const applied: string[] = [];
      const prevPolicy = this.config.policy;
      const prevPlugins = this.config.plugins;
      const prevTrust = this.config.pluginTrust;
      const prevCache = this.config.cache;
      const prevSecrets = this.config.secrets;
      const prevFederation = this.config.federation;
      const prevTenants = this.config.tenants;
      const prevTenancy = this.config.tenancy;
      const prevCatalog = this.config.catalog;
      for (const field of ['port', 'host', 'health', 'controlPlane', 'audit', 'state', 'observability'] as const) {
        if (!same(this.config[field], next[field])) {
          logger.warn(`Config "${field}" changed — restart required for it to take effect`);
        }
      }
      if (this.config.monitor?.retentionHours !== next.monitor?.retentionHours) {
        logger.warn('Config "monitor.retentionHours" changed — restart required for it to take effect');
      }
      const fault = (phase: ReloadPhase) => this.faults?.[phase]?.();

      // 13.2.0: Prepare → Commit → Publish, per resource kind, with a rollback for each step.
      //  - Prepare builds everything the new generation needs aside: catalog entries, plugin instances, feature module
      //    code, sessions for NEW servers (staged: connected, invisible) and for MODIFIED servers (a second session with
      //    the new config; the current one keeps serving). Any failure: dispose what was built, nothing changed.
      //  - Commit applies router / auth settings, the config, feature modules (a module transaction), catalog,
      //    plugins (old instances kept, not closed), policy, then swaps the prepared sessions in and un-stages the new
      //    servers. Any failure: every step is compensated in reverse — old sessions, old plugin instances, old module
      //    configs come back.
      //  - Publish: the next config generation becomes current. New calls pin it; calls in flight finish in the
      //    generation they pinned (their sessions / plugins / config), and what only the old generation used —
      //    replaced or removed sessions, replaced plugins — is closed when it retires (its last pinned call ended).
      const prevConfig = this.config;
      const connectedAside: string[] = [];
      const prepared: PreparedSession[] = [];
      const deferredChange: McpServerConfig[] = [];
      let preparedCatalog: Awaited<ReturnType<Catalog['prepare']>> | undefined;
      let preparedPlugins: GatewayPlugin[] | undefined;
      const disposeAside = async () => {
        await Promise.all(
          connectedAside.map(async (id) => {
            try {
              this.supervisor.forget(id);
              await this.proxy.disconnect(id);
              this.registry.unregister(id);
            } catch (e) {
              logger.error(`Could not dispose prepared server ${id}: ${e instanceof Error ? e.message : String(e)}`);
            }
          }),
        );
        connectedAside.length = 0;
      };
      const disposePrepared = async (keep: ReadonlySet<PreparedSession> = new Set()) => {
        await disposeAside();
        await Promise.all(prepared.filter((p) => !keep.has(p)).map((p) => this.proxy.discard(p).catch(() => undefined)));
        if (tlsChanged) nextSecurity.upstreamTls.stop();
        if (preparedPlugins) await PluginHost.closeAll(preparedPlugins);
      };
      try {
        fault('prepare:catalog');
        if (!same(prevCatalog, next.catalog)) preparedCatalog = await this.catalog.prepare(next.catalog);
        fault('prepare:plugins');
        if (!same(prevPlugins, next.plugins) || !same(prevTrust, next.pluginTrust)) {
          // 13.2.0: a plugin that cannot be loaded fails the reload (12.x–13.1 kept the old plugins but applied the
          // rest of the config, so the running plugins no longer matched the config). Partial builds are closed.
          try {
            preparedPlugins = await PluginHost.build(next.plugins, this.options.plugins, next.configDir ?? this.config.configDir, next.pluginTrust);
          } catch (err) {
            throw new Error(`plugins: ${err instanceof Error ? err.message : String(err)} (the current plugins keep running)`);
          }
        }
        fault('prepare:modules');
        for (const e of FEATURE_MANIFEST) {
          if (!(e.activation?.length || e.hook) || !isFeatureActive(next, e.id) || isFeatureActive(prevConfig, e.id)) continue;
          if (!(await loadFeature(e.id))) throw new Error(`feature module "${e.id}" cannot be loaded: ${loadRecord(e.id)?.error ?? 'unknown error'}`);
        }
        fault('prepare:servers');
        // Modified servers: the new config gets its own session now; the current session keeps serving until commit.
        // A server that is down anyway (nothing to keep serving) is reconnected after the commit, as before.
        const staged = await Promise.allSettled(
          toChange.map(async (s) => {
            if (!this.proxy.isConnected(s.id)) {
              deferredChange.push(s);
              return;
            }
            try {
              prepared.push(await this.supervisor.prepareSession(s, nextSecurity));
            } catch (err) {
              throw new Error(`server "${s.id}": the new config could not be connected (${err instanceof Error ? err.message : String(err)}); the current one keeps serving`);
            }
          }),
        );
        const failed = staged.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
        connectedAside.push(...toAdd.map((s) => s.id));
        // 13.1.1: staged — connected, but not listed or routable until the commit below.
        await this.connectServers(toAdd, { staged: true, security: nextSecurity });
      } catch (err) {
        this.rollbacks++;
        this.telemetry.reloads.inc({ result: 'rolled_back' });
        await disposePrepared();
        logger.error(`Hot reload rejected while preparing (nothing changed): ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }

      const txn = this.featureRouter?.begin();
      let pluginsBefore: GatewayPlugin[] | undefined;
      const installed: Array<{ prepared: PreparedSession; old?: RetiredSession; oldConfig?: McpServerConfig; oldTools: ReturnType<ServerRegistry['getTools']>; oldCatalog: ReturnType<ServerRegistry['getCatalog']> }> = [];
      try {
        fault('commit:router');
        // Router-level settings (auth may be rejected and kept; the router logs that).
        this.router?.update(this.withPortalKeys(next));
        if (!same(this.config.auth, next.auth)) {
          applied.push('auth');
          this.mcp?.refreshClients();
        }
        if (!same(this.config.rateLimit, next.rateLimit)) applied.push('rateLimit');
        if (!same(this.config.monitor, next.monitor)) applied.push('monitor');
        if (!same(this.config.mcp, next.mcp)) {
          this.mcp?.update(next.mcp);
          applied.push('mcp');
        }
        if (!same(this.corsOrigins(), this.corsOrigins(next))) {
          this.cors = corsMiddleware({ origins: this.corsOrigins(next) });
          applied.push('cors');
        }
        if (!same(this.config.security, next.security)) {
          const sec = next.security;
          configureRedaction(sec?.redactPatterns);
          this.ipFilter = sec?.ipAllowlist ? ipAllowlistMiddleware(sec.ipAllowlist) : undefined;
          if ((sec?.maxBodyBytes ?? 0) !== (this.config.security?.maxBodyBytes ?? 0)) {
            this.jsonParser = express.json({ limit: sec?.maxBodyBytes ?? 10 * 1024 * 1024 });
          }
          applied.push('security');
        }
        if (reconnectChanged) {
          this.supervisor.setReconnectDefaults(next.reconnect);
          applied.push('reconnect');
        }
        if (next.logLevel && next.logLevel !== this.config.logLevel) {
          logger.setLevel(next.logLevel);
          applied.push('logLevel');
        }
        this.config = {
          ...this.config,
          servers: next.servers,
          logLevel: next.logLevel ?? this.config.logLevel,
          auth: next.auth,
          rateLimit: next.rateLimit,
          monitor: next.monitor ? { ...next.monitor, retentionHours: this.config.monitor?.retentionHours } : next.monitor,
          cors: next.cors,
          reconnect: next.reconnect,
          mcp: next.mcp,
          mtls: next.mtls,
          security: next.security,
          policy: next.policy,
          plugins: next.plugins,
          pluginTrust: next.pluginTrust,
          cache: next.cache,
          tenants: next.tenants,
          catalog: next.catalog,
          quotas: next.quotas,
          routing: next.routing,
          secrets: next.secrets,
          federation: next.federation,
          compliance: next.compliance,
          portal: next.portal,
          // openai.path is fixed at start; other bridge settings hot reload
          openai: next.openai ? { ...next.openai, path: this.config.openai?.path } : next.openai,
          a2a: next.a2a,
          ...featureSections(next),
          // 10.9: schema version and module activation hot reload (newly active modules are mounted below)
          version: next.version,
          kernel: next.kernel,
          overload: next.overload,
          configDir,
        };
        this.overload.configure(next.overload ?? {});
        fault('commit:modules');
        // 13.2.0: one module transaction — init / reconfigure / disable failures throw and are compensated below.
        const activated = (await this.featureRouter?.reconcile(prevConfig, txn)) ?? [];
        if (activated.length) applied.push(`modules (${activated.join(', ')})`);
        if (preparedCatalog) {
          this.catalog.commit(preparedCatalog);
          applied.push('catalog');
        }
        if (!same(prevTenants, next.tenants) || !same(prevTenancy, next.tenancy)) {
          this.mcp?.refreshClients();
          applied.push(same(prevTenants, next.tenants) ? 'tenancy' : 'tenants');
        }
        if (!same(prevFederation, next.federation)) {
          this.federation?.refreshPeers();
          this.federation?.start();
          applied.push('federation');
        }
        if (!same(prevSecrets, next.secrets)) {
          this.secrets.configure();
          this.startSecretRotation();
          applied.push('secrets');
        }
        if (!same(prevCache, next.cache)) applied.push('cache');
        fault('commit:plugins');
        if (preparedPlugins) {
          // old instances are kept open: calls pinned to the current generation still run their hooks
          pluginsBefore = [...this.plugins.list()];
          await this.plugins.set(preparedPlugins, { close: false });
          applied.push('plugins');
        }
        if (!same(prevPolicy, next.policy)) {
          this.invoker?.refreshPolicy();
          applied.push('policy');
        }
        if (applied.includes('security')) {
          try {
            this.applyTrustProxy();
          } catch (err) {
            logger.error(err instanceof Error ? err.message : String(err));
          }
        }
        fault('commit:servers');
        for (const p of prepared) {
          const cfg = wanted.get(p.serverId)!;
          const entry: (typeof installed)[number] = {
            prepared: p,
            oldConfig: this.registry.getServer(p.serverId),
            oldTools: this.registry.getTools(p.serverId),
            oldCatalog: this.registry.getCatalog(p.serverId),
          };
          entry.old = await this.proxy.install(p);
          installed.push(entry);
          this.registry.register(cfg);
          this.supervisor.adopt(cfg, p, nextSecurity);
        }
        // 13.1.1: the servers prepared aside become visible and routable.
        this.registry.commitStaged(connectedAside);
        // 17.1.0: a changed policy.toolDescriptions applies to the tool lists already received
        if (JSON.stringify(prevConfig.policy?.toolDescriptions) !== JSON.stringify(this.config.policy?.toolDescriptions)) this.registry.reapplyToolGuard();
        fault('commit:final');
      } catch (err) {
        this.rollbacks++;
        this.telemetry.reloads.inc({ result: 'rolled_back' });
        logger.error(`Hot reload failed, rolled back to the previous config: ${err instanceof Error ? err.message : String(err)}`);
        const descriptionsBefore = JSON.stringify(this.config.policy?.toolDescriptions);
        this.config = prevConfig;
        if (descriptionsBefore !== JSON.stringify(prevConfig.policy?.toolDescriptions)) this.registry.reapplyToolGuard();
        // Servers: the previous sessions come back; prepared ones are closed.
        for (const i of installed.reverse()) {
          try {
            await this.proxy.uninstall(i.prepared, i.old);
            if (i.oldConfig) {
              this.registry.register(i.oldConfig);
              this.supervisor.adopt(i.oldConfig, { tools: i.oldTools, catalog: i.oldCatalog });
            }
          } catch (e) {
            logger.error(`Rollback of server ${i.prepared.serverId} incomplete: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        // Plugins: the previous instances (never closed) come back; the new ones are closed.
        if (pluginsBefore) await this.plugins.set(pluginsBefore, { close: false }).catch(() => undefined);
        // Feature modules: compensations in reverse order (reconfigure back, re-init disabled, dispose activated).
        await txn?.rollback();
        try {
          this.router?.update(this.withPortalKeys(prevConfig));
          this.mcp?.update(prevConfig.mcp);
          this.cors = corsMiddleware({ origins: this.corsOrigins(prevConfig) });
          configureRedaction(prevConfig.security?.redactPatterns);
          this.ipFilter = prevConfig.security?.ipAllowlist ? ipAllowlistMiddleware(prevConfig.security.ipAllowlist) : undefined;
          this.jsonParser = express.json({ limit: this.maxBodyBytes() });
          this.supervisor.setReconnectDefaults(prevConfig.reconnect);
          if (prevConfig.logLevel) logger.setLevel(prevConfig.logLevel);
          this.invoker?.refreshPolicy();
          this.mcp?.refreshClients();
          if (!same(prevFederation, next.federation)) this.federation?.refreshPeers();
          if (!same(prevSecrets, next.secrets)) {
            this.secrets.configure();
            this.startSecretRotation();
          }
          if (preparedCatalog) await this.catalog.refresh().catch(() => {});
          this.applyTrustProxy();
        } catch (e) {
          logger.error(`Rollback incomplete: ${e instanceof Error ? e.message : String(e)}`);
        }
        await disposePrepared(new Set(installed.map((i) => i.prepared)));
        throw err;
      }
      txn?.commit();

      // ── Publish: generation N+1 becomes current (the commit point). ──
      const prevGen = this.gens.current.id;
      if (tlsChanged) {
        this.upstreamSecurity = nextSecurity;
        this.mtls.start();
        applied.push('upstream TLS');
      }
      const gen = this.gens.publish(this.snapshot());
      const retireUpstream = (fn: () => void) => {
        if (tlsChanged) this.gens.onTlsRetire(previousSecurity.tlsRevision, fn);
        else this.gens.onRetire(prevGen, fn);
      };
      // What only generation N still uses is released when N retires (its last pinned call ended).
      for (const i of installed) {
        const old = i.old;
        retireUpstream(() => this.proxy.closeRetired(old));
      }
      if (pluginsBefore) {
        const dropped = pluginsBefore.filter((p) => !preparedPlugins!.includes(p));
        this.gens.onRetire(prevGen, () => PluginHost.closeAll(dropped));
      }
      // Removed servers: unlisted and unroutable now; their sessions drain the calls pinned to generation N.
      await Promise.all(
        toRemove.map(async (id) => {
          this.supervisor.forget(id);
          const r = await this.proxy.retire(id).catch(() => undefined);
          this.registry.unregister(id);
          retireUpstream(() => this.proxy.closeRetired(r));
        }),
      );
      if (tlsChanged) retireUpstream(() => previousSecurity.upstreamTls.stop());
      // Modified servers that were down: reconnect with the new config (background retries).
      await this.connectServers(deferredChange);
      // Cached answers of a server whose config changed or that is gone are not served by the new generation.
      if (applied.includes('cache')) this.invoker?.cache?.purge();
      else for (const id of [...toRemove, ...toChange.map((s) => s.id)]) this.invoker?.cache?.purge(id);
      this.invoker?.balancer?.prune();
      this.telemetry.reloads.inc({ result: 'committed' });
      logger.info(
        `Hot reload applied (generation ${gen.id}): ${toAdd.length + toChange.length} (re)connected, ${toRemove.length} removed` +
          (applied.length ? `; updated ${applied.join(', ')}` : ''),
      );
      try {
        await this.plugins.configChanged({ applied, servers: (next.servers ?? []).map((x) => x.id), at: new Date().toISOString() });
      } catch (err) {
        logger.warn(`Plugin configChanged hook failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /** Hot reloads rolled back after a failure (12.0). */
  rollbacks = 0;

  /** `auth.apiKeys` plus the active developer-portal keys (3.8). */
  private withPortalKeys(cfg: GatewayConfig): GatewayConfig {
    if (!cfg.portal?.enabled || cfg.auth?.strategy !== 'api-key') return cfg;
    return { ...cfg, auth: { ...cfg.auth, apiKeys: [...(cfg.auth.apiKeys ?? []), ...this.portal.apiKeys()] } };
  }

  private startSecretRotation(): void {
    this.secrets.startRotation(
      () => this.registry.getAllServers(),
      async (next) => {
        const reg = this.registry.getServer(next.id);
        if (reg) await this.supervisor.connect(reg);
      },
    );
  }

  /** Re-resolve every secret now and reconnect servers whose credentials changed (3.5). */
  async rotateSecrets(): Promise<string[]> {
    return this.secrets.rotateAll(this.registry.getAllServers(), async (next) => {
      const reg = this.registry.getServer(next.id);
      if (reg) await this.supervisor.connect(reg);
    });
  }

  private async connectServers(servers: McpServerConfig[], opts: { staged?: boolean; security?: SessionSecurity } = {}): Promise<void> {
    const enabled = servers.filter((s) => s.enabled !== false);
    if (enabled.length === 0) return;
    logger.info(`Connecting to ${enabled.length} MCP server(s)${opts.staged ? ' (staged until the reload commits)' : ''}...`);

    const outcomes = await Promise.all(
      enabled.map((serverConfig) => {
        this.registry.register(serverConfig, { staged: opts.staged });
        // Failed servers are retried in the background with backoff.
        return this.supervisor.connect(serverConfig, opts.security);
      }),
    );

    const succeeded = outcomes.filter(Boolean).length;
    logger.info(`Connected: ${succeeded}/${enabled.length} servers (${enabled.length - succeeded} failed)`);
  }

  /** The downstream MCP endpoint (undefined when `mcp.enabled` is false or before start). */
  getMcpEndpoint(): McpEndpoint | undefined {
    return this.mcp;
  }

  /** Configured servers plus the ones installed from the catalog (config wins on id clashes). */
  private withInstalled(servers: McpServerConfig[]): McpServerConfig[] {
    const ids = new Set(servers.map((s) => s.id));
    return [...servers, ...this.installed.list().filter((s) => !ids.has(s.id))];
  }

  /** Install a catalog entry as a new server and connect it. */
  async installFromCatalog(entryId: string, req: InstallRequest): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!this.catalog.installEnabled()) return { status: 403, body: { error: 'Forbidden', message: 'Installing from the catalog is disabled (catalog.install: true enables it)' } };
    const entry = this.catalog.get(entryId);
    if (!entry) return { status: 404, body: { error: 'Not Found', message: `Catalog entry "${entryId}" not found` } };
    let server: McpServerConfig;
    try {
      server = buildServerConfig(entry, req);
    } catch (err) {
      return { status: 400, body: { error: 'Bad Request', message: err instanceof Error ? err.message : String(err) } };
    }
    server.tags = [...(server.tags ?? []), `catalog:${entry.id}`];
    return this.reloadLock.runExclusive(async () => {
      if (this.registry.getServer(server.id) || this.withInstalled(this.config.servers).some((s) => s.id === server.id)) {
        return { status: 409, body: { error: 'Conflict', message: `Server "${server.id}" already exists` } };
      }
      await this.installed.add(server);
      await this.connectServers([server]);
      this.gens.publish(this.snapshot()); // 13.2.0: the server set changed → next generation
      logger.info(`Installed "${server.id}" from catalog entry "${entry.id}"`);
      return { status: 201, body: { server: server.id, entry: entry.id, connected: this.proxy.isConnected(server.id), persisted: !!this.config.catalog?.serversFile } };
    });
  }

  /** Remove a server that was installed from the catalog. */
  async uninstallCatalogServer(id: string): Promise<boolean> {
    return this.reloadLock.runExclusive(async () => {
      if (!this.installed.list().some((s) => s.id === id)) return false;
      await this.installed.remove(id);
      if (!this.config.servers.some((s) => s.id === id)) {
        // 13.2.0: like a removal by reload — unroutable now, its session drains the calls pinned before.
        const prevGen = this.gens.current.id;
        this.supervisor.forget(id);
        const r = await this.proxy.retire(id);
        this.registry.unregister(id);
        this.gens.publish(this.snapshot());
        this.gens.onRetire(prevGen, () => this.proxy.closeRetired(r));
      } else this.gens.publish(this.snapshot());
      return true;
    });
  }

  /** Active plugins (in hook order). */
  /** Per-target SIEM export counters (empty when `audit.export` is not configured). */
  auditExportStats(): ExporterStats[] {
    return this.auditExporter?.stats() ?? [];
  }

  /** Send queued audit export records now. */
  flushAuditExport(): Promise<void> {
    return this.auditExporter?.flush() ?? Promise.resolve();
  }

  getPlugins(): readonly string[] {
    return this.plugins.list().map((p) => p.name);
  }

  /** Server registry (read-only use when embedding). */
  getRegistry(): ServerRegistry {
    return this.registry;
  }
}
