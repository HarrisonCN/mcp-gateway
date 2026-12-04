# Cryptographic inventory

Baseline inspected on 2026-12-03 was MCP Gateway 17.1.2 at `dcb6a12cbaaac98b007c2676cd7eef4b725c9624`.
The entries below cover the gateway, edge runtime, maintained SDKs and release trust paths at that revision, with the
post-quantum foundation changes called out where they apply. Risk rates the consequences of failure or compromise.
P0 covers active enforcement gaps and long-lived confidential traffic. P1 covers the next migration steps. P2 covers
assets that primarily need retention, entropy or isolation controls.

## Transport and trust boundaries

| Path and source | Assets and lifetime | Classical and quantum exposure | Risk / priority | Current handling and migration |
| --- | --- | --- | --- | --- |
| Client, browser or SDK → Node gateway, `src/gateway/index.ts`, Dockerfile, Helm and deployment examples | User credentials, session IDs, prompts and results. Session lifetime for credentials and application-defined retention for content. | A reverse proxy controls the TLS protocol, groups, PKI and tickets. Recorded classical handshakes threaten long-lived content. The HTTP backend leg is a separate boundary. | High / P0 | Inbound evidence is Unknown to the gateway. Require independently verified proxy settings and a protected backend hop. |
| Gateway → MCP server, `src/transport/{streamable-http,sse,websocket,stdio}.ts`, `src/security/{mtls,pq-transport}.ts` | TLS traffic keys per connection, upstream token or client PEM until rotation, and per-call tool content. | Default runtime groups can vary. Classical ECDHE and RSA, ECDSA or EdDSA PKI yield different future confidentiality and authentication risks. | High / P0 | The configured PQ policy verifies fresh TLS 1.3 key agreement using OpenSSL. The approved hybrid groups combine X25519 or NIST ECDHE with ML-KEM. CA, hostname or SPIFFE and leaf policy are verified separately. Local stdio uses process isolation. |
| Gateway → gateway, `src/gateway/federation.ts`, `src/gateway/control-plane.ts`, `src/features/{privacy,regions}.ts` | Federation HMAC secret, peer bearer tokens, control-plane bundles and heartbeats. Peer trust persists until operator rotation. | Shared-secret compromise affects peers that trust it. Default fetch TLS has no gateway PQ group enforcement. | High / P1 | Preserve HMAC-SHA-256 and TLS. Establish per-peer identity, replay evidence and key revocation before applying a shared transport policy. |
| A2A, REST adapter, metrics and external API, `src/bridges/a2a.ts`, `src/features/{a2a-federation,api-upstreams,multimodal}.ts`, `src/observability/{tracing,telemetry}.ts`, `src/monitor/siem.ts` | Bearer and service credentials; tool outputs, telemetry, audit events and context data. Retention is peer-specific. | HTTP and TLS options vary by integration. Unverified egress may leave the configured trust boundary. | High / P1 | The MCP upstream policy has no evidence for these paths. Enumerate peer origin, redirect, trust roots and runtime TLS evidence per integration. |
| Gateway → Redis or other persistence, `src/state/{redis,sqlite,eventlog,shared}.ts`, `src/monitor/audit.ts` | Redis credentials, sessions, revocation and rate-limit state, logs, cache and durable task data. Retention follows each store or feature. | `redis://` is plaintext, `rediss://` uses Node TLS. SQLite and event logs inherit filesystem protection. Recorded classical TLS threatens retained secrets and content. Store compromise can change authorization state. | High / P0 | Redis TLS and service ACLs at deployment. Map enforced per-peer TLS, key wrapping and authenticated storage separately. |
| Edge runtime and SDKs, `src/edge/{index,sync,adapters}.ts`, `src/gateway/edge-control.ts`, `clients/` | Enrollment bearer, tool descriptors, cache/outbox data, usage and sync state. Depends on edge and client retention. | Edge and platform HTTPS settings belong to the host runtime. JS/TS, Python, Kotlin, Go and Swift packages use their platform transport. | High / P1 | Use accepted TLS policy at each edge and platform. Establish negotiated-group evidence per runtime before compatibility claims. |

## Cryptographic primitives, credentials and storage

