# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 17.x (current) | ✅ new features, bug and security fixes — 17.0.0 (npm `latest`, image `:17`) was released by owner decision; external security review and dedicated-hardware soak not yet performed |
| 15.x / 16.x | ⚠️ prerelease lines only (never stable); upgrade to 17.x |
| 14.x (maintained) | ✅ security and critical bug fixes — latest 14.9.2 (npm dist-tag `v14-lts`, image `:14`, branch `maint/14.9.x`); upgrade to 17.x ([migrating to v15](docs/migrating-to-v15.md), [v16](docs/migrating-to-v16.md), [v17](docs/migrating-to-v17.md)) |
| 13.x (maintained) | ✅ security and critical bug fixes, at least until 15.0.0 ships and no earlier than 2027-04-30 — latest 13.9.5 (npm dist-tag `v13-lts`, image `:13`, branch `lts/13.x`); upgrade to 14.x ([Migrating from 13.x to 14.0](docs/migration/v13-to-v14.md)) |
| 12.x | ⚠️ superseded — latest 12.0.15 (npm dist-tag `v12-0`, image `:12`) carries the MGW-2026-001, MGW-2026-005, MGW-2026-007, MGW-2026-008, MGW-2026-009, MGW-2026-010, MGW-2026-011, MGW-2026-012, MGW-2026-013, MGW-2026-014, MGW-2026-015, MGW-2026-016, MGW-2026-017, MGW-2026-018 and MGW-2026-019 fixes; upgrade to 13.x ([Migrating to 13.0](docs/guides/migrating-to-v13.md)) |
| 11.x | ⚠️ superseded — 11.2.0 carries the 11.1 / 11.2 security fixes; upgrade to 12.x ([Migrating to 12.0](docs/guides/migrating-to-v12.md)) |
| 10.x (LTS) | ✅ bug and security fixes until 2027-10-31, then security fixes only until 2028-10-31 — latest 10.9.16 (npm dist-tag `v10-lts`, image `:10`) |
| < 10.0 | ❌ — please upgrade (`mcp-gateway migrate`, see [Migrating to 10.0](docs/guides/migrating-to-v10.md) and [Migrating to 11.0](docs/guides/migrating-to-v11.md)) |

17.x uses Node 24, config schema v13 and the central authorizer. The v18 foundation is a development track.
`ltsStatus()` and `GET /api/v1/admin/kernel` report the running line and the 10.x support window.
[Version policy](docs/versions.md)

## Reporting a vulnerability

Please **do not** put vulnerability details in a public issue, pull request or discussion.

