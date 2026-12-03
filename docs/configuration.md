# Configuration reference

mcp-gateway reads the first file found of `mcp-gateway.yml`, `mcp-gateway.yaml`, `mcp-gateway.json`,
`.mcp-gateway.yml`, `.mcp-gateway.yaml` in the working directory, or the path given with `-c`.
Generate a commented starter file with `mcp-gateway init`; check a file with `mcp-gateway validate -c <file>`
(it also prints [security warnings](#security-warnings); `--strict` exits with code 2 when there are any).

Invalid configuration is rejected with every problem listed (`- path.to.key: message`); an invalid file during
hot reload is rejected and the running configuration kept.

## Environment overrides

| Variable | Overrides |
|---|---|
| `MCP_GATEWAY_PORT` | `port` (must be numeric; a Kubernetes service-link value such as `tcp://10.96.0.10:80` is ignored with a warning) |
| `MCP_GATEWAY_HOST` | `host` |
| `MCP_GATEWAY_LOG_LEVEL` | `logLevel` |
| `MCP_GATEWAY_API_KEYS` | comma-separated keys (plain or `sha256:<hex>`) → `auth.strategy: api-key`, `auth.apiKeys` (other `auth` settings from the file are kept) |

`${VAR}` references are expanded from the gateway's environment in `servers[].env`, `servers[].args`,
`servers[].headers`, `auth.apiKeys` (string and object form, 14.7) and `controlPlane.token` (14.7). In API keys and
`controlPlane.token` a reference to an unset or empty variable is a config error — before 14.7 the string form was used
literally ([MGW-2026-019](../SECURITY.md#security-advisories)). A `.env` file in the working directory is loaded.

## Top level

| Key | Default | Hot reload | |
|---|---|---|---|
| `port` | `4000` | restart | HTTP port |
| `host` | `0.0.0.0` | restart | bind address |
| `logLevel` | `info` | ✓ | `debug` \| `info` \| `warn` \| `error` |
| `version` | — | | config schema version: `12` (14.0). `11` is still read — migrated in memory with deprecation warnings — until 15.0.0 ([upgrade guide](migration/v13-to-v14.md)); an unversioned file is v12 unless it uses a v11-only field |
| `modules.lifecycle` | — | ✓ | 14.0: `initTimeoutMs` / `unloadTimeoutMs` bound a module's `init` and `disable` / `dispose` (the module is marked failed when it takes longer); `drainMs` reserved |
| `modules.capabilities.<module>.deny` | — | ✓ | 14.0: capabilities denied to a module (`background-timers`, `outbound-network`, `filesystem`, `state-store`, `signing-keys`, `invoke-tools`, `call-hook`, `security-guard`, `admin-routes`, `client-routes`); a module declaring a denied capability is not activated (its failure policy applies) |
| `modules.activation` | `lazy` | ✓ | `lazy`: only feature modules whose `features.*` section is configured are mounted (others answer 404); `eager`: every module mounted, as in 10.x — see [Migrating to 11.0](guides/migrating-to-v11.md) |
| `modules.failurePolicy` | — | ✓ | 13.1: override the failure policy (`open` / `closed` / `degrade`) of `console`, `realtime-budgets` (default `closed`) or `billing` (default `open`). Security modules are always `closed`: while one is configured but failed, tool calls are refused with -32026 — since 13.1.1 only the calls in the module's own scope (e.g. `dlp.servers`, `sanitize.servers`/`exempt`, `multimodal.servers`, `confidential.servers[].match`, `approvalFlows.flows[].tools`/`clients`, `privacy.protect`, `realtimeBudgets.budgets[].clients`/`tenants`/`tools`, `console.orgs`, `anomaly.exempt`, agent-token calls + `agentIdentity.requireAgentFor`); a module without such a restriction (or whose config cannot be read, or `policyEngine`, plugins) refuses every tool call |
| `features` | — | ✓ | every feature-module section (`chaos`, `sla`, `dlp`, …) nested here — see [Migrating to 10.0](guides/migrating-to-v10.md) |
| `cors.origins` | `["*"]` | ✓ | allowed browser origins: exact values, `*`, or `/regex/` |
| `health.intervalMs` | `30000` | restart | MCP `ping` interval (min 1000) |
| `health.restartAfter` | `3` | restart | 13.3: recycle a server's session (stdio: restart the process) after this many consecutive failed pings while it still counts as connected — a hung upstream; `0` = never (max 100) |
| `controlPlane` | role `all` | restart | role (`all` / `control` / `data`), config API, dashboard, data-plane sync — see [Admin API](#admin-api) |
| `servers` | `[]` | ✓ | see [Servers](#servers) |
| `auth` | none | ✓ | see [Authentication](#authentication) |
| `rateLimit` | none | ✓ | see [Rate limiting](#rate-limiting) |
| `reconnect` | see below | ✓ | see [Reconnect](#reconnect) |
| `monitor` | see below | partly | see [Monitoring](#monitoring) |
| `mcp` | see below | partly | see [MCP endpoint](#mcp-endpoint) |
| `audit` | off | restart | see [Audit log](#audit-log) |
| `security` | see below | ✓ | see [Security](#security) |

## Servers

```yaml
servers:
  - id: github                 # required, unique
    name: GitHub               # required
    description: GitHub tools
    transport: stdio           # stdio | streamable-http | sse | websocket
    command: npx               # stdio: required
    args: ["-y", "@modelcontextprotocol/server-github"]
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}" }
    tags: [vcs]
    enabled: true              # default true
    timeoutMs: 30000           # ms per request, incl. time queued for maxConcurrency (default 30000; `timeout` before 5.0)
    maxConcurrency: 10         # in-flight requests to this server (default 10)
    maxQueue: 50               # 4.4: calls allowed to wait for a slot; more fail fast with 503 / -32014 (default unbounded)
    tools:                     # optional tool filter (globs * and ?; deny wins)
      allow: ["read_*", "list_*"]
      deny: ["*_secret"]
    reconnect: { maxAttempts: 5 }   # per-server override of the reconnect block

  - id: remote
    name: Remote
    transport: streamable-http # also: sse (http/https URL), websocket (ws/wss URL)
    url: https://mcp.example.com/mcp
    headers: { Authorization: "Bearer ${REMOTE_TOKEN}" }
    subprotocol: mcp           # websocket only; "" requests none
```

Changing a server (any field) reconnects it on hot reload; removing or disabling disconnects it.

**Upstream SSE limits.** The `sse` and `streamable-http` readers reject a line longer than 16,777,216 UTF-16 code
units, including a line whose terminator arrives in the same chunk. The joined `data:` payload of a single event
(including separators between data lines) has the same limit. These are character limits, not byte or total-memory
limits. Independent events reset the event budget; comments do not reset it. A parser or event-consumer error cancels
the response body and releases its reader lock. These internal safeguards do not add a YAML configuration field.

**Transactional reload (13.2).** A reload prepares everything aside first — new servers (connected, not yet listed or
routable), a second session for each changed server (the current one keeps serving), plugin instances and feature
module code — then commits, and only then publishes the next numbered **config generation**. If any step fails the
reload is rolled back and the running generation keeps serving unchanged: a changed server whose new settings cannot
connect, a plugin that cannot be loaded, or a feature module whose `init` / `reconfigure` / `disable` throws all fail
the reload (the error is logged; `POST /api/v1/admin/reload` answers with an error status). Calls already running finish with the generation
they started in — its servers, credentials, policy and plugins — and the sessions and plugins of a previous generation
are closed once its last call is done. `GET /api/v1/admin/kernel` shows the current generation, generations still
pinned by calls and the rollback count.

## Authentication

```yaml
auth:
  strategy: api-key            # none | api-key | jwt | oauth2
  apiKeys:
    - "admin-key"              # plain string: full access
    - "sha256:2c26b46b…"       # the SHA-256 digest of a key (mcp-gateway hash-key) — recommended
    - key: "${AURA_KEY}"       # object: optionally restricted
      name: aura               # client id "key:aura" (unique; [A-Za-z0-9._-]{1,64})
      expiresAt: "2027-01-01"  # rejected (401) from this moment on (ISO 8601 date / date-time)
      disabled: false          # true: rejected without removing the entry
      scope:
        servers: ["github", "fs-*"]
        tools: ["read_*", "github/create_issue"]
        rateLimit: { limit: 30, windowSeconds: 60 }
  # jwtSecret: "…"             # strategy jwt: HS256/384/512, ≥ 32 characters recommended
  # jwt: { … }                 # see "JWT" below
  protect:
    health: false              # true → /api/v1/health requires auth
    metrics: false             # true → /api/v1/metrics requires auth
```

Misconfiguration fails closed: `api-key` without keys, `jwt` without a key source or an unknown strategy refuse to
start (and are rejected on hot reload, keeping the current auth).

### OAuth 2.1 (MCP authorization spec)

`strategy: oauth2` makes the gateway an OAuth 2.1 *protected resource* as required by the MCP authorization
specification. MCP clients discover the authorization server from the gateway itself.

```yaml
auth:
  strategy: oauth2
  oauth:
    authorizationServers: ["https://auth.example.com"]   # issuers advertised in the metadata
    resource: "https://gw.example.com/mcp"               # canonical resource URI (RFC 8707); default: derived from Host
    # issuer / audience default to authorizationServers / resource
    # jwksUrl: https://auth.example.com/jwks             # default: jwks_uri from the issuer's RFC 8414 / OIDC metadata
    introspection:                                       # optional, for opaque tokens (RFC 7662)
      url: https://auth.example.com/oauth/introspect
      clientId: mcp-gateway
      clientSecret: "${INTROSPECTION_SECRET}"
      cacheSeconds: 60
    scopesSupported: ["mcp:tools", "mcp:resources"]
    requiredScopes: ["mcp:tools"]
    algorithms: ["RS256", "ES256"]                       # asymmetric only
```

- `GET /.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` serve RFC 9728 metadata.
- Missing / invalid tokens → `401` with `WWW-Authenticate: Bearer resource_metadata="…", error="invalid_token"`;
  missing `requiredScopes` → `403` with `error="insufficient_scope", scope="…"`.
- JWTs must carry `exp`, an accepted `iss` and an `aud` matching the resource; introspected tokens must be `active`.
- The `mcp_servers` / `mcp_tools` claims restrict a token like a scoped key (see *Per-key scopes*).
- Client ids are `oauth:<sub>` (or `oauth:<client_id>`). `sub` is only unique per issuer: when **more than one issuer**
  is accepted (`issuer` list, or several `authorizationServers`), client ids are `oauth:<issuer>#<sub>` (13.1.2), and
  an unqualified client pattern such as `oauth:alice` in `tenants`, `policy.rules[].clients`, `quotas`,
  `costs.budgets` or `agentIdentity.agents[].delegators` is a configuration error (use `oauth:<issuer>#alice` or
  `oauth:*`).

### Hashed keys

`key` (or a plain string entry) may be `sha256:<64 hex chars>`: the gateway compares the SHA-256 digest of the
presented key in constant time, so the config file never contains a usable credential. Create one with:

```sh
mcp-gateway gen-key                     # random key (mgw_…) + its digest; give the key out, store the digest
echo -n "$EXISTING_KEY" | mcp-gateway hash-key
```

A digest entry and the plain form of the same key produce the same client id (`key:<fingerprint>` or `key:<name>`),
so switching to digests keeps metrics, history and rate-limit buckets. Expired / disabled keys get `401`; open
`/mcp` sessions opened with them end on the next reload.

### JWT

```yaml
auth:
  strategy: jwt
  # exactly one key source:
  jwtSecret: "${JWT_SECRET}"                    # HMAC (HS256/384/512)
  jwt:
    # publicKey: |                              # PEM SPKI public key or certificate (RS/PS/ES/EdDSA)
    #   -----BEGIN PUBLIC KEY-----
    # jwksUrl: https://idp.example.com/.well-known/jwks.json   # https (http only for localhost)
    jwksCacheSeconds: 600                       # JWKS cache; unknown "kid" triggers a refetch (30 s cooldown)
    issuer: https://idp.example.com/            # required "iss" (string or list)
    audience: mcp-gateway                       # required "aud" (string or list)
    algorithms: [HS256]                         # default: every algorithm of the key type (RS256 / ES256 / … with publicKey / jwksUrl)
    clockToleranceSeconds: 30                   # skew allowed on exp / nbf / iat (default 0)
    requireExp: true                            # reject tokens without "exp" (default false)
    maxTokenAgeSeconds: 3600                    # reject tokens whose "iat" is older
```

With several accepted issuers (`issuer` as a list) client ids are `jwt:<issuer>#<sub>` (13.1.2; one issuer or none:
`jwt:<sub>`), and unqualified `jwt:` client patterns are refused as for OAuth.

HMAC and asymmetric algorithms are never mixed (an `algorithms` entry that does not fit the key source is a
configuration error), which rules out algorithm-confusion attacks. With `jwksUrl` the gateway acts as an OAuth 2.0
resource server for any provider that issues JWT access tokens.

### Per-key scopes

| Field | Meaning |
|---|---|
| `servers` | server-id globs the key may use. Absent = all, `[]` = none |
| `tools` | tool globs. A pattern containing `/` matches `<serverId>/<tool>`, otherwise the tool name. Absent = all, `[]` = none |
| `rateLimit` | `{ limit, windowSeconds }` — own bucket instead of the global `rateLimit` |
| `name` | label used as client id in logs, metrics, history and MCP sessions |

JWT: claims `mcp_servers` / `mcp_tools` (array, or a space/comma-separated string). A malformed claim allows nothing.

Scopes stack with each server's `tools` filter. Resources and prompts are scoped by `servers` only.

## Quotas and metering

```yaml
quotas:
  meteringRetentionDays: 35        # hourly usage buckets kept for the export
  rules:                            # every matching rule must have room
    - name: per-key-daily
      limit: 10000
      period: day                   # hour | day | month (UTC calendar periods)
    - name: free-tier
      clients: ['key:free-*']
      servers: [search]
      tools: ['search_*']
      limit: 100
      period: month
    - name: team-pool
      per: tenant                   # one counter per tenant (shared by its members)
      tenants: [acme]
      limit: 50000
      period: month
```

- Over quota → JSON-RPC `-32007`; REST `429` with `Retry-After` (seconds to the period reset) and `quota` details.
  Quotas are checked after the policy, before the cache and the upstream server.
- **Metering export**: `GET /api/v1/usage?group=client,tenant,server,tool,hour,day&since=&until=&client=&tenant=&server=`
  as JSON, or `&format=csv` (RFC 4180, formula-injection safe). `GET /api/v1/quotas` — current counters per rule and
  subject with `resetsAt`. Operators see everything; tenant admins / owners see their tenant (`?tenant=`).
- Counters and buckets are in memory per instance (reset on restart).

## Upstream catalog

```yaml
catalog:
  builtins: true                 # reference servers: filesystem, memory, everything, sequential-thinking, fetch, git, time, github
  sources:                       # extra catalogs: JSON files (relative to this file) or http(s) URLs
    - ./catalog.json
    - https://example.com/mcp-catalog.json
  install: true                  # allow one-click install via API / dashboard (default false — it spawns processes)
  serversFile: installed-servers.json   # keep installed servers across restarts (default: runtime only)
```

A catalog source is `[...]` or `{ "entries": [...] }` of:

```json
{ "id": "my-db", "name": "My DB", "description": "…", "homepage": "https://…", "tags": ["db"],
  "template": { "transport": "stdio", "command": "npx", "args": ["-y", "my-db-mcp"] },
  "env": [{ "name": "DB_URL", "required": true, "secret": true }],
  "args": [{ "name": "schema", "default": "public" }] }
```

- `GET /api/v1/catalog` — entries plus where each is installed; `POST /api/v1/catalog/:id/install`
  `{ serverId?, name?, env?, args?, tags? }` → `201 { server, connected, persisted }`; `DELETE /api/v1/catalog/servers/:id`.
  Operator keys only (scoped / tenant-confined keys get `403`).
- `env` values go to the process environment (stdio) or replace `${VAR}` in the template's `url` / `headers` (remote).
- Installed servers are tagged `catalog` and `catalog:<entry id>`; ids from the config file win on clashes; they survive
  hot reloads. The dashboard's *Servers* tab has an *Add a server* card.

## Tenants and roles (RBAC)

```yaml
tenants:
  - id: platform
    name: Platform team
    servers: ['github', 'fs-*']        # server id globs that belong to the workspace
    members:                           # client id globs: key:<api key name>, jwt:<sub>, oauth:<sub> (<issuer>#<sub> with several issuers)
      - { client: 'key:alice', role: owner }
      - { client: 'key:ci-*',  role: admin }
      - { client: 'jwt:*',     role: viewer }
```

| Role | Sees the tenant's servers, tools, resources | Calls tools, decides approvals | Manages members |
|---|:-:|:-:|:-:|
| `viewer` | ✓ | | |
| `admin` | ✓ | ✓ | |
| `owner` | ✓ | ✓ | ✓ |

- A client that is a member of at least one tenant is confined to the union of its tenants' servers, on top of its own
  key / token scope; tool calls (REST and `/mcp`) need `admin` or `owner` on the target server's tenant.
- Clients that belong to no tenant keep full (operator) access, so adding tenants never locks operators out.
- Approvals: tenant admins / owners see and decide held calls for their tenants' servers only.
- API: `GET /api/v1/tenants`, `GET /api/v1/tenants/:id`, `PUT /api/v1/tenants/:id/members` `{client, role}`,
  `DELETE /api/v1/tenants/:id/members/:client` (owners and operators; a tenant keeps at least one owner). Runtime
  member changes are **not written back** to the config file. The dashboard shows a *Workspaces* card with role
  selectors for owners. Hot reloadable.
- 14.2: per-call tenant decisions (credential `{tenant}`, budgets, quotas, caches, policy, audit) use the **acting
  tenant** — the caller's tenant entitled to the called server.

### Tenant isolation (14.2)

```yaml
tenants:
  - { id: acme, servers: ['acme-*', 'shared-*'] }
  - { id: labs, servers: ['labs-*', 'shared-*'] }
tenancy:
  isolation:
    crossTenant: deny     # deny (default) | audit
    grants:
      - { owner: acme, tenants: [labs], servers: ['shared-kb'], access: call, reason: pilot }
```

| Key | Default | Meaning |
|---|---|---|
| `tenancy.isolation.enabled` | `true` when the block is present | turn isolation off without removing the block |
| `tenancy.isolation.crossTenant` | `deny` | `deny`: a server belongs to the first matching tenant; others need a grant. `audit`: allowed, recorded |
| `tenancy.isolation.grants[]` | `[]` | `owner`, `tenants`, `servers` (globs), `access` (`call` / `read`), `reason` |

Optional and additive (no block = pre-14.2 sharing). Refusals are recorded with decision `cross-tenant`; request
records carry `tenant` / `tenantGrant`. Check a config with `mcp-gateway tenancy report`. See
[Tenant isolation](guides/tenant-isolation.md).

## Load balancing and failover

A server can be backed by several upstream endpoints. The primary keeps the server id; each entry in `replicas`
overrides transport fields of the primary and is connected as an internal server `<id>~<n>` (its tools are served
under the logical id, never on their own).

```yaml
servers:
  - id: github
    name: GitHub
    transport: streamable-http
    url: https://mcp-a.example.com/mcp
    headers: { Authorization: "Bearer ${GITHUB_TOKEN}" }
    replicas:
      - url: https://mcp-b.example.com/mcp
      - url: https://mcp-c.example.com/mcp
        weight: 2
    loadBalancing:
      strategy: round-robin        # round-robin (default) | random | weighted | failover | smart
      failoverOn: [not-connected]  # also: timeout, error (may run a non-idempotent tool twice)
      retries: 2                   # extra attempts per call (default: members - 1)
      ejectAfter: 3                # consecutive failed calls before a member is skipped (0 = never)
      ejectMs: 30000
```

Health checks: the periodic ping (`health.intervalMs`) runs on every member; members that are disconnected,
`degraded` / `offline`, or ejected are skipped. When all members are unhealthy, all are tried in order. Each member
reconnects on its own with the `reconnect` policy. Tools come from the primary, or from a replica while the primary
has none. `GET /api/v1/load-balancing` shows members, health, latency (EWMA) and ejections. Hot reloadable.

**What counts as a failure (13.3).** `not-connected` and `timeout` are only failures the gateway itself observed
(connection lost, member not connected, no answer within `timeoutMs`). An upstream's own JSON-RPC error is `error`
whatever its code — it fails over only with `failoverOn: [error]` and never counts towards `ejectAfter` (before 13.3
an upstream answering `-32000` was taken for "not connected" and the tool ran again on the next member). A member that
stays connected but stops answering pings is recycled after `health.restartAfter` failed pings. An HTTP member that
answers 404 for an expired session (it restarted) gets the call resent once on its new session — the request was
refused unprocessed, so this is never a duplicate.

For tool calls, the default `not-connected` policy switches replicas when the request could not be sent or
the primary explicitly rejected its expired HTTP session. If the connection drops after dispatch, the gateway
returns the connection error. The tool may have completed. Check its recorded outcome before retrying.
A new call can use another healthy replica.

## Developer portal (3.8)

```yaml
auth:
  strategy: api-key                  # required: the portal issues API keys
  apiKeys: [{ name: ops, key: "${OPS_KEY}" }]
portal:
  enabled: true
  title: Acme MCP APIs
  signup: approval                   # open | approval (default) | closed
  allowedEmailDomains: [acme.io]     # optional
  maxKeysPerEmail: 3
  defaults:                          # scope of every issued key
    servers: ["public-*"]
    tools: ["*"]
    rateLimit: { limit: 60, windowSeconds: 60 }
    keyTtlDays: 90
  keysFile: portal-keys.json         # hashed keys survive restarts (relative to this file)
  publicUrl: https://mcp.acme.io     # used in snippets (default: request origin)
```

- **`/portal`** (same CSP as the dashboard, English / 中文): sign up with a name and e-mail, get a key (shown once),
  see 7-day usage, rotate or revoke the key, and browse the tools in its scope — input schema, generated example
  arguments, curl / JavaScript / Python snippets and a live **Try it**.
- Keys are stored as SHA-256 digests and join `auth.apiKeys` as `portal-<id>` (client id `key:portal-<id>`), so
  every existing control — scopes, quotas, policy, audit, compliance — applies to them. Pending, denied, revoked and
  expired keys do not authenticate. Signups are throttled to 10 per IP per hour.
- Operators review keys with `GET /api/v1/portal/keys` and `POST /api/v1/portal/keys/:id/approve|deny|revoke`.

## Compliance (3.7)

```yaml
compliance:
  residency:
    rules:
      # first matching rule wins; a rule without tenants applies to everybody
      - {tenants: ["eu-*"], regions: ["eu-*"]}
    allowUnknown: false # pinned tenants may not use servers / peers without a region

servers:
  - {id: crm-eu, region: eu-west-1, ...}
features:
  # 6.0: PII handling is configured with `dlp` (see docs/guides/dlp.md); `compliance.pii` was removed.
  dlp:
    scope: both
    default: {clearance: public, strategy: redact}
```

- **PII (via `dlp` since 6.0; `compliance.pii` in 3.7–5.9):** strings anywhere inside tool arguments / results are scanned. Payment cards are Luhn-checked, IBANs mod-97,
  PRC resident IDs by checksum, so random digit runs are not flagged. `redact` replaces matches with
  `[REDACTED:<category>]`; `block` refuses the call (`-32012`, REST 403); `tag` only counts. Findings are counted per
  direction and category (`GET /api/v1/compliance`) and set `mcp.pii.*` span attributes.
- **Data residency:** a call from a tenant pinned to `regions` to a server whose `region` does not match is refused
  (`-32011`, REST 403). Federation failover and `<id>@<peer>` calls apply the same rule to the peer's region.
- **Reports:** `GET /api/v1/compliance/report?framework=soc2|gdpr[&since=&until=][&format=md]` maps the live
  configuration and the request history (memory or audit log) to SOC 2 trust-services criteria or GDPR articles,
  with pass / warn / fail and evidence for each control, activity totals, PII findings and security warnings. It is
  evidence for an audit, not a certification.

## Federation (3.6)

```yaml
federation:
  gatewayId: us-east                  # this gateway, as its peers know it
  region: us-east-1
  sharedSecret: "${FEDERATION_SECRET}" # ≥ 32 chars, same on every peer (HMAC-SHA256 request signing)
  peers:
    - { id: eu-west, url: https://eu.gateway.example, region: eu-west-1, priority: 1 }
    - { id: ap-south, url: https://ap.gateway.example, priority: 2 }
  export: ["*"]                       # local servers visible to peers (default all)
  import: ["*"]                       # peer servers accepted (default all)
  sync: { intervalSeconds: 30 }       # catalog pull
  failover: { servers: ["github", "search*"] }   # forward calls when the local server is down
```

- **Peering:** peers call `GET /api/v1/federation/catalog` and `POST /api/v1/federation/call` with an
  `x-mcp-federation: <gatewayId>:<ms>:<hmac>` header (±5 min skew). Only configured peer ids are accepted; client
  credentials are not used on these two endpoints.
- **Catalog sync:** every peer's exported servers (status, tool names) are pulled every `sync.intervalSeconds`;
  `GET /api/v1/federation` shows peers, health, latency, last sync and forwarded calls.
- **Cross-region failover:** a call to a local server matching `failover.servers` that is not connected (all
  replicas down) is forwarded to the best healthy peer exporting it online (lowest `priority`, then latency). The
  peer runs it under client id `peer:<gatewayId>` through its own policy, quotas and audit. Forwarded calls are never
  forwarded again. An in-flight local tool with a lost reply ends at the original node. If the selected peer
  refuses the connection before dispatch, the gateway can try the next healthy peer. A lost or incomplete
  peer reply ends the call and marks that peer unhealthy. Forwarded tool POSTs reject redirects.
  Each peer attempt receives only the time left after local routing and earlier peer attempts.
  The receiving gateway also applies its own upstream timeout if shorter. A caller cancellation or an
  expired forwarding deadline stops the in-flight POST and preserves peer health. An updated receiver
  sends MCP cancellation to its running upstream request when that forwarding connection closes.
- **Remote servers:** `POST /api/v1/tools/call` with `server: "<id>@<peer>"` calls a server that only a peer has
  (client scopes apply to the full `<id>@<peer>` id).

### Multi-region and consistency (5.2; 14.5)

Active-active regions (`features.regions`; v11 files: top-level `regions`) replicate revocations, a small key-value
state and server availability between full gateways. 14.5 makes the consistency boundary explicit:

```yaml
features:
  regions:
    self: eu-west
    syncIntervalMs: 5000          # default 5000, min 250
    downAfter: 3                  # failed syncs before a peer is "down"
    consistency:                  # 14.5.0
      maxStalenessMs: 30000       # default max(30000, 3 × syncIntervalMs); ≥ 2 × syncIntervalMs
      maxClockSkewMs: 30000       # replicated writes stamped further ahead are rejected
      onStale: deny               # deny (fail closed, default) | allow (14.4 behaviour)
      # revocationSloMs: 30000    # 16.2.0: revocation propagation SLO, ≥ 100 (default: maxStalenessMs)
    peers:
      - { id: us-east, url: https://us.gw.example.com, apiKey: "${US_ADMIN_KEY}", priority: 1 }
```

- **Replicated:** revocations (`POST /api/v1/admin/regions/revocations`, `mcp-gateway regions revoke`, and portal key
  revocations), `kv` entries (version vectors; `PUT … { value, ifGeneration }` → 409 on a stale generation), server
  availability. **Region-local:** sessions, rate limits, quotas, budgets, policy, config and its generations, API and
  portal keys, caches, task runs, audit.
- A region is **fresh** while every peer synced within `maxStalenessMs` (and its shared store, if any, was readable).
  While it is not, every tool call is refused with JSON-RPC **-32027** (`onStale: deny`); a call by a revoked client id
  is refused with **-32028** in every region. `GET /api/v1/admin/regions/health` answers 200 / 503 accordingly.
- **Behaviour change in 14.5.0:** with peers configured, a region that cannot reach a peer for longer than
  `maxStalenessMs` stops serving tool calls. Remove a permanently lost region from `peers` (hot reload) or set
  `onStale: allow` to keep the 14.4 behaviour. See [Multi-region](guides/multi-region.md).
- 16.2.0-canary.0: revocations slower than `revocationSloMs` are counted as breaches (report, metrics, operations
  timeline `revocation-slo`); `GET /api/v1/admin/regions/rollup` sums costs and lineage across regions; lineage records
  carry `region` / `globalId` (`<region>:<requestId>`). See [Multi-region](guides/multi-region.md#control-plane-20-1620-canary0-development-prerelease).

## Secrets (3.5)

```yaml
secrets:
  cacheSeconds: 300                 # resolved values are cached this long
  rotation: { intervalSeconds: 900 }   # re-resolve and reconnect servers whose credentials changed
  providers:
    - { id: vault, type: vault, address: https://vault.example:8200, token: "${VAULT_TOKEN}", mount: secret }
    # or AppRole: roleId / secretId (re-login on 403); namespace for Vault Enterprise
    - { id: kms, type: aws-kms, region: eu-west-1 }      # credentials from AWS_* env when not set here
    - { id: gkms, type: gcp-kms, token: "${GCP_TOKEN}" }
    - { id: files, type: file }                          # paths relative to this file
    # `env` is always available: secret://env/NAME

servers:
  - id: github
    name: GitHub
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: "secret://vault/mcp/github#token" }
  - id: search
    name: Search
    transport: streamable-http
    url: https://search.example/mcp
    headers: { Authorization: "Bearer secret://kms/AQICAHh…" }   # KMS: path = base64 ciphertext
    inject:                                                     # per-call, per-tenant credentials
      - { ref: "secret://vault/tenants/{tenant}/search#key", argument: api_key }
      - { ref: "secret://vault/clients/{client}/search#token", meta: authorization, format: "Bearer {value}" }
```

- `secret://<provider>/<path>[#field]` may appear in a server's `env`, `headers`, `url` and `args`. References are
  resolved when the server (re)connects; the registry, `GET /servers`, the audit log and config diffs only see the
  reference. A provider outage keeps the last good value.
- **Rotation:** every `rotation.intervalSeconds` (or `POST /api/v1/secrets/rotate`) the references are read again;
  a server whose resolved credentials changed is reconnected with them.
- **Per-tenant injection:** `inject` adds a credential to every call — a tool argument or a `_meta` field — after
  plugins, policy, cache keys and request capture, so it never reaches logs or the replay debugger. `{tenant}` is
  the caller's first tenant, `{client}` its client id. A call that needs `{tenant}` from a caller without one is
  refused (`-32010`) unless `required: false`. Credentials are always those of the server the call is **sent to**
  (13.1.3): a call moved by a `routing` split or a rerouting hook gets the final server's `inject:` entries, never the
  requested server's — give every split target its own `inject:` when it needs one.
- `GET /api/v1/secrets` lists providers and references with version / fetched / rotated times — never values.

## Smart routing (3.4)

```yaml
routing:
  splits:
    - name: search-canary
      server: search            # the id clients call
      tools: ["brave_*"]        # optional tool globs (default: all tools)
      sticky: client            # client (default): one client always sees one variant | none: per call
      variants:
        - { server: search, weight: 90, label: stable }
        - server: search-v2     # another server exposing the same tools
          weight: 10
          label: canary
          guard: { maxErrorRate: 0.2, maxLatencyMs: 2000, minCalls: 20 }   # automatic rollback

servers:
  - { id: search, name: Search, transport: streamable-http, url: https://search.example/mcp }
  - { id: search-v2, name: Search v2, transport: streamable-http, url: https://search-v2.example/mcp }
  - id: postgres
    name: Postgres
    transport: streamable-http
    url: https://primary.example/mcp
    cost: 3                     # relative cost per call (smart strategy)
    replicas: [{ url: https://replica.example/mcp, cost: 1 }]
    loadBalancing:
      strategy: smart           # score = latency·w + errorRate·w + cost·w, lowest first
      score: { latency: 1, errorRate: 2, cost: 0.5 }
```

- **Splits** are A/B or canary traffic shares between servers. Variant selection is a stable hash of client id +
  split name (`sticky: client`) or random per call. A variant whose `guard` trips (error rate or EWMA latency over
  `minCalls` calls) is rolled back to weight 0 until `POST /api/v1/routing/splits/:name/reset`; a disconnected
  variant gets no traffic.
- **`strategy: smart`** orders replicas by a score of EWMA latency, EWMA error rate and `cost`, each normalised to
  the group maximum. Defaults: `latency: 1, errorRate: 1, cost: 0`.
- `GET /api/v1/routing` shows split stats and smart scores. Hot reloadable.

## Tool result caching

Caching is opt-in per tool. Calls that match no rule are never cached.

```yaml
cache:
  maxEntries: 1000            # LRU
  defaultTtlSeconds: 60
  rules:                      # first match wins
    - tools: ['github/search_*', 'docs/*']
      ttlSeconds: 300
      scope: client           # default: a cache per caller; `shared` = one within the tenant
    - servers: [weather]
      tools: [forecast]
      scope: shared
    - tools: [expensive_report]
      dedupeOnly: true        # share identical in-flight calls, never cache
```

- The cache key includes the configuration generation, server, routed target, tool, canonical arguments and tenant.
  Client-scoped entries also include the caller identity and authorization scope. Only successful tool results are cached.
- With in-flight de-duplication enabled (the default), identical calls share one upstream request. Each caller can
  cancel independently. The final caller to leave cancels the upstream request. An immediate retry starts fresh,
  and a late reply from the abandoned request is discarded.
- Order: plugins `onToolCall` → policy → **cache** → upstream → output filter → `onResponse`. Refused calls never
  reach the cache; the output filter runs on cached results too.
- `GET /api/v1/cache` (stats: entries, hits, misses, deduped, evictions), `DELETE /api/v1/cache[?server=id]` (purge).
  Changing `cache:` purges the cache (hot reload). The cache is in memory per instance.

## Replay debugger

```yaml
replay:
  enabled: true        # default false: keep redacted arguments / results of recent calls in memory
  maxEntries: 500      # calls kept
  maxBytes: 65536      # per captured arguments / result; larger payloads are not kept
  results: true        # also capture results (for diffs)
```

The audit log stores metadata only. With `replay.enabled` the History view of the dashboard opens any captured call
(arguments, result) and replays it — with the same or edited arguments — through the normal pipeline (auth,
scopes, policy, quotas), then diffs the two results. Captured payloads are redacted with the secret patterns
(`security.redactPatterns` included), so a replay sends `***` where a secret was. Restart not required.

## Admin API

```yaml
version: 12
controlPlane:
  configApi: true # allow PUT /api/v1/admin/config and POST /api/v1/admin/reload (default false)
  dashboard: true # serve /dashboard (default true)
```

(Schema v6 spelled these `admin: { configApi }` and `dashboard: { enabled }` — removed in 7.0;
`mcp-gateway migrate --to 7` moves them.)

### Control plane / data plane (7.0)

| Key | Default | |
|---|---|---|
| `controlPlane.role` | `all` | `all` (one process, as in 6.x), `control` (admin API + config distribution) or `data` (tool traffic only) |
| `controlPlane.configApi` | `false` | allow config writes over the admin API |
| `controlPlane.dashboard` | `true` | serve `/dashboard` |
| `controlPlane.url` | — | data plane: control plane base URL (required for `role: data`) |
| `controlPlane.token` | — | data plane: operator API key of the control plane (required for `role: data`); `${VAR}` is expanded, an unset variable is an error (14.7) |
| `controlPlane.pullIntervalMs` | `10000` | data plane: config pull + heartbeat interval (min 1000) |
| `controlPlane.nodeId` | `<hostname>-<random>` | data plane: id shown on the control plane |

```yaml
# data plane
version: 12
port: 4000
controlPlane:
  role: data
  url: https://cp.internal:4000
  token: ${CONTROL_PLANE_KEY}
```

See the [control plane guide](guides/control-plane.md).

### Cluster rollout (14.1)

Control plane only (`role: control`; a data plane refuses `rollout`). Optional — without it every data plane gets
every generation at once. See the [cluster rollout guide](guides/cluster-rollout.md).

| Key | Default | |
|---|---|---|
| `controlPlane.rollout.strategy` | `all-at-once` | `all-at-once` or `canary` |
| `controlPlane.rollout.canary.nodes` | — | canary size as a data-plane count (`canary` needs `nodes` or `percent`) |
| `controlPlane.rollout.canary.percent` | — | canary size as a percentage of the known data planes (rounded up, at least 1) |
| `controlPlane.rollout.bakeMs` | `30000` | how long every canary node must run a generation without failures before it is promoted |
| `controlPlane.rollout.failureThreshold` | `1` | data planes that must report a failed apply / health check before the generation is rolled back |
| `controlPlane.rollout.autoRollback` | `true` | roll back automatically (`false`: mark the rollout `failed` only) |
| `controlPlane.rollout.maxDivergenceMs` | `60000` | a data plane off its target generation longer than this is reported as diverged (min 1000) |
| `controlPlane.rollout.history` | `10` | generations kept for rollback (2–100) |

```yaml
version: 12
controlPlane:
  role: control
  rollout:
    strategy: canary
    canary: {percent: 10}
    bakeMs: 60000
```

### GitOps (14.7)

Control plane or `role: all` (a data plane refuses `gitops`; it receives releases as config generations). Optional —
without it nothing changes. See the [GitOps guide](guides/gitops.md).

| Key | Default | |
|---|---|---|
| `controlPlane.gitops.environment` | — (required) | the environment this gateway runs; bundles and manifests for another environment are refused |
| `controlPlane.gitops.enforce` | `false` | only signed, approved releases change the config: unsigned / unapproved bundles get `403`, `PUT /admin/config` and `POST /admin/reload` get `409` |
| `controlPlane.gitops.trustedKeys[]` | `[]` | `{ id, name, publicKey, roles }` — release signing keys (`enforce: true` needs one); `publicKey` is `ed25519:<base64>` (`mcp-gateway gitops keygen`) or an SPKI PEM; `roles` `author` / `approver` (default both) |
| `controlPlane.gitops.requiredApprovals` | 2 for `prod` / `production`, else 0 | approvals a release needs: a number, or per environment (`{ prod: 2, "*": 1 }`); the author never counts, each `name` once |
| `controlPlane.gitops.maxManifestAgeSeconds` | `2592000` (30 days) | older manifests are refused |
| `controlPlane.gitops.driftCheckIntervalMs` | `60000` | how often the running config is compared with the applied release |
| `controlPlane.gitops.recordFile` | — | keep the applied release across restarts (replay protection, drift baseline); relative to the config file, written `0600` |

```yaml
version: 12
controlPlane:
  configApi: true
  gitops:
    environment: prod
    enforce: true
    requiredApprovals: {prod: 2, "*": 1}
    recordFile: .gitops-release.json
    trustedKeys:
      - {id: ci, name: release-bot, publicKey: "ed25519:rii8NOw6MSmmi4EyapOhXXt+eald3gXVJiYITjVO2qM=", roles: [author]}
      - {id: alice, name: alice, publicKey: "ed25519:ZPK3vNfk9BYDkUvbBbWcGZQafPrI8VdwrQ2OQYtNtDE=", roles: [approver]}
      - {id: bob, name: bob, publicKey: "ed25519:84kFUUvAxhkllhMKEsyc9j+WLpLAR9x3OxPcC0q24EU=", roles: [approver]}
```

### Operations console (14.8)

`controlPlane.console` — the dashboard's **Operations** page and `/api/v1/admin/ops/*` (cluster status, call traces,
denial explanations, incident timeline, troubleshooting wizard). On by default for operators; see the
[operations console guide](guides/operations-console.md).

| Key | Default | Meaning |
|---|---|---|
| `controlPlane.console.enabled` | `true` | serve `/api/v1/admin/ops/*` and record call traces |
| `controlPlane.console.viewers` | `[]` | client id globs (`key:oncall`) with read-only console access (cluster, traces, explain, timeline, reports) |
| `controlPlane.console.traceBuffer` | `500` | call traces kept in memory (10–100000) |
| `controlPlane.console.timelineBuffer` | `1000` | incidents kept in memory (10–100000) |
| `controlPlane.console.explainDenials` | `false` | add the denial explanation (`policy.explain`, with the config path) to refused REST tool calls made by operators; other clients never get it |
| `controlPlane.console.tenantViewers` | `false` | 15.1: tenant members (role `owner` / `admin` / `viewer` in `tenants[].members`) read the call traces, lineage and cost rollup of their own tenants — nothing else on the console |

```yaml
version: 12
servers: []
controlPlane:
  console:
    viewers: ["key:oncall"]
    traceBuffer: 1000
```

See [Declarative config](guides/declarative-config.md). 3.0 removed `corsOrigins` and `healthCheckIntervalMs` — use
`cors.origins` and `health.intervalMs` ([migration guide](guides/migrating-to-v3.md)).

## Bridges (OpenAI / A2A)

```yaml
openai:                 # OpenAI-compatible tools proxy (on when the block is present)
  path: /openai/v1
  maxToolRounds: 5
  upstream: { baseUrl: https://api.openai.com/v1, apiKey: sk-... }
a2a:                    # Agent2Agent bridge (off by default)
  enabled: true
  path: /a2a
  public: false
```

See the [bridges guide](guides/bridges.md).

## Rate limiting

```yaml
rateLimit:
  limit: 100                   # requests per window
  windowSeconds: 60
  perKey: true                 # false = one global bucket
```

Sliding-window counter, in memory (per gateway instance). Counters reset when the block changes.

## Reconnect

```yaml
reconnect:
  enabled: true
  initialDelayMs: 1000
  maxDelayMs: 60000
  multiplier: 2
  jitter: 0.2                  # ±20 %
  maxAttempts: 0               # 0 = forever
```

## Monitoring

```yaml
monitor:
  requestLog: true             # log every call (hot reload ✓)
  prometheus: false            # Prometheus text on /api/v1/metrics (hot reload ✓)
  retentionHours: 24           # in-memory history / metrics window (restart)
```

## Tool policy

```yaml
policy:
  default: allow               # decision when no rule matches: allow | deny | approve
  rules:                       # first match wins
    - name: no-deletes
      effect: deny
      tools: ["delete_*", "github/delete_*"]
      message: "Deleting is disabled on this gateway"
    - name: fs-sandbox
      effect: deny
      tools: ["fs/write_file", "fs/edit_file"]
      args: [{ path: path, notUnder: ["/workspace"] }]      # ".." is resolved first
    - name: aura-may-file-issues
      effect: allow
      clients: ["key:aura"]
      tools: ["github/create_issue"]
    - name: review-github-writes
      effect: approve           # held until approved in the dashboard / API
      servers: ["github"]
      tools: ["create_*", "update_*", "merge_*"]
    - name: no-shell-pipes
      effect: deny
      tools: ["shell/run"]
      args: [{ path: command, regex: "[|;&`$]" }]
  approval:
    timeoutSeconds: 300        # unanswered → denied
    allowSelfApproval: false   # the calling client cannot approve its own call
  outputFilter:
    action: redact             # redact (default) | flag | block
    builtins: true             # built-in prompt-injection detectors
    patterns: ["BEGIN PRIVATE KEY"]
    tools: ["web/*", "fetch"]  # default: every tool
  toolSchemas:                 # 15.3.0-canary.0 — tool schema governance
    validateOutput: enforce    # off (default) | audit | enforce
    tools: ["motionary/*"]     # default: every tool with an outputSchema
    pins:                      # server/tool → sha256 from GET /api/v1/admin/ops/tool-schemas
      motionary/render: "3f9a6c0d2b8e4f1a7c5d9e0b1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e"
    onDrift: block             # block (default) | audit
  toolDescriptions:            # 17.1.0 — scan tool descriptions, detect description changes (rug pulls)
    action: hide               # hide (default) | strip | flag
    onChange: flag             # flag (default) | hide | allow
    patterns: ["\\bid_rsa\\b"]
    tools: ["fs/*"]            # default: every tool
```

`policy.toolDescriptions` (17.1.0) runs on every tool list an upstream sends, before the tools are registered: a
title, description or schema description that matches the prompt-injection detectors is hidden (not listed, not
callable), stripped or flagged, and a description that changes after it was first listed is flagged or hidden. See the
[tool description scanning guide](guides/tool-descriptions.md).

**Rule conditions** (all must hold): `clients` (globs on client ids: `key:<name>`, `jwt:<sub>`, `oauth:<sub>`,
`anonymous`), `servers`, `tools` (a pattern with `/` matches `<server>/<tool>`) and `args`, a list of matchers on
argument values addressed by dotted path (`path`, `options.mode`, `files.0`) with operators `exists`, `equals`, `in`,
`glob`, `notGlob`, `regex`, `notRegex`, `longerThan`, `under`, `notUnder`. The `not…` operators only match when the
value is present. Policies apply to tool calls from REST and `/mcp` and are hot reloadable.

**Results:** `deny` → REST `403` / JSON-RPC `-32003` with `data.rule`; an approval that is denied, expires or is
cancelled → `403` / `-32004`. Refusals appear in the request log as failed calls, with `decision` (the refusal
reason) and `errorCode` (13.1.3).

**Final arguments (13.1.3):** rules with `args` conditions and approval holds apply to the arguments the upstream
receives. When a call hook rewrites the arguments (DLP redaction, budget downgrades, plugin hooks) the policy and the
security guard modules run again on the new arguments before the call is sent (refusals carry `data.argsChangedBy`);
an `approve` rule holds the call after the call hooks, so the operator sees the final arguments and final server.

**Approvals:** `GET /api/v1/approvals` (pending + recent), `GET /api/v1/approvals/:id`,
`POST /api/v1/approvals/:id/approve` / `deny` (optional `{"reason": "…"}`). The dashboard shows a *Pending approvals*
card with Approve / Deny buttons. Scoped clients cannot list or decide approvals.

**Output filter:** scans `content[].text`, embedded resource text and `structuredContent` of tool results for
prompt-injection phrasings ("ignore previous instructions", fake `<system>` tags, system-prompt exfiltration, tool
hijacking, markdown-image exfiltration URLs, hidden Unicode). `redact` replaces matches with `[filtered]`, `flag` keeps
the text; both add `_meta["mcp-gateway/flags"]`. `block` replaces the result with an error (`502` on REST,
`isError: true` result on `/mcp`). `GET /api/v1/policy` shows findings per detector. These are heuristics: they
lower, not remove, injection risk.

**Tool schemas (15.3.0-canary.0):** `validateOutput` checks a tool result's `structuredContent` against the tool's
`outputSchema` (MCP 2025-06-18). `audit` passes it through and counts it; `enforce` refuses the call (`-32005`; `502`
on REST, an error result on `/mcp`) so nothing of the invalid result reaches the client. Results with `isError: true`
and tools without an `outputSchema` are not checked; a tool with an `outputSchema` that returns no `structuredContent`
is a violation. `pins` fixes a tool's `{ inputSchema, outputSchema }` by sha256: when the upstream changes the
schema, calls to that tool are refused before they reach it (`403` / `-32003`, `decision: schema-drift`), or with
`onDrift: audit` passed and reported. `GET /api/v1/admin/ops/tool-schemas` lists every tool's digest, pin state and
counters — see [Tool schema governance](guides/tool-schemas.md).

Policy rules can also live in version-controlled files (`policy.files`) with unit tests run by
`mcp-gateway policy test` — see [Policy as code](guides/policy-as-code.md).

### Policy engine: Cedar / OPA (10.5)

```yaml
features:
  policyEngine:
    mode: enforce                # enforce | shadow
    cedar: |                     # Cedar subset, evaluated in-process (default deny once configured)
      permit(principal, action, resource) when { resource.tool like "read_*" };
    cedarFiles: [policies/a.cedar]
    opa: { url: http://opa:8181, path: mcp/gateway/allow, timeoutMs: 500, onError: deny }
    tests: [{ name: reads, request: { server: fs, tool: read_file }, expect: allow }]
```

Runs after `policy.rules` (both must allow). Admin API `/api/v1/admin/policy-engine` (`/evaluate`, `/test`,
`/impact`); `mcp-gateway policy test` runs the tests. See [Policy-as-code 2.0](guides/policy-engine.md).

### Time-travel journal and real-time budgets (10.6)

```yaml
features:
  timeTravel: { dir: .mcp-gateway/journal, retentionDays: 7, maxEntries: 20000, results: true, maxBytes: 16384 }
  realtimeBudgets:
    carbon: { gridIntensity: 400, perCallWh: 0.02 }       # estimates, see the guide
    budgets:
      - { name: hourly, metric: cost, per: client, windowSeconds: 3600, limit: 2, warnAt: [0.8], onExceed: reject }
```

`timeTravel` journals configs and calls (incl. refused calls) for state-at-an-instant, call chains, config diffs and
replay — see [Time-travel debugging](guides/time-travel.md). `realtimeBudgets` are sliding-window cost / carbon
budgets per client, tenant or globally; `reject` answers REST `429` + `Retry-After` and JSON-RPC `-32013` — see
[Real-time budgets](guides/realtime-budgets.md).

### Task graphs and edge autonomy (10.7)

```yaml
features:
  taskGraphs:
    dir: .mcp-gateway/task-graphs
    graphs:
      - id: onboard
        nodes:
          - { id: a, tool: crm/create, compensate: { tool: crm/delete, args: { id: "{{self.structuredContent.id}}" } } }
          - { id: b, remote: { gateway: eu, skill: kyc }, needs: [a], retry: { attempts: 3, backoffMs: 500 } }
  edgeAutonomy:                    # GA in 14.6 (see below)
    dir: .mcp-gateway/edge
    rules: [{ match: "crm/get_*", action: cache }, { match: "crm/update_*", action: queue }]
    policies: [{ match: "crm/update_*", offline: allow, idempotent: true }]   # 14.6: writes are denied offline unless allowed
```

`taskGraphs`: cross-gateway task graphs with checkpoints, resume, retry and compensation — see
[Task graphs](guides/task-graphs.md).

#### Durable task execution (14.4)

```yaml
features:
  taskGraphs:
    durable:
      backend: auto                  # auto | store | dir | memory
      resumeOnStart: true
      leaseMs: 15000
      idempotencyTtlSeconds: 86400
      dlq: { enabled: true, retry: { attempts: 3, backoffMs: 30000, factor: 2, maxBackoffMs: 3600000 } }
    graphs:
      - id: payout
        clients: true                # startable on /api/v1/features/task-graphs (own runs only)
        nodes:
          - { id: pay, tool: bank/transfer, idempotencyArg: requestId, approval: { approvers: ["key:fin-*"], required: 1 } }
```

`durable` persists every run step in the gateway store (or `dir`), resumes runs left in flight from their last
committed step, deduplicates submissions (`Idempotency-Key`, per client) and calls (intent log: a non-idempotent call
in doubt after a crash is never repeated automatically), parks failed runs in a DLQ with a retry policy, pauses runs
for approval across restarts and leases runs so several gateways sharing Redis execute each call once. Node keys:
`idempotent`, `idempotencyArg`, `approval`; `compensate.idempotencyArg`; graph key `clients` (`approval` and
`clients` need `durable`). See [Durable task execution](guides/durable-tasks.md).

#### Edge autonomy (10.7; GA in 14.6)

`edgeAutonomy`: local cache / WASM / queue / deny decisions while an upstream is unreachable, reconcile on reconnect —
see [Edge autonomy](guides/edge-autonomy.md). 14.6.0 adds:

```yaml
features:
  edgeAutonomy:
    dir: .mcp-gateway/edge           # sealed (AES-256-GCM) queue + cache + intent log; 0700 / 0600
    rules:
      - { match: "crm/*",      action: queue }
      - { match: "payments/*", action: deny }
    policies:                        # first match on "server/tool"
      - { match: "crm/update_*", offline: allow, idempotent: true, conflictKey: [id], ttlSeconds: 3600 }
      - { match: "crm/export", risk: high }
    highRisk: deny                   # default: high / critical risk calls (writes, deletes, payments) are not served offline
    queue: { ttlSeconds: 86400, maxItems: 10000, onExpiry: review }   # review | drop
    reconcile: { intervalMs: 5000, maxAttempts: 5, idempotencyArg: idempotencyKey, leaseMs: 30000, requireFreshRevocations: true }
    seal: { keyEnv: MCP_GATEWAY_EDGE_SEAL_KEY }   # optional; else a generated <dir>/.seal.key
```

| Key | Default | |
|---|---|---|
| `policies[]` | `[]` | `match`, `offline: allow\|deny`, `risk: low\|medium\|high\|critical`, `idempotent`, `conflictKey`, `ttlSeconds` |
| `highRisk` | `deny` | **Behaviour change:** high / critical calls no policy allows are refused offline (`-32018`); `allow` = 10.7 behaviour |
| `queue.ttlSeconds` | `86400` | Expired calls are never replayed |
| `queue.maxItems` | `outboxLimit` (10000) | Queue bound |
| `queue.onExpiry` | `review` | `review` parks, `drop` removes |
| `reconcile.leaseMs` | `30000` | One reconciler at a time; fencing epoch |
| `reconcile.requireFreshRevocations` | `true` | Wait until revocation authorities (`regions`) are confirmed fresh since reconnect |
| `seal.keyEnv` | — | Env var with a 32-byte key (base64 / hex) |

### Privacy computing and post-quantum identity (10.8, EXPERIMENTAL)

```yaml
features:
  privacy:
    protect: ["hr/*"]                          # only DP aggregates of these tools leave the gateway
    maxEpsilonPerQuery: 1
    budget: { epsilon: 10, windowSeconds: 86400 }
    peers: [{ id: eu, url: https://eu-gw.example.com, token: "${EU_GATEWAY_KEY}" }]
  pqIdentity:
    keyFile: keys/gateway.hybrid.json          # mcp-gateway pq keygen
    keyId: gw-2026
    backend: native                          # auto allows the experimental fallback
    auditLog: { dir: .mcp-gateway/pq-audit, checkpointEvery: 100 }
  pluginTrust:
    requirePostQuantum: true                   # plugin signatures must be Ed25519 + ML-DSA hybrids
    keys: [{ id: acme, publicKey: "…", mldsa: { kty: ML-DSA, alg: ml-dsa-65, pub: "…" } }]
```

See [Privacy computing](guides/privacy.md) and [Post-quantum identity](guides/pq-identity.md).

## Plugins

```yaml
plugins:
  - module: ./plugins/my-plugin.mjs   # path relative to this file, or a package name
    runtime: worker                   # inline (14.x default) | worker (15.0 default) | process — set it explicitly
    name: my-plugin                   # optional override
    enabled: true
    options: { any: value }           # passed to a factory export as ctx.options
```

Hooks: `onRequest` (Express middleware after the network guards), `onToolCall` (before policy; rewrite arguments,
`deny`, or `respond`), `onResponse` (after the output filter). Hook failures refuse the call (`-32006`). Hot
reloadable (file change or `SIGHUP`). See [Plugins](guides/plugins.md).

10.5 (kernel plugin SDK): `timeoutMs` (module plugins: time limit per `onToolCall` / `onResponse`, fails closed);
plugins may declare `configSchema` (validates `options` at load) and `routes` (admin routes under
`/api/v1/admin/plugins/<name>`, client routes under `/api/v1/features/plugins/<name>`) — see
[Kernel plugin SDK](guides/plugin-sdk.md).

### Plugin security runtime (14.3)

```yaml
plugins:
  - module: ./plugins/guard.mjs
    runtime: worker                 # inline (default) | worker | process — `isolation: worker` is an alias
    failure: closed                 # closed (default) | open | { default, onToolCall, onResponse }
    limits: { timeoutMs: 500, memoryMb: 64, maxConcurrent: 16, maxFailures: 5, cooldownMs: 30000 }
    permissions:
      args: read                    # read | write (default) — rewrites dropped when read
      response: write               # read | write (default)
      secrets: [TOKEN]              # subset of the names in `secrets:`
      servers: ['prod-*']           # server id globs the hooks see
      tools: ['write_*']            # tool / prompt / resource globs
      hooks: [onToolCall]           # onToolCall | onResponse | onError | onConfigChange
      network: ['api.example.com:443']   # false | host list ('*' = all) — isolated runtimes only
      env: [NODE_ENV]               # variables visible in the runtime (default none) — isolated runtimes only
      fs: { read: [/srv/rules], write: [] }   # process: Node permission model; worker: best-effort guard
```

| Key | Default | Notes |
|---|---|---|
| `runtime` | `inline` | `worker`: worker thread with a heap cap; `process`: child process (Node permission model for `fs`). 15.0 makes `worker` the default for module plugins. Isolated plugins cannot have `onRequest` / `routes`. |
| `failure` | `closed` | What a failed hook (throw, crash, exit, timeout, out of memory, busy, open circuit) does: `closed` refuses the call (`-32006`), `open` lets it proceed without the plugin. Per hook with an object. |
| `limits.timeoutMs` | 5000 | Isolated runtimes; a timed-out call recycles the runtime. Inline plugins keep `timeoutMs`. |
| `limits.memoryMb` | 128 | Isolated runtimes: heap cap. |
| `limits.maxConcurrent` | 16 | Isolated runtimes: hook calls in flight; beyond → "busy" (failure policy, not counted by the breaker). |
| `limits.maxFailures` / `cooldownMs` | 5 / 30000 | Circuit breaker (isolated runtimes always; inline only when `maxFailures` is set). |
| `permissions.*` | unrestricted | `args`, `response`, `secrets`, `servers`, `tools`, `hooks` apply to every module plugin; `network`, `env`, `fs` need `runtime: worker` or `process`. |

Signed plugins (`pluginTrust`) are loaded from the verified bytes; a file changed after verification is refused, and
signed module plugins must be self-contained bundles (14.3, MGW-2026-016). `GET /api/v1/plugins` reports `runtime`,
`circuit`, `failures`, `restarts` and the declared `permissions`. See [Plugin security runtime](guides/plugin-security.md).

### WASM plugins (3.3; 8.0: plugin API v5 components)

```yaml
plugins:
  - component: ./plugins/pii-guard.wasm  # instead of module: — core module of a mcp-gateway:plugin@5.0.0 component (8.0; `wasm:` was removed)
    isolation: tenant                 # tenant (default) | client | shared — one sandbox per key
    limits:
      timeoutMs: 100                  # per hook call (default 100)
      memoryMb: 16                    # linear memory cap (default 16)
      maxInstances: 64                # sandboxes kept; least recently used closed beyond this
```

Each sandbox is a worker thread with its own module instance: no WASI, no file system, no network, only an
`env.log` import. Traps, timeouts, memory overruns and invalid output refuse the call (`-32006`) and the sandbox is
recreated on the next call. `GET /api/v1/plugins` lists plugins and live sandboxes.

## Observability

```yaml
monitor:
  prometheus: true             # GET /metrics and /api/v1/metrics?format=prometheus
observability:
  tracing:
    enabled: true
    exporter: otlp-http        # otlp-http (built-in) | console | otel-api (@opentelemetry/api + your SDK)
    endpoint: http://otel-collector:4318/v1/traces   # default: $OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or localhost:4318
    headers: { "x-honeycomb-team": "${HONEYCOMB_KEY}" }
    serviceName: mcp-gateway
    resourceAttributes: { deployment.environment: prod }
    sampleRatio: 1.0           # for new traces; an incoming sampled traceparent is always followed
  principal:                   # 13.3: subject / actor ids on spans (never in metric labels)
    mode: hash                 # hash (default, keyed HMAC-SHA256, 16 hex chars) | plain | omit
    hashKey: ${MGW_PRINCIPAL_HASH_KEY}   # ≥ 16 chars; random per process when unset (hashes then differ per restart)
  metrics:                     # 13.3: push the reliability metrics as OTLP/HTTP JSON
    otlp:
      endpoint: http://otel-collector:4318/v1/metrics
      headers: { "x-api-key": "${OTEL_KEY}" }
      intervalMs: 15000        # min 1000
```

- **Tracing**: one span per upstream call (`mcp.tools/call <tool>`, `mcp.resources/read <uri>`,
  `mcp.prompts/get <name>`) for REST and `/mcp`, with `mcp.server.id`, `mcp.tool.name`, `mcp.via`, `mcp.client.id`,
  `mcp.duration_ms`, `mcp.success`, `mcp.error.code`. A W3C `traceparent` request header makes the span a child of the
  caller's trace; responses carry the gateway span's `traceparent`. Spans are batched (every 2 s / 256 spans) and
  exported as OTLP/HTTP JSON — no OpenTelemetry SDK needed. `otel-api` delegates to a TracerProvider you register.
- **Prometheus**: `GET /metrics` (conventional scrape path; protected with `auth.protect.metrics`) adds a latency
  histogram `mcp_gateway_request_duration_seconds{server}` (buckets 5 ms … 30 s) to the existing counters and gauges.
- **Dashboard**: request rate, latency (p50 / p95), error rate, top tools, usage per key and calls per server charts.
- **Reliability metrics (13.3)**: `mcp_gateway_route_final_total{server,upstream}` (the logical server after
  reroutes / splits and the member that answered), `mcp_gateway_calls_by_principal_total{principal_type}`
  (`direct` / `delegated` / `anonymous`), `mcp_gateway_policy_denials_by_reason_total{reason}`,
  `mcp_gateway_module_failures_total{module}`, `mcp_gateway_module_failed{module}`, `mcp_gateway_config_generation`,
  `mcp_gateway_config_generations_alive`, `mcp_gateway_reloads_total{result}`,
  `mcp_gateway_upstream_failovers_total{server}`, `mcp_gateway_upstream_resends_total`,
  `mcp_gateway_upstream_recycles_total`, `mcp_gateway_state_store_up{backend}`,
  `mcp_gateway_state_store_failures_total{backend}`. Label values are bounded: no principal id ever becomes a label.
  Cluster rollout (14.1): `mcp_gateway_cluster_config_generation{role}`, `mcp_gateway_cluster_rollout_state{state}`,
  `mcp_gateway_cluster_diverged_nodes`, `mcp_gateway_cluster_rollbacks_total{role,trigger}` — see
  [cluster rollout](guides/cluster-rollout.md#metrics).
  Spans carry the effective principal as `mcp.principal.subject` / `mcp.principal.actor` / `mcp.principal.chain`
  (hashed by default, see `observability.principal`) and `mcp.principal.type`, the final route as
  `mcp.route.final.server` / `mcp.route.final.upstream`, refusals as `mcp.policy.deny_reason`, a session-expiry resend
  as `mcp.upstream.resent`. With `observability.metrics.otlp` the same metrics are pushed as OTLP/HTTP JSON
  (`resourceMetrics`, `service.name` / `service.version` resource attributes) — no SDK needed.

## MCP endpoint

```yaml
mcp:
  enabled: true                # restart
  path: /mcp                   # restart; not "/", /api/…, /dashboard/…
  toolNaming: auto             # auto | prefix
  pageSize: 500                # items per list page (1–10000)
  sessionIdleTimeoutSeconds: 1800
  maxSessions: 1000            # least recently used idle session evicted beyond this
  allowedOrigins: ["https://app.example.com"]   # default: cors.origins
  protocolVersions: ["2025-11-25", "2025-06-18"]  # 4.1: MCP revisions accepted (default: all — 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05)
  instructions: "Tools for the ACME workspace"  # returned from initialize
  eventBufferSize: 256         # events kept per session for Last-Event-ID replay (0 = off)
  passthrough:                 # 3.1: upstream → client requests relayed to the calling MCP client
    sampling: true             # sampling/createMessage
    elicitation: true          # elicitation/create
    roots: true                # roots/list + notifications/roots/list_changed
    timeoutSeconds: 300        # how long to wait for the client's answer
```

**Sampling / elicitation / roots passthrough (3.1):** the gateway announces `sampling`, `elicitation` and `roots`
to upstream servers (per the features enabled above) and relays their requests to the downstream MCP client whose
call is in flight — on that call's SSE reply when the client accepts `text/event-stream`, else on its `GET` stream.
The client's answer goes back to the server unchanged. Matching is by the gateway's upstream progress token, else the
only when every in-flight call to that server comes from the same client (never across clients). A client that did not announce the capability gets `-32601`; calls made over REST
have no client to ask (`-32001`), and `roots/list` then answers an empty list. `notifications/roots/list_changed` from
a client is forwarded to the servers in its scope. Set `passthrough: false` on a server to keep it isolated.

**Resumability:** every server-to-client event on the `GET` stream carries a session-wide `id`. A client whose stream
dropped reconnects with `Last-Event-ID: <last id>` and receives the events it missed (up to `eventBufferSize`),
including notifications emitted while no stream was open.

## Shared state (multi-instance)

Schema v9 (the 8.x `state` block was removed in 9.0; `mcp-gateway migrate --to 9` rewrites it):

```yaml
store:
  backend: redis               # memory (default) | redis | eventlog | sqlite — restart required
  redis:
    url: "redis://:${REDIS_PASSWORD}@redis:6379/0"   # rediss:// for TLS; env MCP_GATEWAY_REDIS_URL also works
    keyPrefix: "mcp-gateway:"  # namespace several gateways in one Redis
    connectTimeoutMs: 5000
    commandTimeoutMs: 5000
  failureMode: open            # open: Redis outage lets requests through; closed: reject them
```

**Store failures (13.3).** A Redis or SQLite store that stops answering costs one command timeout; then a breaker
opens and every store operation fails immediately for 1 s (rate limits, lockouts and quotas apply `failureMode` at
once instead of waiting per request), after which one probe operation decides whether it closes. Replies Redis itself
answers with an error do not open it. `mcp_gateway_state_store_up{backend}` is `0` while it is open. Each Redis
connection matches replies only to the commands written on it; a connection that timed out is discarded with the
commands it carried (MGW-2026-012). Agent-token revocation checks are fail-closed regardless of `failureMode`
unless `features.agentIdentity.revocation.failureMode: open`.

With `backend: redis`, every gateway replica shares:

- **rate limits** — the global `rateLimit` and per-key `rateLimit` sliding windows count requests on all replicas;
- **brute-force lockouts** — failures on any replica count towards `security.authLockout`, and a locked IP is locked everywhere;
- **MCP sessions** — session metadata (client id, protocol version, client info) is stored with the idle TTL, so a
  session opened on one replica is accepted by the others: no sticky sessions needed for `POST /mcp`. Open `GET`
  streams stay on the replica that holds the socket (the per-session replay buffer is per replica).

### Event-sourced store (9.0)

A single-instance gateway can keep its state across restarts with `backend: eventlog`:

```yaml
store:
  backend: eventlog
  eventlog:
    dir: .mcp-gateway/store    # relative to the config file
    snapshotEvery: 10000       # compact after this many events
    fsync: false               # true: fsync every append (durable, slower)
```

Every mutation is appended to `events.log` as one JSON line with absolute expiry times; on start the gateway loads
`snapshot.json` and replays the log, so rate-limit windows, lockouts and MCP session metadata survive a restart.
Every `snapshotEvery` events (and on shutdown) the live state is written to a new snapshot and the log is truncated.
A torn last line after a crash is skipped. `GET /api/v1/admin/store` reports keys, events and snapshots;
`POST /api/v1/admin/store/compact` compacts on demand. See [the guide](guides/event-sourced-store.md).

### SQLite store (11.2)

`backend: sqlite` keeps the shared state in one SQLite file on Node's built-in `node:sqlite` (Node 22.5+, no extra
dependency): durable across restarts, shareable by several gateway processes **on one host** (WAL mode). Use Redis
when instances run on several hosts (Kubernetes).

```yaml
store:
  backend: sqlite
  sqlite:
    path: .mcp-gateway/state.db   # relative to the config file
    busyTimeoutMs: 200            # 13.3: max wait for a lock held by another process (0–5000; was a fixed 5000)
```

`node:sqlite` is synchronous: while one operation waits for a lock held by another process the whole event loop
waits. 13.3 caps that wait at `busyTimeoutMs` (default 200 ms); past it the operation fails, `failureMode` applies and
the store breaker keeps further operations from waiting until the lock is gone.

Agent-token revocations (`features.agentIdentity`) live in this store (11.2) — see
[agent identity](guides/agent-identity.md#revocation-112).

The Redis client is built in (RESP2, pipelined, `AUTH` / `SELECT` / TLS); no extra dependency. Embedders can pass any
`StateStore` implementation: `new Gateway(config, { stateStore })`.

## Audit log

```yaml
audit:
  enabled: false
  path: mcp-gateway-audit.db   # relative to the working directory; parent dirs are created
  retentionDays: 30            # 0 = keep forever
```

Requires Node.js 22.5+ (`node:sqlite`); the Docker image ships Node 22. Stores request metadata only. Failed and
refused calls carry `decision` (refusal reason, or `upstream-error`) and `error_code` (13.1.3; older databases get the
columns on start).

Forward audit records to a SIEM with `audit.export` (syslog or webhooks) — see
[SIEM export](guides/policy-as-code.md#audit-export-to-a-siem).

## Security

```yaml
security:
  headers: true                # nosniff, X-Frame-Options, Referrer-Policy, COOP/CORP, CSP (default true)
  hsts: false                  # true or { maxAgeSeconds, includeSubDomains } — only behind HTTPS
  trustProxy: false            # Express "trust proxy": true, hop count, or addresses / CIDRs of your proxies
  ipAllowlist: ["10.0.0.0/8", "127.0.0.1", "::1"]   # only these clients (IPv4 / IPv6 / CIDR)
  allowedHosts: ["gateway.example.com", "*.internal.example.com"]   # Host header allowlist
  # dnsRebindingProtection: unset = on for a loopback-bound gateway without auth (10.2)
  maxBodyBytes: 10485760       # JSON request body limit (REST and /mcp), min 1024
  maxToolArgumentsBytes: 0     # limit for tools/call, prompts/get and completion arguments; 0 = none
  authLockout: false           # true, or { maxFailures: 10, windowSeconds: 300, lockoutSeconds: 900 }
  redactPatterns: []           # extra regexes masked in logs, request / audit log and API output
  exposeErrorDetails: false    # send messages / stacks of unexpected 500s to clients
```

Everything hot reloads.

| Key | Behaviour |
|---|---|
| `headers` | API responses get `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`; the dashboard gets a CSP that allows exactly its inline script (SHA-256 hash), same-origin `fetch` and inline styles. |
| `trustProxy` | decides `req.ip`, used by rate limits, lockout, the IP allowlist and logs. Leave `false` unless a proxy you control sets `X-Forwarded-For`. |
| `ipAllowlist` | other clients get `403`. `/api/v1/health/live` and `/health/ready` stay open for probes. |
| `allowedHosts` | requests with another `Host` get `403` (probes excepted). |
| `dnsRebindingProtection` | `Host` must be in `allowedHosts` (default: `localhost`, `127.0.0.1`, `[::1]` and the bind address), and `/mcp` accepts browser requests only from the same origin, loopback origins and origins listed in `mcp.allowedOrigins` / `cors.origins` (`*` ignored). Unset (default since 10.2): **on automatically when the gateway is bound to a loopback address with auth off**, off otherwise; set `true` / `false` to override. While on, CORS defaults to loopback origins (unless `cors.origins` is set) and state-changing requests (not GET / HEAD / OPTIONS) carrying a foreign `Origin` get `403`. |
| `maxBodyBytes` | larger bodies get `413` (REST) / `413` + JSON-RPC error (`/mcp`). |
| `maxToolArgumentsBytes` | REST: `413`; `/mcp`: JSON-RPC `-32602`. |
| `authLockout` | after `maxFailures` failed authentications (`401`) from one IP within `windowSeconds`, that IP gets `429` + `Retry-After` for `lockoutSeconds` on every authenticated route, including `/mcp`. A success resets the count. In-memory, per instance. Only active with an auth strategy. |
| `redactPatterns` | added to the built-in redaction (Bearer / Basic tokens, JWTs, OpenAI / Anthropic / GitHub / GitLab / Slack / AWS / Google keys, `password=` / `token=` / `api_key=` pairs, URL credentials, and values under secret-looking keys such as `authorization`, `token`, `password`). |
| `exposeErrorDetails` | off by default; `NODE_ENV=development` also turns it on. |

Upstream error messages are redacted before they are recorded, and `GET /servers` masks `env`, `headers`, URL
credentials / query values and secret-looking `args` (`--token x`, `--api-key=x`, token-shaped values).

### Security warnings

At startup the gateway logs warnings (and hints) for risky settings; `mcp-gateway validate` prints them and
`GET /api/v1/security` returns them. Warnings: auth disabled on a non-loopback bind (`auth-disabled-public-bind`),
local gateway without auth or DNS-rebinding protection (`dns-rebinding`), `/mcp` open to any origin
(`mcp-any-origin`), API keys expiring within 7 days (`api-keys-expiring`), `cors.origins: ["*"]` with auth
(`cors-wildcard`), `security.headers: false` (`headers-disabled`), `exposeErrorDetails: true` (`error-details`).
Hints: plain-text or short API keys (`plaintext-api-keys`, `short-api-keys`), JWT without issuer / audience or
`requireExp` (`jwt-no-issuer-audience`, `jwt-no-exp`), no `authLockout` (`no-auth-lockout`).

## Tool chains (4.2)

Declarative pipelines of tool calls that run inside the gateway — orchestrate several MCP servers and agents behind
one tool. Each step runs through the normal pipeline (scopes, policy, plugins, quotas, audit) as the calling client.

```yaml
chains:
  toolPrefix: chain_            # chains appear on /mcp as chain_<name>
  chains:
    - name: triage
      description: Search issues, summarise each with the agent, file a report
      inputSchema: { type: object, properties: { query: { type: string }, file: { type: boolean } } }
      timeoutMs: 60000
      steps:
        - id: hits
          tool: github/search_issues
          args: { q: "{{input.query}}" }
        - id: summaries              # fan-out: one call per item, 4 at a time
          forEach: steps.hits.structuredContent.items
          concurrency: 4
          tool: agent/summarise
          args: { text: "{{item.body}}" }
        - parallel:                  # independent steps at once
            - { id: web, tool: search/web, args: { q: "{{input.query}}" } }
            - { id: docs, tool: docs/search, args: { q: "{{input.query}}" }, continueOnError: true }
        - id: report
          when: input.file           # "!path" negates
          tool: github/create_issue
          args: { title: "Triage: {{input.query}}", body: "{{steps.summaries}}" }
      output: { summaries: "{{steps.summaries}}", web: "{{steps.web.text}}" }
```

Templates read `input.*`, `steps.<id>.*` (the step's MCP result plus `text` — the joined text blocks; `forEach` steps
hold an array) and `item` / `index`. A value that is exactly one `{{path}}` keeps its type.

## Costs and budgets (4.3)

Price every tool call — flat per call, and per LLM token when the upstream reports usage in the result's
`_meta.usage` (`{ model, inputTokens, outputTokens }`; OpenAI `prompt_tokens` / `completion_tokens` and Anthropic
`input_tokens` / `output_tokens` also work) — and alert or block when a budget is reached.

```yaml
costs:
  currency: USD
  tools:                          # first match wins ("server/tool" globs)
    - { match: "search/*", perCall: 0.002 }
  models:                         # per 1K tokens; globs and "*" allowed
    gpt-4o: { input: 0.005, output: 0.015 }
    "claude-*": { input: 0.003, output: 0.015 }
  budgets:
    - name: team-monthly          # everyone, pooled
      period: month               # UTC calendar day | month
      limit: 50
      alertAt: [0.5, 0.8, 1]      # fractions (default [0.8, 1]); each fires once per period
      webhook: https://hooks.example.com/budget   # POST { type: "budget.alert", budget, subject, threshold, spent, limit, … }
    - name: per-key-daily
      clients: ["key:*"]
      perClient: true             # one budget per client
      period: day
      limit: 2
      action: block               # refuse calls (-32013) until the period resets
    - name: acme
      tenants: [acme]             # per tenant
      period: month
      limit: 200
    - name: image-generations     # 15.3.0-canary.1: AI generation governance
      perTenant: true             # every acting tenant gets its own budget (no tenant: "tenant:(none)", pooled)
      tools: ["*/generate_*"]     # only these calls count, and only these calls are refused
      measure: calls              # count calls (also unpriced ones) instead of summing cost
      period: day
      limit: 20
      action: block
```

15.3.0-canary.1: `perTenant`, `tools` and `measure` are optional and additive — a budget without them behaves as in
4.3 (every call, cost). `perTenant` cannot be combined with `tenants`, `clients` or `perClient`. `GET /api/v1/costs`
lists each budget subject with its `measure`.

Spans carry `mcp.cost` and `gen_ai.usage.input_tokens` / `output_tokens`. Report: `GET /api/v1/costs`.

## Streaming and backpressure (4.4)

`POST /api/v1/tools/stream` takes the same body as `/tools/call` and answers with Server-Sent Events: `progress`
(`{ progress, total?, message? }`), `partial` (`{ text }` — the progress message as a result chunk), then `result`
(the `/tools/call` response body plus `status`) or `error`, and `end` (`{ coalesced }`). Closing the connection cancels
the upstream call.

```yaml
streaming:
  highWaterBytes: 65536        # above this many queued bytes, progress/partial events are coalesced (latest kept)
  maxBufferedBytes: 8388608    # a consumer that falls further behind is disconnected
servers:
  - id: search
    name: Search
    transport: streamable-http
    url: https://search.example/mcp
    maxConcurrency: 10
    maxQueue: 50               # load shedding: the 51st waiting call gets 503 + Retry-After (-32014 on /mcp)
```

## Schema v12 and v11 files (14.0)

Schema v12 is the runtime schema since 14.0.0. 14.x still reads v11 files, migrated in memory, and warns once per
v11 field (`kernel.modules`, `kernel.failurePolicy`, `features.genaiTelemetry`, `features.policyShadow`,
`features.postQuantumTls`) plus one startup notice — silence with `MCP_GATEWAY_SILENCE_DEPRECATIONS=all`. v11 files
are read until 15.0.0. Rewrite the file with `mcp-gateway config migrate --to v12 --in-place` (backup
`<file>.v11.bak`, undo with `mcp-gateway config rollback`); preview with `--dry-run` or `mcp-gateway config diff --to v12`.
See [the upgrade guide](migration/v13-to-v14.md), [docs/deprecations.md](deprecations.md) and
[docs/design/schema-v12.md](design/schema-v12.md).

## Load protection and fair scheduling (13.8)

`overload:` puts admission control in front of every tool call — `POST /api/v1/tools/call`, `/tools/stream` and the
MCP endpoint's POSTs — after authentication and the rate limit. It is off unless `enabled: true`; without it nothing
changes. Per-server `maxConcurrency` / `maxQueue` (above) protect one upstream; `overload` protects the gateway as a
whole and shares it fairly between tenants.

```yaml
overload:
  enabled: true
  concurrency:
    initial: 64            # calls running at once to start with
    min: 4
    max: 512
    adaptive: true         # follow latency: shrink x0.9 when a window is >tolerance x slower than usual, +1 when healthy and full
    tolerance: 1.5
    targetLatencyMs: 250   # optional hard ceiling: windows slower than this shrink the limit too
  queue:
    maxSize: 256           # requests waiting for a slot, all tenants together
    perTenant: 64          # optional cap per tenant
    timeoutMs: 1000        # longest wait before the request is shed
  fairness:
    defaultWeight: 1
    weights:               # tenant id -> share of capacity while the gateway is saturated
      acme: 3
  retryAfterSeconds: 1     # floor for Retry-After (the value grows with the queue ahead)
```

- **Shedding**: a request that finds the queue (or its tenant's share of it) full, or waits longer than
  `queue.timeoutMs`, gets **HTTP 503** with `Retry-After`. REST body: `{ error, message, reason, retryAfterSeconds }`
  (`reason`: `queue-full`, `tenant-queue-full`, `queue-timeout`); MCP: JSON-RPC error **-32030** with the same `data`.
- **Fair queue**: waiting requests are served by weighted fair queuing across tenants (a client without a tenant is
  its own flow), so a tenant that floods the gateway gets its weighted share and the others keep being served.
- **Metrics** (Prometheus, while enabled): `mcp_gateway_overload_limit`, `mcp_gateway_overload_inflight`,
  `mcp_gateway_overload_queue_depth{tenant}`, `mcp_gateway_overload_admitted_total`,
  `mcp_gateway_overload_shed_total{reason}`, `mcp_gateway_overload_queue_wait_ms{quantile}`.
- **Hot reload**: changing `overload` applies to the next request; queued requests keep waiting.

Per-stage latency is always recorded (a few array writes per call): `GET /api/v1/metrics?view=stages` (same access as `/api/v1/metrics`) returns
p50 / p95 / p99 / max per stage — `queue`, `auth`, `authz`, `policy`, `hooks`, `routing`, `cache`, `upstream`,
`finish`, `total` — plus the load-protection state, and Prometheus exports `mcp_gateway_stage_duration_ms{stage,quantile}`.
See [docs/perf/p99-analysis.md](perf/p99-analysis.md).

## Zero-trust upstream mTLS (4.5)

Present the gateway's X.509 identity to HTTPS and WSS upstreams and verify theirs by **SPIFFE ID** or hostname.
Works with SPIRE (`spiffe-helper` writing the SVID files) or any PKI; certificates are re-read and rotated without a
restart.

```yaml
mtls:
  identity:
    cert: /run/spire/svid.pem          # path (relative to the config file) or inline PEM
    key: /run/spire/svid_key.pem
    bundle: /run/spire/bundle.pem      # CAs trusted for upstream servers
  reloadIntervalSeconds: 60            # rotation check (0 = load once)
  expiryWarningHours: 24
  requireForAll: false                 # true: encrypted MCP upstreams require a loaded client identity
servers:
  - id: search
    name: Search
    transport: streamable-http
    url: https://search.internal:8443/mcp
    tls:
      spiffeId: spiffe://example.org/ns/tools/*   # required peer identity (globs)
      # ca: ./search-ca.pem      # per-server bundle
      # servername: search.internal
      # clientCert: false        # verify only, don't present the identity
```

A rotated certificate replaces the connection pool (new connections use it); a key that does not match its certificate
is rejected and the current identity kept. A hot reload of global mTLS settings prepares new remote sessions
before publishing the configuration.
Inspect the current state at `GET /api/v1/mtls`. Configure hybrid TLS and leaf policy with
[`features.pqTls`](guides/pq-tls.md).

