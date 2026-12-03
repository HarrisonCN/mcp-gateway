# Phase II: trust and transport evidence

This iteration is based on the SigilRail rename on main and the merged PQ foundation from PR #288.
It does not change schema v13, the default security settings, the npm package name, or any release gate.

| Status | Control | Trust boundary and limitation |
| --- | --- | --- |
| Tested | Crypto policy resolver | Accepts server-resolved scope from its caller, exact IDs only. Applicable rules intersect allowlists and may only tighten requirements. Conflicts and unqualified PQC Native are rejected. The stable fingerprint identifies the resolved snapshot, not an external attestation. Not yet wired as a universal runtime enforcement layer. |
| Tested | Versioned public trust store | Independently bootstrapped pins, purpose/tenant/domain/signer/version scope, monotonic in-process compare-and-swap, forward-only status transitions and retained history. Not a private-key store or a cross-process provider. Independent revision or content pins must be kept outside the log and trust file. |
| Tested, experimental | Offline v2 checkpoint verification | Verifies signed scope, sequence/head, algorithm, key reference, previous checkpoint digest, and time bounds. Retired keys require an independent witness; revoked/compromised keys are rejected even for historical verification in this iteration. Detects missing or mismatched independently witnessed checkpoints. Does not verify underlying call records or claim log completeness. |
| Tested | Live upstream observation | Direct runtime evidence for managed MCP HTTPS/WSS; bound to socket, upstream, TLS options and current identity revision. Not inbound or downstream evidence. No claim of mutual authentication when peer acceptance is unknown. |
| Planned | Durable and distributed trust providers | Durable witnessed revisions, replica freshness, multi-process activation and revocation, provider-bound private keys and live v2 audit writing remain separate work. |
| Planned | Cross-path enforcement and tenant encryption | Redis TLS, Federation, A2A, ingress, edge, external APIs, and tenant data envelopes retain their existing guarantees; no new PQ compatibility claim. |
| Blocked | Stable release | Dedicated 72-hour soak, fixed-hardware baseline, and independent external review remain open. No new performance numbers or FIPS certification are claimed. |

## Offline checkpoint validation

Run the `pq audit verify` subcommand with a JSON array of v2 checkpoint objects, `--trust` and
`--trust-sha256`, and the expected `--stream`, `--instance`, `--domain`, and `--subject`. Omit
`--tenant` only for an explicitly instance-wide stream. Both trust and optional anchors require an
out-of-band SHA-256 pin; computing that pin from the same untrusted bundle establishes no trust.
Use `--anchors` with `--anchors-sha256`, `--native` to require native ML-DSA, or `--json` for machine output.
Input is bounded and metadata is not accepted from request headers.

A trust snapshot is a public-only object with `format: 1`, a positive `revision`, and `keys`. Each pin
contains domain, subject, purpose, tenant (or null), keyId, keyVersion, publicKey, validFrom, validUntil,
status, statusChangedAt, issuer, source and policyVersion. Times are Unix milliseconds. The hybrid public key
uses the existing .pub.json format. Pin and store the newest accepted snapshot separately from the checked artifacts.

An anchor list contains independently recorded `sequence`, `digest` and `observedAt` entries. The digest covers
the canonical v2 checkpoint envelope, including its hybrid signature. The old audit writer is unchanged; do not
rename v1 records or rely on their unsigned outer fields as v2 evidence. The v2 chain starts with a null previous
digest. Its verifier reports the last authenticated checkpoint and the last independently anchored one; the
absence of additional call data or later checkpoints remains unknown. External append-only witnesses and migration
records are prerequisites for claiming more.

Routing a trusted policy snapshot into actual connection creation, then adding a durable public pin provider and
transactional provider-side key activation, are the next implementation steps.

The [Phase III runtime notes](security-runtime-phase3.md) track policy integration into actual managed upstream
connections, not into request-scoped tenancy or the distributed control plane.

[Phase IV.1](security-trust-phase4.md) adds a bounded SQLite trust history whose current state must match an independently
pinned signed receipt. The old file-based verification path is unchanged.
