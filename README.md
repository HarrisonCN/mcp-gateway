<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/readme-banner-dark.svg">
    <img alt="Sigilrail: The Trust Layer for AI Agents." src="assets/brand/readme-banner-light.svg" width="880">
  </picture>
</p>

<p align="center"><b>Connect. Authorize. Verify.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@winstonsayno/mcp-gateway"><img alt="npm" src="https://img.shields.io/npm/v/@winstonsayno/mcp-gateway?label=npm&color=111827"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml/badge.svg"></a>
  <a href="https://securityscorecards.dev/viewer/?uri=github.com/HarrisonCN/sigilrail"><img alt="OpenSSF Scorecard" src="https://api.securityscorecards.dev/projects/github.com/HarrisonCN/sigilrail/badge"></a>
  <a href="https://nodejs.org"><img alt="Node.js 24 or newer" src="https://img.shields.io/badge/node-%3E%3D24-111827"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-111827"></a>
</p>

<p align="center">
  <a href="docs/README.md">Documentation</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="https://harrisoncn.github.io/sigilrail/">Live demo</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="https://github.com/HarrisonCN/sigilrail/releases">Releases</a> ·
  <a href="docs/CONTRIBUTING.md">Contributing</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a>
</p>

# Sigilrail

**The Trust Layer for AI Agents.** Sigilrail is an open-source security gateway for AI agents and the
[Model Context Protocol](https://modelcontextprotocol.io) (MCP). It puts one authenticated, policy-checked and
observable endpoint in front of your MCP servers, with an A2A bridge for agent-to-agent traffic and hybrid
post-quantum cryptography in development.

Agents, IDEs and LLM apps connect once, over MCP Streamable HTTP at `/mcp` or a REST API under `/api/v1`. Sigilrail
works out who is calling, checks what they may do, routes the call, authorizes it again against its final target and
records what happened. Keys, scopes, rate limits, policy, logs and metrics live in one place instead of in every
client.

> **Sigilrail is the new name of mcp-gateway.** The rename covers the project, the repository and the docs. The npm
> package `@winstonsayno/mcp-gateway`, the `mcp-gateway` command, the `ghcr.io/harrisoncn/mcp-gateway` image, the
> `mcp-gateway.yml` config file, environment variables, metric names and protocol identifiers keep their names, so
> every command below works as written. See [migrating to the Sigilrail name](docs/migration/sigilrail.md).

> **17.1.2 is the current release — released by owner decision; external security review and dedicated-hardware soak
> not yet performed.** 15.0.0 and 16.0.0 never shipped as stable releases, so 17.0.0 is the first stable major after
> 14.9 and carries every breaking change of 15.0, 16.0 and 17.0 (Node.js ≥ 24, config schema v13 only, plugin API v6
> only, no inline module plugins). Test it in staging first; see [release gates](docs/release-gates.md). Upgrading from
> 14.9: [migrating to v15](docs/migrating-to-v15.md) · [v16](docs/migrating-to-v16.md) ·
> [v17](docs/migrating-to-v17.md). Staying on 14.9: `npm i @winstonsayno/mcp-gateway@v14-lts`, image `:14`.
> The `main` branch is developing 18.0 (post-quantum security foundation); it is not published to npm yet.

Current npm release: **17.1.2**. [Latest GitHub release](https://github.com/HarrisonCN/sigilrail/releases/latest).

## Contents

- [Why Sigilrail?](#why-sigilrail)
- [Features](#features)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Minimal configuration](#minimal-configuration)
- [Connect clients and LLMs](#connect-clients-and-llms)
- [Post-quantum security](#post-quantum-security)
- [Dashboard](#dashboard)
- [Security model](#security-model)
- [Observability](#observability)
- [Ecosystem](#ecosystem)
- [Supported versions](#supported-versions)
- [Roadmap](#roadmap)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Why Sigilrail?

An MCP tool call can read files, call internal APIs and spend money on behalf of a model. A general API gateway sees
an HTTP request; it does not know which MCP tool is being called, which tenant's agent is calling it, whether the tool
description was tampered with, or whether a failover just moved the call to a server the caller may not use.
Sigilrail understands MCP and treats every tool call as a privileged action:

- **Checked twice.** A call is authorized when it arrives and again against its final target, right before it is sent
  upstream, even when routing, a rollout or a failover moved it to another server.
- **Fails closed.** If a security module (DLP, prompt-injection sanitising, policy engine, approvals, …) is configured
  but fails, the calls it governs are refused instead of slipping through.
- **Watches the tools themselves.** Tool titles, descriptions and schemas are scanned for prompt injection before they
  reach a model, and a description that changes after it was first listed (a "rug pull") is flagged or hidden.
- **One identity and policy layer.** API keys, JWT and OAuth 2.1 map to the same scopes, tenants and policies on REST,
  `/mcp` and the bridges, so every client is held to the same rules.
- **Ready for the post-quantum transition.** Agent traffic recorded today could be decrypted later. The 18.0 line adds
  hybrid ML-KEM key exchange on upstream TLS and hybrid ML-DSA signatures, opt-in and documented with their limits.
- **Shipped like infrastructure.** Signed multi-arch images with SLSA provenance and SBOMs, a Helm chart and a
  Kubernetes operator, Prometheus metrics, OpenTelemetry traces and an audit log.

## Features

Unmarked items ship in 17.1.2. **Experimental** items ship but are opt-in and not yet proven in production.
**18.0 (in development)** items are on `main` and not published.

**Agent connectivity**
- MCP endpoint at `/mcp` (Streamable HTTP; protocol revisions `2025-11-25`, `2025-06-18` and `2025-03-26`) that
  aggregates tools, resources and prompts from every upstream, with progress, cancellation, logging, completions and
  subscriptions.
- Upstream transports: `stdio`, `streamable-http`, legacy `sse` (servers on `2024-11-05` stay supported) and
  `websocket`; [external REST APIs](docs/guides/api-upstreams.md) exposed as tools.
- REST API under `/api/v1`, an [OpenAI-compatible tools proxy and an A2A bridge](docs/guides/bridges.md), and
  [A2A federation](docs/guides/a2a-federation.md).

**Identity and access**
- API keys (constant-time compare, `sha256:` digests, expiry / disable), JWT (HMAC, PEM or JWKS; issuer / audience /
  exp checks) and OAuth 2.1 resource server per the MCP authorization spec. Misconfiguration fails closed.
- Per-key scopes (server and tool globs, own rate limit), tenants with roles, sliding-window rate limits and
  brute-force lockout, enforced on REST and `/mcp`.

**Zero-trust enforcement**
- Authorization re-checked against the final target after any reroute; feature modules with declared
  `closed` / `open` / `degrade` failure policies.
- Upstream mTLS with SPIFFE identities and certificate rotation; Host / Origin checks against DNS rebinding, IP
  allowlists, body and argument limits, hash-based CSP; stdio servers with an environment allowlist and optional
  uid / gid, cwd and sandbox wrapper ([stdio isolation](docs/security/stdio-isolation.md)).

**Tool governance**
- Tool description scanning (17.1, `policy.toolDescriptions`) against poisoned and changed descriptions
  ([guide](docs/guides/tool-descriptions.md)); tool allow / deny filters; output filtering for prompt injection.
- Opt-in modules under `features:` — [Cedar / OPA policies](docs/guides/policy-engine.md), [DLP](docs/guides/dlp.md),
  [sanitising](docs/guides/sanitize.md), [approval flows](docs/guides/approval-flows.md),
  [real-time budgets](docs/guides/realtime-budgets.md). These modules are compact and unit-tested but have seen far
  less real-world use than the core; test them in your environment before relying on one.

**Post-quantum cryptography**
- **18.0 (in development):** hybrid ML-KEM TLS 1.3 on Streamable HTTP, SSE and WebSocket upstreams
  ([guide](docs/guides/pq-tls.md)) and an ML-DSA provider with pinned verification.
- **Experimental:** hybrid Ed25519 + ML-DSA identity documents, signed tool manifests, signed audit checkpoints and
  plugin signatures ([guide](docs/guides/pq-identity.md)). See [Post-quantum security](#post-quantum-security).

**Observability**
- Prometheus metrics, OpenTelemetry tracing, an optional SQLite audit log, secret redaction, a web dashboard and an
  [operations console](docs/guides/operations-console.md) with per-call traces and policy denial explanations.

**Deployment**
- npm package and library API, signed multi-arch Docker images, Helm chart, Kubernetes operator,
  [GitOps](docs/guides/gitops.md) with signed releases, and an edge runtime (`@winstonsayno/mcp-gateway/edge`) for
  Cloudflare Workers, Deno and Bun.

**Developer experience**
- CLI: `init`, `desktop`, `validate`, `diff` / `apply`, `gen-key` / `hash-key`, `config migrate`, `bench`,
  `conformance`, `policy test`, `tenancy report`, `tasks`, `regions`, `edge`, `gitops`, `plugin`, `pq`, `operator`.
- Tool schemas for OpenAI, OpenAI Responses and Anthropic, and client libraries for JavaScript / TypeScript, Python,
  Go, Kotlin and Swift.

Other experimental modules: [confidential computing / TEE attestation](docs/guides/confidential.md),
[edge autonomy](docs/guides/edge-autonomy.md) and [privacy computing](docs/guides/privacy.md). `validate`, startup and
`GET /api/v1/security` identify enabled experimental modules.

## Architecture

<p align="center">
  <img alt="Sigilrail architecture: clients connect to the gateway, which authenticates, authorizes, governs tools, routes, re-authorizes the final target and verifies upstream identity before reaching MCP servers, external REST APIs and A2A peers." src="assets/brand/architecture.svg" width="880">
</p>

Each call is authenticated, authorized against the caller's scope, routed (a routing split is decided and authorized
**before** any cache lookup), passed through the configured security modules and then authorized once more against the
final target right before it is sent upstream. Feature modules are loaded on demand: a module is only imported when its
section is present in the config. Dashed stages are in development on `main`.

## Quick start

Requires Node.js 24 or newer. The commands use the published package and its `mcp-gateway` command. A `sigilrail`
alias for the same command ships with the first release made after the rename.

### npm / npx

```bash
npx @winstonsayno/mcp-gateway init      # writes mcp-gateway.yml (loopback, two example stdio servers)
npx @winstonsayno/mcp-gateway gen-key   # prints a key for clients and its sha256 digest for the config
# add the digest to mcp-gateway.yml (see Minimal configuration below), then:
npx @winstonsayno/mcp-gateway validate --strict   # schema check; exits 2 on security warnings
npx @winstonsayno/mcp-gateway start
```

Or install it globally: `npm i -g @winstonsayno/mcp-gateway && mcp-gateway start`. The dashboard is at
`http://localhost:4000/dashboard`.

Already using Claude Desktop, Cursor, Windsurf or VS Code? `mcp-gateway desktop` writes a loopback profile with a
generated key that imports the MCP servers that client already has.

> Without auth the gateway **refuses to start** on a non-loopback address. Configure auth before binding to
> `0.0.0.0`, or — only on a trusted network — pass `start --insecure` (`security.insecure: true`).

### Docker (GHCR)

Multi-arch images (`linux/amd64`, `linux/arm64`) are published as `ghcr.io/harrisoncn/mcp-gateway` with tags
`<version>`, `<major>.<minor>`, `<major>` and `latest`. They run as the unprivileged `node` user and read
`/app/mcp-gateway.yml`.

```bash
docker run -d -p 4000:4000 \
  -v "$PWD/mcp-gateway.yml:/app/mcp-gateway.yml:ro" \
  -v mcp-gateway-data:/app/data \
  -e MCP_GATEWAY_HOST=0.0.0.0 \
  -e MCP_GATEWAY_API_KEYS=sha256:<digest from gen-key> \
  ghcr.io/harrisoncn/mcp-gateway:17
```

`MCP_GATEWAY_API_KEYS` (comma-separated, plain or `sha256:<hex>`) turns on API-key auth without editing the file, and
`MCP_GATEWAY_HOST` overrides the loopback `host` written by `init` so the published port is reachable. stdio servers
run inside the container, which ships Node.js / npm; install anything else (Python, `uvx`, …) in a derived image. A
Docker Compose example with Prometheus is in [`examples/docker`](examples/docker).

Every image is signed with cosign (keyless, GitHub OIDC) and carries SLSA provenance and SBOM attestations. Verify
before you deploy, and pin the digest it prints. The identity pattern accepts images built before and after the
repository rename:

```bash
cosign verify ghcr.io/harrisoncn/mcp-gateway:17.1.2 \
  --certificate-identity-regexp '^https://github.com/HarrisonCN/(mcp-gateway|sigilrail)/.github/workflows/docker.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

More in [supply chain](docs/security/supply-chain.md).

### Kubernetes (Helm)

The chart lives in this repository (it is not published to a chart registry) and requires an API key:

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
kubectl create secret generic gw-secrets --from-literal=MCP_GATEWAY_API_KEYS=sha256:<digest from gen-key>
helm install gw ./deploy/helm/mcp-gateway --set existingSecret=gw-secrets
```

Gateway config goes in the chart's `config:` value. Pods run non-root with a read-only root filesystem; probes use
`/api/v1/health/live` and `/api/v1/health/ready`; HPA, PDB, `ServiceMonitor` and the operator (`McpGateway` CRD) are
off by default. See the [chart README](deploy/helm/mcp-gateway/README.md) and the
[Kubernetes guide](docs/guides/kubernetes.md).

## Minimal configuration

`mcp-gateway.yml` — an authenticated gateway with one stdio server:

```yaml
version: 13            # config schema v13 (17.0 refuses v12 files: mcp-gateway config migrate --to v13)
host: 127.0.0.1        # 0.0.0.0 only together with auth
port: 4000

auth:
  strategy: api-key
  apiKeys:
    - sha256:<digest printed by gen-key>

security:
  dnsRebindingProtection: true   # Host / Origin checks on /mcp and the API
  authLockout: true              # lock out IPs after repeated failed keys

servers:
  - id: filesystem
    name: Filesystem
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
```

Every key, environment override, scope and module section is in the
[configuration reference](docs/configuration.md); more complete files are in [`examples/`](examples).

## Connect clients and LLMs

```bash
# REST
curl -H "Authorization: Bearer $KEY" http://localhost:4000/api/v1/tools
curl -X POST http://localhost:4000/api/v1/tools/call \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"tool": "read_text_file", "arguments": {"path": "/tmp/hello.txt"}}'

# Claude Code
claude mcp add --transport http sigilrail http://localhost:4000/mcp --header "Authorization: Bearer $KEY"
```

```jsonc
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "sigilrail": { "url": "http://localhost:4000/mcp", "headers": { "Authorization": "Bearer <key>" } } } }
```

stdio-only clients can bridge with [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):
`npx mcp-remote http://localhost:4000/mcp --header "Authorization: Bearer <key>"`.

**Any LLM with function calling.** The gateway does not call a model itself. `GET /api/v1/tools?format=openai`
(Chat Completions — OpenAI, DeepSeek and other compatible APIs), `format=openai-responses` (Responses API — OpenAI,
xAI Grok) or `format=anthropic` (Claude Messages API) returns the tools the caller may use plus a `mapping` from each
LLM tool name to the gateway `{ server, tool }`; execute the model's tool calls with `POST /api/v1/tools/call`. A
complete loop is in [`examples/llm-tools`](examples/llm-tools); the [OpenAI-compatible bridge](docs/guides/bridges.md)
can also run the loop inside the gateway. These are plain HTTP integrations, not partnerships with model vendors.

**Web pages and apps.** Use REST or the [client libraries](#ecosystem). Never ship a long-lived API key in a browser
bundle or app binary: put your backend in the middle, or have it mint short-lived scoped JWTs (`auth.jwt.requireExp`,
`maxTokenAgeSeconds`, `mcp_servers` / `mcp_tools` claims) and restrict origins with `cors.origins` and
`mcp.allowedOrigins`.

## Post-quantum security

Post-quantum support is being added in layers. Each layer protects one specific thing. None of them on its own makes
the whole system post-quantum secure, and none has had an independent review yet.

| Layer | What it protects | Status |
|---|---|---|
| Hybrid key agreement on upstream TLS | Gateway → remote MCP server traffic over Streamable HTTP, SSE and WebSocket, against "record now, decrypt later" | 18.0, in development (`features.pqTls`) |
| Hybrid application signatures | Gateway identity documents, tool manifests, audit checkpoints and plugin signatures | Experimental (`features.pqIdentity`) |
| Client → gateway TLS | Traffic from agents and apps to Sigilrail | Not covered: terminate TLS in front of the gateway with a stack you control |
| Certificates and peer authentication | Who the TLS peer is | Classical X.509 / SPIFFE; not post-quantum |
| OAuth, JWT and API keys | Caller identity | Classical; unchanged |

- **Key agreement.** `features.pqTls` accepts the RFC 10024 hybrid groups `X25519MLKEM768` (default),
  `SecP256r1MLKEM768` and `SecP384r1MLKEM1024` on TLS 1.3. Modes: `off`, `prefer` (a verified classical handshake is
  an allowed, logged fallback) and `require` (only hybrid groups on an authenticated TLS 1.3 connection). Available
  groups depend on the OpenSSL build; `GET /api/v1/admin/pq-tls` shows the negotiated group per upstream.
- **Signatures.** ML-DSA-44, ML-DSA-65 (key-generation default) and ML-DSA-87 (FIPS 204). Every signed document
  carries separate Ed25519 and ML-DSA signatures and both must verify against an independently provisioned trust pin.
  `mcp-gateway pq info` reports which provider is in use.
- **Crypto agility.** Group and parameter-set registries are shared by config validation, transport and signatures,
  so an algorithm can be added or withdrawn in one place.
- **Limits.** The stable-release gates for 18.0 need dedicated infrastructure and an independent reviewer and are not
  met. Hop-by-hop evidence for federation, A2A, Redis, external APIs, edge and SDKs, and key lifecycle (rotation,
  revocation, KMS) are planned.

Details: [post-quantum security foundation](docs/v18/security-foundation.md) ·
[cryptographic inventory](docs/security/cryptographic-inventory.md) · [PQ TLS guide](docs/guides/pq-tls.md) ·
[PQ identity guide](docs/guides/pq-identity.md).

## Dashboard

The built-in web UI at `/dashboard` covers guided setup, live traffic, latency and errors, server health, a tool
playground and request history. The [live demo](https://harrisoncn.github.io/sigilrail/dashboard/) runs the same dashboard with
simulated data in your browser; no gateway runs behind it.

<p align="center"><img alt="Dashboard overview (screenshot taken before the rename)" src="docs/images/dashboard-overview.png" width="820"></p>

## Security model

The gateway executes tool calls that can read files, call APIs and spend money: treat it as a privileged service.
**Operators are root-equivalent** (they can change which commands stdio servers run), so give end users scoped keys
or tenant roles.

**Authorization is re-checked after rerouting.** A call can be moved to another server after the first check — by a
`routing` split, `rollouts`, `blue-green`, `self-healing` or a `realtime-budgets` downgrade. Right before the upstream
send, the gateway authorizes the call again against its **final** target (caller scope, tool exposure, tool policy,
data residency and the security guard modules) and then freezes that target. A refused reroute answers `-32003` with
`data.decision: "reroute-denied"`.

**Failed modules have an explicit failure policy.** Every feature module declares one:

| Policy | Modules | While the module is configured but failed |
|---|---|---|
| `closed` | security and enforcement: `dlp`, `sanitize`, `agent-identity`, `policy-engine`, `approval-flows`, `confidential`, `privacy`, `anomaly`, `multimodal`; quota: `console`, `realtime-budgets` | the calls it governs are refused with `-32026` (`data.decision: "module-failed"`); the gateway keeps running |
| `open` | analytics and optimisation, e.g. `genai-otel`, `billing`, `sla`, `semantic-cache`, `rollouts` | its hooks are skipped |
| `degrade` | e.g. `offline`, `self-healing`, `blue-green`, `edge-autonomy` | hooks skipped; results carry `_meta["mcp-gateway/degraded"]` |

Fail-closed is **scoped**: a failed module refuses only the calls in its own configured scope (for example
`dlp.servers`); when that scope cannot be determined it refuses every tool call. Security modules are always `closed`;
`modules.failurePolicy` may override only `console`, `realtime-budgets` and `billing`.
`GET /api/v1/admin/kernel` shows each module's state and policy.

**Hot reload is staged: Prepare → Validate → Commit.** New connections, catalog and modules are built aside; servers
added by a reload stay hidden (not listed, routed or authorized) until the commit, and removed servers are only
disconnected after a successful commit. An invalid config is rejected and the running one keeps serving.

**Tenant isolation, audit and supply chain.** Tenants scope keys, servers, quotas and audit records; audit records
keep request metadata, never arguments or results. Images are signed with cosign and carry SLSA provenance and SBOMs;
plugins can be signed and verified.

**Error codes** on `/mcp` (REST answers `403` with the same `code`):

| Code | Meaning |
|---|---|
| `-32003` | forbidden: outside the caller's scope, denied by policy, or `reroute-denied` |
| `-32026` | a `closed` module covering this call has failed (`module-failed`) |

**Secure defaults and checks.** No auth means loopback only; the Helm chart requires an API key; stdio servers do not
inherit `MCP_GATEWAY_*` variables. `mcp-gateway validate --strict` fails on security warnings and
`GET /api/v1/security` reports the running posture. CI runs CodeQL, OpenSSF Scorecard, Trivy, `npm audit` and
property tests; there has been **no independent third-party audit**. Details:
[threat model](docs/security/threat-model.md), [deployment checklist](docs/deployment.md#security-checklist).

**Advisories and reporting.** Fixed advisories (MGW-2026-001 onwards) and the versions that carry each fix are listed
in [SECURITY.md](SECURITY.md#security-advisories). Report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/HarrisonCN/sigilrail/security/advisories/new)
(see [SECURITY.md](SECURITY.md#reporting-a-vulnerability)), never with details in public issues.

## Observability

- **Metrics** — `GET /api/v1/metrics` returns JSON aggregates (requests, errors, latency, per-server state). With
  `monitor.prometheus: true`, Prometheus text is served at `/metrics` and `/api/v1/metrics?format=prometheus`. Metric
  names include `mcp_gateway_requests_total`, `mcp_gateway_errors_total`, `mcp_gateway_request_duration_seconds`,
  `mcp_gateway_server_up`, `mcp_gateway_authz_denials_total`, `mcp_gateway_reroute_denials_total`,
  `mcp_gateway_module_failure_denials_total` and `mcp_gateway_degraded_calls_total`. Metrics are public by default;
  require auth with `auth.protect.metrics`.
- **Audit log** — `audit.enabled: true` keeps request metadata (never arguments or results) in SQLite via the built-in
  `node:sqlite`; `GET /api/v1/requests` queries it with filters and paging, and `audit.export` forwards records to a
  SIEM. Refused reroutes and calls refused by a failed module are recorded too.
- **Tracing** — OpenTelemetry spans per upstream call, exported over OTLP/HTTP without an SDK
  (`observability.tracing`), with W3C `traceparent` propagation.
- **Health** — `/api/v1/health/live`, `/api/v1/health/ready`, `/api/v1/health`; live stats at `/api/v1/stats` and the
  SSE stream `/api/v1/events`, which feed the dashboard.

See [Observability](docs/configuration.md#observability) and [Audit log](docs/configuration.md#audit-log).

## Ecosystem

| Integration | Status | Where |
|---|---|---|
| MCP (Streamable HTTP, SSE, WebSocket, stdio) | Supported | `/mcp` and upstream transports |
| A2A | Supported (bridge and federation) | [bridges](docs/guides/bridges.md), [federation](docs/guides/a2a-federation.md) |
| JavaScript / TypeScript | Supported | [`clients/js`](clients/js) (`@winstonsayno/mcp-gateway-client`), library API |
| Python | Supported | [`clients/python`](clients/python) |
| Go | Supported | [`clients/go`](clients/go) |
| Kotlin / Android | Supported | [`clients/kotlin`](clients/kotlin) |
| Swift | Supported | [`clients/swift`](clients/swift) |
| Docker | Supported | `ghcr.io/harrisoncn/mcp-gateway`, [`examples/docker`](examples/docker) |
| Kubernetes | Supported | [Helm chart](deploy/helm/mcp-gateway/README.md) and operator |
| Cloudflare Workers, Deno, Bun | Supported for Streamable HTTP upstreams | [edge runtime](examples/edge) |

## Supported versions

| Line | Latest | npm dist-tag | Image tag | Status |
|---|---|---|---|---|
| 17.x | 17.1.2 | `latest`, `next` | `:17`, `:latest` | Current — new features, bug and security fixes. Released by owner decision; external security review and dedicated-hardware soak not yet performed |
| 18.0 | in development on `main` | — | — | Post-quantum security foundation; not published |
| 15.x / 16.x | — | — | — | Prerelease lines only (15.0.0-rc.4, 16.0.0-rc.1); never shipped as stable — their changes are in 17.0.0 |
| 14.x | 14.9.2 | `v14-lts` | `:14` | Maintained — security and critical bug fixes for existing users; upgrade to 17.x |
| 13.x | 13.9.5 | `v13-lts` | `:13` | Maintained — security and critical bug fixes, no earlier than 2027-04-30; upgrade to 14.x |
| 12.x | 12.0.15 | `v12-0` | `:12` | Superseded — upgrade to 13.x |
| 11.x | 11.2.0 | — | `:11` | Superseded — upgrade to 13.x |
| 10.x (LTS) | 10.9.16 | `v10-lts` | `:10` | Bug and security fixes until 2027-10-31, then security fixes only until 2028-10-31 |
| < 10.0 | — | — | — | Unsupported — upgrade with `mcp-gateway migrate` |

```bash
npm i @winstonsayno/mcp-gateway            # 17.x
npm i @winstonsayno/mcp-gateway@v14-lts    # 14.9.x
npm i @winstonsayno/mcp-gateway@v10-lts    # 10.x LTS
```

Upgrading from older lines is covered in [versions](docs/versions.md) and the migration guides in
[`docs/guides`](docs/guides). The project follows [Semantic Versioning](https://semver.org/). Within a major line the
`/api/v1` REST API, `/mcp` behaviour, the config schema, CLI commands and flags, root library exports and Prometheus
metric names change only in backward-compatible ways — see
[stability and versioning](docs/api-reference.md#stability-and-versioning).

## Roadmap

| Status | Work |
|---|---|
| Available | MCP gateway core, identity and access, re-authorization, fail-closed modules, tool description scanning, observability, signed images, Helm chart and operator |
| Experimental | Hybrid ML-DSA identity, signed audit checkpoints and plugin signatures; confidential computing; edge autonomy; privacy computing |
| In development | 18.0: hybrid ML-KEM TLS on upstreams, ML-DSA provider qualification, cross-implementation TLS testing |
| Planned | Security profiles (Classic, Hybrid Preferred, Hybrid Required, PQC Native) across hops; key lifecycle and KMS; multi-instance audit; agent trust evidence in the dashboard and telemetry; npm package and image under the Sigilrail name |

The detailed plan is in the [roadmap](docs/ROADMAP.md) and the [18.0 foundation](docs/v18/security-foundation.md).

## Documentation

| | |
|---|---|
| [Getting started](docs/guides/getting-started.md) | First gateway, step by step |
| [Configuration](docs/configuration.md) | Every config key, env overrides, scopes, hot reload |
| [API reference](docs/api-reference.md) | REST `/api/v1`, admin API, `/mcp`, error codes |
| [Deployment](docs/deployment.md) | Docker, Kubernetes, reverse proxy, systemd, security checklist |
| [Guides](docs/guides) | One page per module, plus migration guides |
| [Security](SECURITY.md) · [Threat model](docs/security/threat-model.md) | Advisories, hardening, trust boundaries |
| [Migrating to the Sigilrail name](docs/migration/sigilrail.md) | What changed, what keeps its old name and why |
| [Brand guidelines](assets/brand/brand-guidelines.md) | Logo, colours and type |
| [Changelog](CHANGELOG.md) | Every release |
| [Dashboard](dashboard/README.md) | The built-in web UI |

## Contributing

```bash
git clone https://github.com/HarrisonCN/sigilrail.git && cd sigilrail
npm ci
npm run typecheck && npm test
npm run dev -- start -c examples/basic/mcp-gateway.yml
```

See [CONTRIBUTING.md](docs/CONTRIBUTING.md) for the project structure and pull request guidelines, and
[SECURITY.md](SECURITY.md#reporting-a-vulnerability) for reporting vulnerabilities. When a change is user-facing,
update every README (English, 简体中文, 日本語 and 한국어).

## License

[MIT](LICENSE) © 2026 HarrisonCN
