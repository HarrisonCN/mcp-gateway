/**
 * Operator diagnostics for upstream TLS. The gateway's transport layer owns enforcement.
 * A probe reports an authenticated handshake to one configured endpoint at a point in time.
 *
 * @module features/pq-tls
 */
import { registerFeature, badRequest } from '../gateway/features.js';
import { MtlsManager } from '../security/mtls.js';
import { effectiveGroups, groupsSupported, type PqTlsSettings } from '../security/pq-transport.js';
import { globToRegExp } from '../utils/tool-filter.js';
import type { GatewayConfig, McpServerConfig } from '../utils/types.js';
import { PqTlsSchema } from './schemas/pq-tls.js';

export { type PqTlsConfig, PqTlsSchema } from './schemas/pq-tls.js';
export { certificateViolations, effectiveGroups, groupsSupported } from '../security/pq-transport.js';

type ProbeTarget = Pick<McpServerConfig, 'id' | 'url' | 'tls' | 'timeout'> & { url: string };
type ProbeTransport = Pick<MtlsManager, 'probeFor'>;
type Handshake = Awaited<ReturnType<ProbeTransport['probeFor']>>;

export interface ProbeResult {
  server: string;
  host: string;
  port: number;
  pq: boolean;
  pqError: string | null;
  pqGroup: string | null;
  protocol: string | null;
  classicalGroup: string | null;
  certificate: Handshake['certificate'];
  violations: string[];
  at: string;
}

const settings = (cfg: GatewayConfig) => cfg.postQuantumTls ? PqTlsSchema.parse(cfg.postQuantumTls) : undefined;

function failureMessage(error: unknown): string {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code && /^[A-Z0-9_]+$/.test(code) ? code : 'TLS authentication or handshake failed';
}

