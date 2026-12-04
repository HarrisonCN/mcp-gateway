<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/readme-banner-dark.svg">
    <img alt="Sigilrail · Connect. Authorize. Verify." src="assets/brand/readme-banner-light.svg" width="880">
  </picture>
</p>

<h1 align="center">Sigilrail</h1>
<p align="center"><b>One gateway for AI agents and their tools.</b><br>
Route MCP traffic, control what each caller can do, and see what actually ran.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@winstonsayno/mcp-gateway"><img alt="npm stable version" src="https://img.shields.io/npm/v/@winstonsayno/mcp-gateway?label=npm&color=111827"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-111827"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> · <a href="#architecture">Architecture</a> ·
  <a href="#post-quantum-security">Trust roadmap</a> · <a href="docs/README.md">Docs</a> ·
  <a href="https://harrisoncn.github.io/sigilrail/dashboard/">Dashboard demo</a> · <a href="SECURITY.md">Security</a><br>
  English · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

Sigilrail is an open-source gateway for the [Model Context Protocol](https://modelcontextprotocol.io/) (MCP).
Instead of giving every agent direct access to every server, expose one authenticated endpoint. Sigilrail
applies scopes, routes each tool call, rechecks permission against the final target, and records the outcome.
Use `/mcp` for MCP clients, `/api/v1` for applications, or the [A2A bridge](docs/guides/bridges.md) for agent-to-agent traffic.

> **Previously mcp-gateway.** The npm package, CLI, image, config filename and protocol identifiers keep their
> existing names. [Rename and compatibility guide](docs/migration/sigilrail.md).

## Quick start

**Requires Node.js 24+.** Run in a new directory. This first check proves the gateway is up without starting
an upstream. Keep the listener on loopback; configure authentication before exposing it to a network.

### Minimal configuration

Save as `mcp-gateway.yml`:

```yaml
version: 13
host: 127.0.0.1
port: 4000
servers: []
```

```bash
npx --yes @winstonsayno/mcp-gateway validate -c mcp-gateway.yml
npx --yes @winstonsayno/mcp-gateway start -c mcp-gateway.yml
```

In a second terminal:

```bash
curl -fsS http://127.0.0.1:4000/api/v1/health
```

Open [the local dashboard](http://127.0.0.1:4000/dashboard). To make your first real tool call, add a server
from the [basic example](examples/basic/mcp-gateway.yml) and connect a client using the
[API reference](docs/api-reference.md) or the [client guides](#documentation). Start with an upstream and directory
you trust, not a filesystem-wide share.

## Architecture

<p align="center">
  <img src="assets/brand/architecture.svg" alt="MCP clients enter through Sigilrail. It authenticates and authorizes the caller, applies configured policy, routes the call and re-authorizes the final target before dispatch." width="880">
</p>

| Need | What Sigilrail does |
|---|---|
| Connect tools | Aggregates MCP tools, resources and prompts from stdio, Streamable HTTP, legacy SSE and WebSocket upstreams. |
| Control access | Supports API keys, JWT and OAuth resource-server flows, with scopes, tenant roles and rate limits. |
| Govern a call | Rechecks the final target after rerouting. Configured enforcement modules have explicit failure policies; tool description scanning is opt-in. |
| Operate the gateway | Exposes health, Prometheus metrics, OpenTelemetry traces, audit metadata and a built-in dashboard. |

The [online dashboard demo](https://harrisoncn.github.io/sigilrail/dashboard/) uses simulated traffic. It is not a live gateway.

## Supported versions

Current npm release: **17.1.2**. [Stable GitHub release](https://github.com/HarrisonCN/sigilrail/releases/latest).

| Track | Install or evaluate | Intended use |
|---|---|---|
| 17.x | npm stable package; [verify image tags before deploying](docs/deployment.md#images-and-tags) | Existing MCP routing, access policy and operations |
| 18.0 RC | [GitHub pre-release and checksums](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.0.0-rc.2); exact GHCR tag below | Staging and compatibility tests only |
| Maintained lines | [Version and support policy](docs/versions.md) | Backports and migration options |

```bash
docker pull ghcr.io/harrisoncn/mcp-gateway:18.0.0-rc.2
```

Version 17 was **Released by owner decision; external security review and dedicated-hardware soak not yet performed**.
See the [release gates](docs/release-gates.md) and [v17 migration guide](docs/migrating-to-v17.md).
For Docker, Helm, reverse proxies and deployment hardening, see the [deployment guide](docs/deployment.md).

## Post-quantum security

The direction is **verifiable trust per connection, per caller and per artifact**. A configured algorithm matters
only if the runtime can support it and the connection actually negotiated it. Sigilrail treats missing evidence as unknown.

| Stage | What is in scope |
|---|---|
| **Testable in 18.0 RC** | Authenticated TLS 1.3 and hybrid key agreement for configured MCP upstreams; strict mode refuses unverified or non-hybrid negotiation. Live evidence expires when the observed socket closes or identity rotates. |
| **Experimental foundations** | Hybrid Ed25519 + ML-DSA signatures; scoped policy resolution; versioned in-memory public pins; offline v2 checkpoint verification with independent pins and optional external anchors. No universal runtime enforcement, distributed key rotation or audit-completeness claim. |
| **Next** | Connect policy snapshots to more runtime decisions, persist trust history, and make rotation and revocation consistent across replicas. Then extend reliable evidence one hop at a time to ingress, Redis, Federation, A2A and external services. |

Hybrid TLS key agreement is not the same as post-quantum certificate authentication. The upstream policy does
not verify client-to-gateway TLS through an external terminator. There has been **no independent third-party audit**;
a dedicated 72-hour soak, fixed-hardware comparison and independent review remain open for stable 18.0.

Development source includes an experimental, independently operated hybrid witness. [Deployment, tests and recovery](docs/v18/security-distributed-trust-phase7.md)

Phase VIII.1 adds opt-in runtime checks for directly authenticated REST and MCP tool calls. [Scope and limitations](docs/v18/security-runtime-enforcement-phase8.md)

R1.1 extracts a shared final dispatch boundary and adds a runnable non-MCP example. [Architecture and limits](docs/architecture/runtime-execution-r1.md)

The experimental loopback workload runtime uses two signatures and live witnessed key status for Connect JSON and selected GraphQL operations. [Scope and provisioning](docs/architecture/unified-runtime-r1-3.md)

[Phase II design and limits](docs/v18/security-trust-phase2.md) · [PQ TLS configuration](docs/guides/pq-tls.md) ·
[PQ identity](docs/guides/pq-identity.md) · [Threat model](docs/security/threat-model.md)

## Documentation

| If you want to… | Start here |
|---|---|
| Configure servers, keys and scopes | [Configuration reference](docs/configuration.md) · [Examples](examples) |
| Connect a client or an application | [API reference](docs/api-reference.md) · [SDKs](clients) · [LLM tools example](examples/llm-tools) |
| Run a deployment | [Docker and Kubernetes](docs/deployment.md) · [Helm chart](deploy/helm/mcp-gateway/README.md) |
| Understand security and report a flaw | [Security policy](SECURITY.md) · [Private reporting](https://github.com/HarrisonCN/sigilrail/security/advisories/new) · [Supply chain](docs/security/supply-chain.md) |
| Find upcoming work or upgrade | [Roadmap](docs/ROADMAP.md) · [Changelog](CHANGELOG.md) · [Supported versions](docs/versions.md) |

## Contributing

Start with the [contribution guide](docs/CONTRIBUTING.md). Use a scoped key for ordinary clients and keep operator
access separate: operators can configure commands for stdio servers. Report vulnerabilities privately, not in public issues.

[MIT license](LICENSE) · HarrisonCN