GitHub private vulnerability reporting is enabled on this repository — report privately through
[Report a vulnerability](https://github.com/HarrisonCN/sigilrail/security/advisories/new) (the "Security" tab →
"Report a vulnerability"). Include the affected package (`@winstonsayno/mcp-gateway` or a client), versions, steps
to reproduce and the impact you see. Only the maintainer ([@HarrisonCN](https://github.com/HarrisonCN)) and you can
see the report; fixes are coordinated there and published as a GitHub security advisory.

If you cannot use GitHub's form, open a public issue titled **"Security contact request"** with **no technical
details** (only the package and major version) and the maintainer will reply with a private channel.

You will get an answer within a few days; fixes are released as patch versions and credited in the CHANGELOG unless
you prefer otherwise.

## Audits

There has been **no independent third-party security audit** of mcp-gateway. Security work so far is the
maintainer's own: the [threat model](docs/security/threat-model.md) and its internal reviews, the fixes listed below,
and automated checks in CI (CodeQL, OpenSSF Scorecard, Trivy, `npm audit`, property and contract tests). Treat the
project accordingly when you assess it for production use.

## Security advisories

| ID | Severity | Fixed in | Summary |
|---|---|---|---|
| MGW-2026-001 | High | 13.1.0, 12.0.1, 10.9.2 | Re-authorization after reroute: call hooks (`rollouts`, `blue-green`, `self-healing`, `realtime-budgets` downgrade) and `routing` splits could move a call to another server after the central authorizer ran, so a client allowed only on the stable server could reach a canary / fallback it was not allowed on (scope, tool exposure, policy rules, data residency and guard modules were not re-checked). Fixed by a mandatory final authorization against the final target immediately before the upstream send, and a frozen authorized target. Affected: 7.5.0 – 13.0.0, only deployments that use rollouts, blue/green, self-healing fallbacks / rollbacks, budget downgrades or routing splits (for unrestricted keys only where policy rules, residency or guard modules differ between the two targets). |
| MGW-2026-002 | High | 13.1.0 | Fail-open of failed security modules: in 13.0.0 the call hooks of a feature module that failed to load / initialise / reconfigure were skipped, so a failed DLP, policy-engine, agent-identity, confidential, privacy, sanitize or approval-flows module stopped protecting calls. Fixed by per-module failure policies (`closed` for security modules: calls refused with -32026; since 13.1.1 only the calls in the failed module's configured scope, or every call when that scope cannot be determined). Affected: 13.0.0 only (12.x and earlier import every module statically, so a module that cannot load stops the gateway). |
| MGW-2026-003 | Medium | 13.1.0 | Module runtime failures were tracked per process, not per gateway: a failure in one `Gateway` instance changed the call hooks of every gateway in the same process. Affected: 13.0.0 (embedders running several gateways in one process). |
| MGW-2026-004 | Medium | 13.1.0 | Hot reload disconnected removed servers before the steps that can fail (module load, catalog refresh); a rollback restored config, auth and routing but not those connections. Fixed by Prepare → Validate → Commit. Affected: 12.0.0 – 13.0.0 (availability only; earlier versions applied reloads without rollback). |
| MGW-2026-005 | Medium | 13.1.1, 12.0.2, 10.9.3 | Caches shared entries across routing-split targets: the tool cache and the semantic cache keyed entries on the requested server, but a `routing` split picks the real upstream after the lookup, so a cached answer from one split target could be served to a caller routed to another — with `cache` `scope: shared` or a semantic cache scoped `tenant` / `global`, also to a caller not authorized on the target that produced it (bypassing the MGW-2026-001 check of split targets). Fixed by deciding and authorizing the split before any cache lookup and keying both caches on the routed target. Affected: deployments that combine `routing` splits with `cache` rules or `semanticCache`; verified in 10.9.2, 12.0.1 and 13.1.0 (earlier versions with both features likely affected too). |
| MGW-2026-006 | Low | 13.1.1 | Servers prepared by a hot reload were listed and routable before the commit: 13.1.0 connected new servers in the Prepare phase directly into the registry, so during the reload (and until a failed reload disposed them) their tools / resources / prompts were visible and callable under the previous auth and routing config. Fixed by staging prepared servers (connected, hidden from listings, routing and the authorizer) until the commit. Affected: 13.1.0 only. |
| MGW-2026-007 | High | 13.1.2, 12.0.3, 10.9.4 | Delegated agent calls were evaluated as the agent instead of the delegator: calls made with an agent delegation token were authorized correctly (delegator scope ∩ token grant), but client policy rules, tenant membership, quotas, budgets, data residency, per-tenant credential injection, the tool cache (`scope: client`), the semantic cache (`scope: tenant`) and the audit record saw `agent:<id>` — so an agent could bypass its delegator's client-specific deny rules (or lend every delegator an `allow` rule written for the agent under `policy.default: deny`), escape tenant quotas / budgets / residency, and two tenants sharing one agent shared cache entries. The same applied to calls feature modules make for a request under their own label (replays, debug sessions, adaptive retries, task graphs). Fixed by one identity context per call: the original caller is the subject every module keys on, agents are recorded as actors (`actor` / `chain` in audit records), rules naming an agent can only restrict. Affected: deployments using `agentIdentity` (since 8.1.0) or those feature modules together with client policy rules, tenants, quotas, budgets, residency or caches; verified in 13.1.1, 12.0.2 and 10.9.3. |
| MGW-2026-008 | Medium | 13.1.2, 12.0.3, 10.9.4 | OAuth / JWT client ids ignored the token issuer: with several trusted issuers (`auth.oauth.issuer` list / several `authorizationServers`, `auth.jwt.issuer` list) a user of one issuer whose `sub` equals a user of another issuer became the same client (tenant membership and role, policy rules, quotas, budgets, agent delegation rights, client-scoped cache, request history). Fixed by issuer-qualified ids `oauth:<issuer>#<sub>` / `jwt:<issuer>#<sub>` when more than one issuer is trusted (single issuer unchanged); unqualified `oauth:` / `jwt:` client patterns are then a configuration error. Affected: only multi-issuer deployments; verified in 13.1.1, 12.0.2 and 10.9.3. |
| MGW-2026-009 | High | 13.1.3, 12.0.4, 10.9.5 | Routing-split targets received the requested server's credentials: per-call credentials (`inject:` tool arguments or `_meta` fields) were resolved for the server the caller asked for, so a call that a `routing` split moved from server A to server B sent A's credential (API key, bearer token, per-tenant secret) to B — an upstream that may belong to another party or trust boundary (a canary, a vendor A/B test). Hook reroutes (rollouts, blue/green, self-healing, budget downgrades) were not affected. Fixed by always injecting the credentials of the server the call is sent to (recorded as the credential target of the final call snapshot); split targets need their own `inject:`. Affected: deployments that combine `routing` splits with `inject:` on a split source server; verified in 13.1.2, 12.0.3 and 10.9.4 (earlier versions with both features likely affected too). |
| MGW-2026-010 | Medium | 13.1.3, 12.0.4, 10.9.5 | Argument rewrites by call hooks bypassed argument-dependent checks: tool policy rules with `args` conditions, approval holds and the security guard modules that ran before a rewriting hook (DLP, sanitize, approval flows, policy engine, …) were re-checked only when a hook also changed the target server, so arguments rewritten on the same server (by a budget downgrade, DLP redaction followed by another hook, or a plugin call hook) were sent unchecked, and an operator could approve arguments other than the ones sent. Fixed by re-running the policy and every guard whose verdict was given on other arguments until the arguments are stable, placing approval holds on the final arguments, and refusing at the send any call that differs from the final security snapshot. Affected: deployments with argument rules / approvals / argument guards together with a call hook that rewrites arguments; verified in 13.1.2, 12.0.3 and 10.9.4. |
| MGW-2026-011 | Medium | 13.2.0, 12.0.5, 10.9.6 | Calls in flight across a hot reload ran with the new configuration: a call authorized under one configuration that was still waiting when a reload committed — held for an operator approval (`approve` rule) or in a slow plugin / call hook — was sent with the configuration committed meanwhile: to the new upstream session of a server whose settings changed, with that server's new `inject:` credentials, and without the new policy or tenant mapping being applied (a call approved under a policy that the reload replaced with `deny` still ran, with the new credentials). Fixed in 13.2.0 by pinning every call to the config generation it started in (server config, credentials, session, policy, plugins); 12.0.5 and 10.9.6 refuse to send a call whose target server config, policy or tenants changed since it started (`config-changed`, retryable). Affected: deployments that hot reload server settings / credentials or policy while calls are held or in flight; verified in 13.1.3, 12.0.4 and 10.9.5 (earlier versions with hot reload and approvals likely affected too). |
| MGW-2026-012 | Medium | 13.3.0, 12.0.6, 10.9.7 | Redis replies could be delivered to the wrong command after a timeout or reconnect: the built-in Redis client kept one reply queue for all connections, so when a command ran into `commandTimeoutMs` (or the connection reset) while other commands were in flight, the old socket's close failed commands already written to the new connection and their replies were then handed to later commands. An agent-token revocation check (`agent-identity:revoked:<jti>`) could read `nil` and accept a revoked token (or read another value and treat a valid token as revoked), and rate-limit / lockout counters could read other counters. Fixed by a reply queue and parser per connection; a connection that timed out or received an unexpected reply is discarded with the commands it carried. Affected: deployments with `store.backend: redis` (since 1.4.0); verified in 13.2.0, 12.0.5 and 10.9.6. |
| MGW-2026-013 | High | 13.5.0, 12.0.8, 10.9.9 | Regular-expression denial of service in glob matching: globs (`*`, `?`) were compiled to backtracking regular expressions, so a pattern such as `*a*a*a*a*a*a*a*a*a*zz` took seconds to minutes to test against an ordinary tool name and blocked the event loop. An authenticated client allowed to delegate could put such a pattern in the `tools` of an agent-identity token request and stall the gateway for all tenants. Fixed by a linear glob matcher with unchanged semantics and a bounded pattern cache. Affected: 8.1.0 (agent identity) through 13.4.0, 12.0.7 and 10.9.8 (reproduced on 8.1.0, 10.9.8, 12.0.7, 13.4.0); operator-written globs were affected too but are trusted input. |
| MGW-2026-014 | Low | 13.7.0, 12.0.10, 10.9.11 | Redis commands could run on the wrong database (or before authentication finished) right after a (re)connect: the built-in Redis client handed a new connection to callers as soon as the TCP / TLS handshake finished, before `AUTH` and `SELECT <db>` from `store.redis.url` had completed, so commands issued in that window ran against database 0. With a non-zero database in the URL, an agent-token revocation written or checked in that window went to the wrong database (a revoked token could be accepted by other instances), and rate-limit / lockout counters and MCP session records could be read from or written to another database. Fixed: the connection is only used once `AUTH` / `SELECT` have succeeded. Affected: `store.backend: redis` with a `/db` in the URL since 1.4.0, through 13.6.0, 12.0.9 and 10.9.10 (reproduced on 13.6.0, 12.0.9, 10.9.10 against a real Redis). |
| MGW-2026-015 | Medium | 14.2.0, 13.9.1, 12.0.11, 10.9.12 | Cross-tenant credential use and spend: for a client that is a member of several tenants, every per-call tenant decision used the caller's *first* membership instead of the tenant owning the called server. A `servers[].inject` reference with `{tenant}` therefore resolved the first tenant's secret and sent it to another tenant's upstream server; cost budgets and quotas charged (and blocked) every tenant of the caller; cache partitions, policy-engine / Cedar `tenant`, residency and plugin contexts saw the wrong tenant. Fixed: the acting tenant is the caller's tenant entitled to the server (see docs/guides/tenant-isolation.md); spend and quotas count against it only. Affected: multi-tenant members since 3.5.0 (credential injection) through 14.1.0, 13.9.0, 12.0.10 and 10.9.11 (reproduced on 14.1.0, 13.9.0, 12.0.10 and 10.9.11). The LTS backports (13.9.1, 12.0.11, 10.9.12) carry the acting-tenant fix only; the optional `tenancy.isolation` block is 14.2+. Workaround: do not enrol one client in several tenants whose servers use `{tenant}` injection or tenant budgets. |
| MGW-2026-016 | Medium | 14.3.0, 13.9.2, 12.0.12, 10.9.13 | Plugin signature verification checked different bytes than the gateway loaded: with `pluginTrust` the gateway read and verified a plugin file, then imported it again from disk (and followed its relative imports, which no signature covered; WASM components were also read a second time). Someone able to write to the plugin directory could swap the file between verification and load, or change an imported helper file at any time, and run unsigned code despite `requireSigned`. Fixed: the gateway loads exactly the verified bytes (module plugins as a `data:` module, components from the verified buffer), refuses a plugin whose file changed after verification, and signed module plugins must be self-contained bundles. Affected: signed plugins since 5.4.0 through 14.2.0, 13.9.1, 12.0.11 and 10.9.12 (reproduced on each line); the LTS backports carry the verify-then-load fix only (the plugin security runtime is 14.3+). Workaround: make the plugin directory writable only by the gateway's deployer (read-only mount / image layer). |
| MGW-2026-017 | Low | 14.4.0, 13.9.3, 12.0.13, 10.9.14 | Task-graph runs kept acting with a removed or re-scoped key, and their checkpoints were world-readable: every node call of a run was authorized with the principal (and scope) captured when the run started, so a key removed or narrowed while its run was in flight, or before an operator resumed it, still had the run's remaining calls executed with its old rights; checkpoints in `taskGraphs.dir` (run inputs, node outputs, the caller's principal) were written with the process umask (typically `0644`). Fixed: each call re-resolves the submitting client's current scope (a removed key is denied; a stored delegation chain still narrows) and checkpoints are written `0600` in a `0700` directory. Affected: task graphs since 10.7.0 (stored principal since 11.1.0) through 14.3.0, 13.9.2, 12.0.12 and 10.9.13 (reproduced on 13.9.2, 12.0.12 and 10.9.13); the LTS backports carry the fix only (durable task execution is 14.4+). Workaround: cancel a revoked key's runs and restrict the checkpoint directory to the gateway user. |
| MGW-2026-018 | Low | 14.6.0, 13.9.4, 12.0.14, 10.9.15 | Edge-autonomy queued calls were replayed with a removed or revoked key, and the edge state files were world-readable: on reconnect, `features.edgeAutonomy` replayed each queued call with the principal (and scope) captured when it was queued, so a key removed or narrowed while the edge was offline still had its queued calls executed upstream with its old rights (and a developer-portal / operator revocation announced meanwhile was not consulted); `outbox.json` / `cache.json` in `edgeAutonomy.dir` (queued arguments, cached results, the caller's principal) were written with the process umask (typically `0644`). Fixed: each replay re-resolves the caller's current scope (a removed key is rejected, never executed; a stored delegation chain still narrows) and is refused for client ids revoked locally or by a revocation authority; the state files are written `0600` in a `0700` directory (14.6.0 also seals them). Affected: edge autonomy since 10.7.0 (stored principal since 11.1.0) through 14.5.0, 13.9.3, 12.0.13 and 10.9.14 (reproduced on all four); the LTS backports carry the scope re-resolution and file permissions only (revocation authorities and sealing are 14.6+). Workaround: drop a revoked key's queued entries (`DELETE /api/v1/admin/edge-autonomy/outbox/:id`) before reconnecting and restrict the edge directory to the gateway user. |
| MGW-2026-019 | High | 14.7.0, 13.9.5, 12.0.15, 10.9.16 | `${VAR}` references in string-form API keys and in `controlPlane.token` were not expanded, so the literal text was the key: `auth.apiKeys: ["${OPERATOR_KEY}"]` — the form the control-plane and cluster-rollout guides showed since 7.0 — made the string `${OPERATOR_KEY}` a valid operator key, and a data plane configured with `token: ${OPERATOR_KEY}` sent that same literal, so a cluster set up from the docs worked while anyone who could reach it could call the admin API (read the config, apply configs, pull the distributed config with upstream secrets) with `Authorization: Bearer ${OPERATOR_KEY}`. Only the object form `{ key: "${VAR}" }` was expanded (an unset variable there became an empty key). Fixed: references are expanded in every API key form and in `controlPlane.token`, and a reference to an unset or empty variable is a config error. Affected: every version that accepts `auth.apiKeys` strings with a `${…}` reference (documented for the control plane since 7.0.0) through 14.6.0, 13.9.4, 12.0.14 and 10.9.15 (reproduced on 14.6.0, 13.9.4, 12.0.14 and 10.9.15); the LTS backports carry the same expansion fix (the GitOps release flow is 14.7+). Workaround: use the object form `apiKeys: [{ key: "${OPERATOR_KEY}" }]` (and set the variable), or put the key value / its `sha256:` digest in the file; check the running config (`GET /api/v1/admin/config` shows `<redacted>`, so check the file) and **rotate** any key that was written as a string reference. |

Earlier security fixes are listed in the [CHANGELOG](CHANGELOG.md) (search for “Security”): 10.1.0 and 10.2.0
(baseline audit), 11.1.0 / 11.2.0 / 12.0.0 (central authorizer, delegation bounds, blob ownership, fail-closed
revocation, stdio isolation) and **10.9.1** (2026-10-09, LTS backport of the 11.1 – 12.0 fixes to 10.x: central
authorizer, delegation bounded by the caller, strict `narrowScope`, blob ownership and byte budgets, shared fail-closed
revocation, stdio environment allowlist).

## Incident response and supply chain

- [docs/security/incident-response.md](docs/security/incident-response.md) — triage targets by severity, fix and
  disclosure process, and what happens when a release artifact is compromised.
- [docs/security/supply-chain.md](docs/security/supply-chain.md) — cosign keyless signatures, SLSA provenance and
  SBOM attestations on the container image, CycloneDX / SPDX SBOMs and checksums on each GitHub Release, Trivy
  scanning and Dependabot. Verify an image with:

  ```bash
  cosign verify ghcr.io/harrisoncn/mcp-gateway:17 \
    --certificate-identity-regexp '^https://github.com/HarrisonCN/(mcp-gateway|sigilrail)/.github/workflows/docker.yml@' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  ```

## Threat model

[docs/security/threat-model.md](docs/security/threat-model.md) describes the data flow (client → auth → policy →
upstream MCP servers / child processes), the trust boundaries, known limitations and the findings of each audit.
For algorithm migration, review the [cryptographic inventory](docs/security/cryptographic-inventory.md) and the
[post-quantum security foundation](docs/v18/security-foundation.md).

## Hardening a deployment

mcp-gateway forwards tool calls to processes and services that can read files, call APIs and spend money, so treat
it like any other privileged service. The full checklist is in
[docs/deployment.md](docs/deployment.md#security-checklist); the essentials:

| Risk | Setting |
|---|---|
| Unauthenticated access | `auth.strategy: api-key` or `jwt`; since 10.3 the gateway refuses to start without auth on a non-loopback address (`--insecure` opts out) and the Helm chart requires an API key |
| Leaked config file | store keys as `sha256:` digests (`mcp-gateway gen-key`, `hash-key`); `expiresAt` / `disabled` per key |
| Key guessing | `security.authLockout: true` (429 after repeated failures per IP) plus `rateLimit` |
| Forged / confused JWTs | `auth.jwt.issuer`, `audience`, `requireExp`, `algorithms`; HMAC and asymmetric algorithms are never mixed |
| DNS rebinding / drive-by requests against a local gateway | on by default for a loopback gateway without auth (10.2); otherwise `security.dnsRebindingProtection: true` (Host + Origin checks), `mcp.allowedOrigins` |
| Exposure beyond your network | `security.ipAllowlist`, `security.allowedHosts`, `security.trustProxy` behind a proxy |
| Oversized payloads | `security.maxBodyBytes`, `security.maxToolArgumentsBytes` |
| Secrets in logs / history | built-in redaction of token-shaped strings and secret keys; `security.redactPatterns` for your own formats |
| Clickjacking / MIME sniffing | security headers and a hash-based CSP for the dashboard (on by default) |
| Information leaks in errors | internal error messages and stacks are hidden unless `security.exposeErrorDetails` or `NODE_ENV=development` |

`mcp-gateway validate --strict` exits non-zero on security warnings, and `GET /api/v1/security` reports the current
posture (never key material).

## Scope

In scope: the gateway (`src/`), the dashboard, the published npm package and container image. Vulnerabilities in
upstream MCP servers you connect are out of scope, but reports about the gateway failing to contain them (scope
bypasses, cross-session data leaks, request smuggling between sessions) are very welcome.

The development branch contains an experimental independent hybrid witness with a separate recovery boundary. [Phase VII security boundaries](docs/v18/security-distributed-trust-phase7.md)

An opt-in experimental Gateway freshness gate covers direct REST/MCP tool calls; it does not prove private key possession or revoke previously dispatched side effects. [Phase VIII.1 security boundaries](docs/v18/security-runtime-enforcement-phase8.md)

Non-MCP API upstream dispatch is refused in witnessed mode. The controlled adapter accepts only configured operations on literal IPv4 loopback; it is not an egress proxy for arbitrary hostnames. [R1 dispatch boundaries](docs/architecture/runtime-execution-r1.md)

The experimental workload route is separate from the admin API. Connect and GraphQL share local proof, bounded admission and live reauthorization before the network call. [Workload security boundary](docs/architecture/unified-runtime-r1-3.md)