| Asset and source | Algorithm and lifetime | Quantum and operational exposure | Risk / priority | Migration or mitigation |
| --- | --- | --- | --- | --- |
| JWT and external OIDC/OAuth, `src/auth/{middleware,oauth}.ts`, `src/features/identity.ts` | Root `jose` implements HS256/384/512, RSA PKCS#1 v1.5 and RSA-PSS, ECDSA and EdDSA for JWT. Operator selects allowed algorithms. OAuth verifies resource-bound JWTs or introspects opaque tokens. OIDC uses SHA-256 PKCE, random verifier/state and JWKS. Token/JWKS caches have bounded validity. | RSA, ECDSA and EdDSA signatures are vulnerable to a sufficiently capable quantum computer. Bearer theft and issuer, audience or algorithm confusion already matter. | High / P1 | Preserve JOSE and MCP OAuth interoperability. Document issuers, audiences, TTL and JWKS transport. Application identity remains separate. |
| API keys, portal keys and enrollment tokens, `src/auth/middleware.ts`, `src/config/loader.ts`, `src/cli.ts`, `src/portal/index.ts`, `src/edge/index.ts`, `src/gateway/edge-control.ts`, `src/features/offline.ts` | Node CSPRNG and SHA-256 fingerprints/digests with constant-time compare for Node key auth. Edge hashes with Web Crypto. Retain until expiration, rotation or revocation. | Reduced generic search margin, especially when operator-provided tokens have low entropy. Digests alone cannot stop replay of a stolen bearer. | High / P1 | Use high-entropy generated credentials and keep digest verification. Prefer audience-bound short-lived credentials where supported. |
| Delegation, federation, multimodal access, redaction and telemetry, `src/features/{agent-identity,multimodal,dlp}.ts`, `src/gateway/federation.ts`, `src/observability/telemetry.ts` | HMAC-SHA-256 authenticates application assertions or pseudonymizes identifiers. Federation also hashes the body. Deployment keys last until rotated. | HMAC stays usable with sufficient key entropy. Shared secrets, replay, truncated pseudonyms and cross-purpose reuse dominate current risk. | High / P1 | Terminate replay windows with an atomic check where required. Use independent keys by purpose, tenant and peer where appropriate. |
| Gateway hybrid documents and PQ audit, `src/security/{algorithms,pq,pq-documents}.ts`, `src/features/pq-identity.ts` | Ed25519 and ML-DSA-44/65/87. ML-DSA-65 default. Disk PKCS#8 PEM and 32-byte ML-DSA seed. Signed identity and manifest have time bounds. SHA-256 chain and hybrid checkpoints are retained according to operator policy. | Local file disclosure compromises both signing keys. A self-issued document proves possession only when a verifier already trusts the two public keys and identity. A hash chain alone cannot prove that the latest entries are present. | High / P0 | Native provider qualification per parameter set, explicit native-only option, pinned verification, canonical encodings and signed key IDs. Plan versioned trust, external checkpoint anchors and non-exportable signing. |
| Plugins, WASM and GitOps, `src/plugins/{trust,index,wasm}.ts`, `src/config/gitops.ts`, `src/features/{tool-registry,edge-runtime,confidential}.ts` | SHA-256 digests, Ed25519 release and approval signatures, optional ML-DSA artifact signature, and configured attestation or manifest keys. Trust can outlive the artifact's deployment. | Classical signatures need a transition for long-term assurance. Plugin key compromise, packaging substitutions and excessive runtime permissions are current risks. | High / P1 | Require signatures before loading verified bytes. Use separate trust policies for GitOps, plugins, attestations and the tool registry. Add a migration format before expanding PQ signatures. |
| Container, npm, SDK and GitHub release, `.github/workflows/{release,docker,clients-publish,ci}.yml`, `scripts/release-gate.mjs` | Sigstore/Cosign digest binding, GitHub OIDC provenance, SBOMs, checksums, registry TLS and package-lock integrity. Artifacts may be retained for years. | Signing and identity rely on external PKI. Credentials or build-runner compromise are current risks. | High / P1 | Keep Sigstore, package provenance and required Actions checks. Add independent PQ signatures only where verifiable. |
| Secret retrieval and cloud decryption, `src/secrets/index.ts` | Vault KV v2 token/AppRole, AWS KMS Decrypt using AWS SigV4 HMAC-SHA-256, Google Cloud KMS decrypt with OAuth bearer, and env/file sources. Retrieved plaintext exists in process while in use or cached. | Cloud/HSM TLS and key algorithm depend on provider. Secret retrieval creates no signing or encapsulation capability. | High / P0 | Limit credential injection to the final authorized target. Verify supported algorithms and export properties in a future capability adapter. |
| Edge outbox, `src/features/edge-autonomy.ts` | AES-256-GCM, random 12-byte IV, local 32-byte key and authenticated tag. Disk records remain until delivered, expired or removed. | AES-256 remains appropriate. Readable disk key, nonce lifecycle and mixed-purpose storage matter today. | High / P1 | Preserve AEAD. Bind tenant, purpose and record version in a future envelope format and use external key wrapping. |
| Config/metadata, schema and cache identifiers, `src/config/gitops.ts`, `src/gateway/{cache,config-etag,final-call}.ts`, `src/mcp/{endpoint,llm-schemas}.ts`, `src/policy/{json-schema,tool-descriptions}.ts`, `src/features/{compliance-reports,config-assistant,cost-advisor,data-lineage,k8s,regions,time-travel}.ts`, `src/orchestration/durable-tasks.ts`, `src/security/headers.ts` | SHA-256 is used for canonical integrity comparison, ETags, tool/schema fingerprints, idempotency/keyed-cache selection inputs, CSP and diagnostics. Some identifiers are truncated. Retention depends on cache, config or log. | A digest is public data. Low-entropy arguments can be guessed and short IDs collide sooner. A fingerprint alone confers no trust. | Medium / P2 | Maintain SHA-256 where the threat model fits. Scope identifiers to their tenant/generation and protect sensitive payloads independently. |
| Randomness and protocol IDs, `src/cli.ts`, `src/mcp/endpoint.ts`, `src/bridges/a2a.ts`, `src/middleware/request-id.ts`, `src/monitor/index.ts`, `src/observability/tracing.ts`, `src/features/{a2a-federation,approval-flows,confidential,debug-sessions,genai-otel,identity,multimodal,offline,privacy,task-graphs}.ts`, `src/{orchestration/durable-tasks,policy/approvals,edge/sync}.ts` | Node `randomBytes` and `randomUUID` supply credentials, challenges, sampling and correlation IDs. Edge sync's timestamp/random fallback is a correlation id. | Predictable IDs must never become authenticators. Random 96-bit AEAD nonces need volume and key-lifetime limits. | Medium / P2 | Keep native CSPRNGs on security operations. Review entropy and collision budgets before adopting new providers or shortening IDs. |

