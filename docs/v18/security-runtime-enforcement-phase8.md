# Phase VIII.1: witnessed runtime authorization

Status: **experimental**, opt-in. A successful independent Witness V2 publication is not sufficient by itself to permit an operation. The Gateway also requires a fresh observation, an agreeing publication in the Authority's local durable state, a monotonically advancing replica floor, and an eligible configured identity record.

## Capability evidence

| Capability | Implementation / evidence | Boundary |
|---|---|---|
| Hybrid freshness observation | `src/security/trust-freshness.ts`; real TLS and hybrid verification in `test/runtime-trust-phase8.test.ts` | `sigilrail-trust-freshness:v1` binds nonce, Authority, Witness and signing key version, epoch, trust domain, store, policy digest, revision, receipt, snapshot and times. The policy digest describes Witness policy, not Gateway business authorization. |
| Authority release confirmation | `GET /v2/published`, read credential, checks existing durable evidence | Unlike the earlier `/v2/current`, this replica endpoint does not publish or advance the Authority state. Both services must agree. |
| Persistent replica floor | Protected SQLite, private per-Gateway path, prepared statements and transactional update | Up to four contiguous successors per refresh. Larger gaps are verified over multiple refreshes, while authorization stays disabled. Trusted POSIX local storage, not Windows, shared storage or consensus. |
| Runtime integrated | Direct REST tool invocation and MCP tool RPC through the HTTP endpoint, including existing sessions; checks before local response, routing completion and each upstream dispatch | Requires the existing authorization path plus an authenticated API-key binding. Internal, delegated, replay and inbound peer tool calls through this invoker fail closed when enabled; outbound federation fallback and the invoker cache are bypassed. |
| Independent qualification | Not performed | No production assurance claim. No new FIPS 140-3 certification or PQ TLS claim. |

Not implemented here: per-request cryptographic proof of possession, KMS/HSM qualification, identity/key rotation workflows beyond Phase VII, WebSocket/stdin/A2A/Edge authorization, downstream reverse-request or already dispatched operation cancellation, signed online Audit V2, external archival checks, quorum and remote service admission. The gateway's existing audit and telemetry are not an independently witnessed audit trail.

## Deploy and operate

1. Set up separate Phase VII Authority and Witness services, using separate trust and storage boundaries. Publish the bootstrap receipt via the operator path. Obtain and verify its V2 revision and the SHA-256 digest of the canonical Witness **receipt** through an independent operator channel. Do not copy the V1 terminal receipt hash into the runtime pin. Neither Replica credential can write Trust Store transitions.
2. On each host, provision a private directory owned by the Gateway operator (mode 0700), one private settings JSON (0600), and dedicated read credentials for the two TLS endpoints. The Gateway settings document has fields `roots` (the Phase VII Witness roots), `authority` and `witness` (each `{port,caFile,tokenFile}` with absolute pinned-cert and private token paths), `floorDb` (absolute file in the private directory), `initialPin` (`{revision,receiptDigest}`), `maxAgeMs` (3000–10000), and `bindings`. A binding is `{client,tenant,subject,keyId,keyVersion}`, where `client` is the actual API-key principal such as `key:reporter`. `tenant: null` is valid only for a request without a resolved tenant. Use a distinct Gateway identity binding per client and resolved tenant; the corresponding witnessed record must have purpose `agent-identity`.
3. Bootstrap once: `sigilrail pq trust init-runtime /private/replica/settings.json --json`. Keep the initial pin and replica floor separate from Authority and Witness backups. Enable `runtimeTrust: {settingsFile: /private/replica/settings.json}` in an API-key authenticated Gateway. The setting is restart-only: config reload cannot enable, remove or change it. Absence of the setting leaves existing deployments unchanged. A missing floor fails Gateway startup; an unreachable service leaves the Gateway live but blocks protected tool calls.
4. Scrape `mcp_gateway_runtime_trust_fresh` and `mcp_gateway_runtime_trust_revision`. These are freshness diagnostics, not indicators that a particular key or tool is authorized. Runtime refusals use bounded decision codes in existing telemetry. Historical signed material is never served as fresh solely because its signature validates.

The client uses one background reconciliation at a time, two independently pinned TLS peers, capped retries, a conservative elapsed-time lease and a 1 s clock-divergence tolerance. On a completed failed refresh it immediately drops the lease; while an earlier refresh is still pending the prior lease cannot outlive its original deadline. A newer active or revoked status can affect new dispatches once observed; it cannot undo upstream side effects or guarantee instantaneous distributed revocation. A short proof-of-freshness lease does not prove that the services have never both been restored. Joint rollback of all service and replica state remains possible when no independently retained checkpoint survives. Do not delete the replica floor to restore service. Verify against independent evidence before authorizing a replacement floor or a new epoch.

## Verify

`node node_modules/vitest/vitest.mjs run test/runtime-trust-phase8.test.ts test/independent-witness-phase7.test.ts test/witness-recovery-phase7.test.ts`

Gate A still requires a genuine uninterrupted 72-hour qualified run. Gate B still requires the fixed-hardware comparison; Gate C still requires independent third-party review. Short local runs and green CI are not substitutes.


### Restart-safe catch-up

When the current Authority publication and witnessed head agree on a revision newer than the protected replica floor, the Gateway suspends authorization and checks up to four successor transitions using the existing authenticated history endpoint. It commits the newest validated revision and receipt digest atomically, retaining the prior authorization observation. A process restart resumes from this durable cursor. The cursor is not an authorization lease: even after reaching the same revision, a later refresh must obtain a new nonce-bound Witness observation and match the current Authority head before restoring authorization.

If a history page is missing, mismatched, or unreadable, or either service is unavailable, the replica stays fail-closed and retries with the existing backoff. Do not clear the floor. Restoring both authoritative/witnessed history and every independent pin to the same old state is outside the protected local POSIX deployment boundary. The existing historical capacity limits and independently provisioned bootstrap remain unchanged.