/** Use the same CA, client certificate and name or SPIFFE checks as upstream requests. */
export async function probe(
  cfg: GatewayConfig,
  server: ProbeTarget,
  tls: ProbeTransport = new MtlsManager(() => cfg.mtls, () => cfg.configDir ?? process.cwd()),
): Promise<ProbeResult> {
  const p = settings(cfg) ?? PqTlsSchema.parse({});
  const url = new URL(server.url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const r: ProbeResult = {
    server: server.id, host, port: Number(url.port || 443), pq: false, pqError: null, pqGroup: null,
    protocol: null, classicalGroup: null, certificate: null, violations: [], at: new Date().toISOString(),
  };
  const pq = p.groups.filter((group) => groupsSupported([group]));
  const classic = p.classicalGroups.filter((group) => groupsSupported([group]));
  let hybrid: Handshake | undefined;
  try {
    if (!pq.length) r.pqError = 'no configured hybrid group is available in this runtime';
    else {
      hybrid = await tls.probeFor(server, { mode: 'require', groups: pq.join(':'), certificatePolicy: p.certificatePolicy });
      r.pqGroup = hybrid.group;
      r.pq = hybrid.violations.length === 0;
      r.pqError = r.pq ? null : hybrid.violations.join('; ');
      r.certificate = hybrid.certificate;
    }
  } catch (error) {
    r.pqError = failureMessage(error);
  }
  if (classic.length) {
    try {
      const c = await tls.probeFor(server, { mode: 'prefer', groups: classic.join(':'), certificatePolicy: p.certificatePolicy });
      r.protocol = c.protocol;
      r.classicalGroup = c.group;
      r.certificate ??= c.certificate;
      r.violations.push(...c.violations);
    } catch (error) {
      if (!r.pq) r.violations.push(`classical handshake failed: ${failureMessage(error)}`);
    }
  }
  if (p.mode === 'require' && !r.pq) r.violations.unshift('upstream did not verify a hybrid handshake (mode: require)');
  if (hybrid?.violations.length && p.mode === 'require') r.violations.push(...hybrid.violations);
  return r;
}

function runtimeTargets(servers: McpServerConfig[]): Array<McpServerConfig & { url: string }> {
  return servers.filter((s): s is McpServerConfig & { url: string } =>
    s.enabled !== false && s.transport !== 'stdio' && !!s.url);
}

function matchedTls(servers: McpServerConfig[], p: PqTlsSettings): Array<McpServerConfig & { url: string }> {
  const matchers = p.servers.map(globToRegExp);
  return servers.filter((s): s is McpServerConfig & { url: string } =>
    s.enabled !== false && s.transport !== 'stdio' && !!s.url && /^(https|wss):/i.test(s.url) &&
    matchers.some((re) => re.test(s.id) || (s.replicaOf !== undefined && re.test(s.replicaOf))));
}

registerFeature({
  id: 'pq-tls',
  since: '9.7.0',
  summary: 'Post-quantum TLS: upstream hybrid negotiation, authenticated probes and peer certificate policy',
  mount(router, ctx) {
    const probes = new WeakMap<McpServerConfig, { manager: ProbeTransport | undefined; result: ProbeResult }>();
    let probing = false;
    router.get('/', (_req, res) => {
      const tls = ctx.upstreamTls?.();
      const cfg = tls?.config ?? ctx.config();
      const p = settings(cfg);
      const groups = p?.groups ?? ['X25519MLKEM768'];
      const available = ctx.upstreamServers?.() ?? cfg.servers;
      const targets = !p ? [] : p.runtimePolicy ? runtimeTargets(available) : matchedTls(available, p);
      res.set('Cache-Control', 'no-store').json({
        configured: !!p,
        mode: p?.mode ?? 'off',
        runtimePolicyConfigured: !!p?.runtimePolicy,
        supported: groups.some((group) => groupsSupported([group])),
        capabilities: groups.map((group) => ({ group, supported: groupsSupported([group]) })),
        openssl: process.versions.openssl,
        groups: p ? effectiveGroups(p) ?? null : null,
        certificatePolicy: p?.certificatePolicy ?? null,
        servers: targets.map((s) => {
          const saved = probes.get(s);
          return {
            id: s.id, url: new URL(s.url).origin,
            lastProbe: saved && saved.manager === tls?.manager ? saved.result : null,
            runtimePolicy: tls?.manager.describeRuntimePolicy(s) ?? null,
            lastConnection: tls?.manager.observation(s) ?? { status: 'Unknown' },
          };
        }),
      });
    });
    router.post('/probe', async (req, res) => {
      const tls = ctx.upstreamTls?.();
      const cfg = tls?.config ?? ctx.config();
      const p = settings(cfg);
      if (!p) return badRequest(res, 'postQuantumTls is not configured');
      // The old A/B probe intentionally varies the configured groups. It is not evidence for a new runtime layer.
      if (p.runtimePolicy) return void res.status(409).json({
        error: 'Conflict', message: 'Legacy A/B probing is unavailable with runtime policy; inspect actual upstream connections',
      });
      const body = req.body as { server?: unknown } | undefined;
      const want = body?.server;
      if (want !== undefined && (typeof want !== 'string' || !want.trim())) return badRequest(res, '"server" must be a nonempty id');
      const list = matchedTls(ctx.upstreamServers?.() ?? cfg.servers, p).filter((s) => want === undefined || s.id === want);
      if (want && !list.length) return void res.status(404).json({ error: 'Not Found', message: 'No matching TLS upstream covered by postQuantumTls.servers' });
      if (probing) return void res.status(429).json({ error: 'A TLS probe is already running' });
      probing = true;
      try {
        const results = [];
        for (const server of list) {
          const result = await probe(cfg, server, tls?.manager);
          probes.set(server, { manager: tls?.manager, result });
          results.push(result);
        }
        res.set('Cache-Control', 'no-store').json({ probed: results.length, pq: results.filter((r) => r.pq).length, results });
      } finally {
        probing = false;
      }
    });
  },
});