ChaCha20-Poly1305, HKDF and other TLS ciphers and key derivation run inside the TLS library when negotiated. No
standalone application HKDF, JWE or ML-KEM API was identified in the inspected gateway source. RSA-PSS, RSA-PKCS,
ECDSA, ECDHE, X25519, Ed25519 and ML-DSA are used only in the roles shown above. Key generation, parsing, TLS and
certificate verification currently rely on Node Crypto/OpenSSL or Web Crypto on edge, with the documented JS fallback.

## Dependency and standards evidence

| Component | Pinned baseline and scope | Validation |
| --- | --- | --- |
| Node.js / OpenSSL | Gateway requires Node 24+. The cloud run used Node 24.22.3 with bundled OpenSSL 3.5.9. The shell OpenSSL 3.5.7 generated test certificate chains. Docker uses the moving official Node 24 Alpine base. | Hybrid TLS 1.3 loopback and native ML-DSA interop are measured on the bundled provider. Record image digests and runtime versions in external matrices. |
| `@noble/post-quantum` | 0.7.1 MIT; `@noble/{curves,hashes,ciphers}` 2.4.0 MIT in the lockfile. Reference interop uses transient self-test keys. | Maintainer reports self-review and ACVP test coverage. Independent audit and constant-time guarantees remain open. |
| `jose`, `undici`, `ws` | `jose` 5.10.0, `undici` 6.29.1, `ws` 8.23.0, MIT. The dev MCP SDK also locks a separate `jose` 6.2.12. | `npm ci` with lockfile v3, `npm audit --audit-level=high`, Trivy and SBOM jobs. The baseline npm audit reported zero findings on 2026-12-03. |
| FIPS 203 and RFC 10024 | ML-KEM as part of OpenSSL hybrid TLS. | TLS handshake evidence with the gateway's Node provider. Cross-library interop and full KEM ACVP suites remain pending. [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) · [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html) |
| FIPS 204 | ML-DSA-44/65/87 via qualified Node Crypto or documented experimental fallback. | Per-parameter-set cross-implementation signing plus three public NIST ACVP key-generation vectors. FIPS 204 planning notes list minor errata. [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) · [ACVP source](https://github.com/usnistgov/ACVP-Server/blob/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-keyGen-FIPS204/internalProjection.json) |
| FIPS 205 | SLH-DSA | Planned for offline signing. [FIPS 205](https://csrc.nist.gov/pubs/fips/205/final) |

The inventory documents algorithms and test evidence for the gateway. FIPS 140-3 would require a validated
cryptographic module in its approved configuration and separate applicable compliance evidence.

The 2026-12-03 standards check included the FIPS 203 and 204 planning-note errata, RFC 10024 and the OpenSSL
3.5 release timeline. OpenSSL 3.5.10 was published on 2026-12-01. Gateway deployments should verify the
advisory coverage of the exact Node or container build they run. [OpenSSL 3.5 release notes](https://openssl-library.org/news/openssl-3.5-notes/)

To refresh the inventory, review crypto imports and egress call sites, enumerate exact direct and transitive
versions with `npm ls --all --json` and record provider versions from the runtime that performed the tests. Review
the deploy manifests and the external service trust configuration alongside source. Recheck standards and provider
advisories at each security milestone.

```bash
rg -n 'node:crypto|from .crypto|crypto\.subtle|createCipheriv|createHmac|randomBytes|randomUUID|jwtVerify' src clients
rg -n 'tlsConnect|node:tls|new WebSocket|\bfetch\(|createRemoteJWKSet|requirePostQuantum|cosign' src clients .github
```

## Runtime upstream policy (Phase III)

The optional `features.pqTls.runtimePolicy` binds the allowed TLS groups and peer identity to the registered
MCP upstream and transport. A stricter applicable rule never widens the legacy group's allowlist. Plaintext,
unknown negotiation evidence, and conflicts cannot satisfy a configured runtime policy. OpenSSL is the only
provider at this connection boundary. This does not claim independent trust for Redis, ingress, Federation,
A2A or any scope not enforced by this adapter. See [runtime coverage](../v18/security-runtime-phase3.md).

## Local durable trust witness (Phase IV.1)

The bounded SQLite public trust history uses SHA-256 snapshot pins and separately pinned Ed25519 witness receipts.
The witness key and current receipt pin must come from outside the DB's recovery boundary. This local offline path
adds no operational gateway signer or distributed revocation and does not claim PQ authentication of the witness.
See [operator requirements and limits](../v18/security-trust-phase4.md).

[Phase V hardening](../v18/security-fabric-phase5.md) authenticates the canonical bytes stored in each revision.
Receipt v1 and its signature context are unchanged; they still do not provide network freshness.

Phase VII adds two application contexts, `sigilrail-trust-authority-candidate:v2` (Ed25519) and `sigilrail-trust-witness-receipt:v2` (Ed25519 and native ML-DSA-65). SHA-256 binds roots, snapshots, requests and predecessors. [Phase VII security boundaries](../v18/security-distributed-trust-phase7.md)

Phase VIII.1 adds the hybrid `sigilrail-trust-freshness:v1` application context, a bounded nonce lease and a SHA-256 receipt/revision floor. [Phase VIII.1 security boundaries](../v18/security-runtime-enforcement-phase8.md)

R1.2 uses native Ed25519 plus ML-DSA-65 for `sigilrail-workload-connect-proof:v1` under the separate witnessed `workload-identity` purpose. This is application authentication, not a TLS key exchange. See [R1.2 proof scope](../architecture/universal-runtime-r1-2.md).
