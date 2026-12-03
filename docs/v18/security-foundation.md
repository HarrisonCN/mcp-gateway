# Post-quantum security foundation

This development track starts from 17.1.2 on main at `dcb6a12cbaaac98b007c2676cd7eef4b725c9624`. Version 18.0
is a proposed release line. The package and config format for this round use 17.1.2 and schema v13.

## Architecture and status

| Status | Scope | Evidence or acceptance criterion |
| --- | --- | --- |
| Implemented | Shared TLS group registry and ML-DSA parameter registry | Config validation uses the same constants as transport and signatures. Each gateway owns its upstream TLS policy and pools. |
| Tested | Hybrid TLS and mTLS on configured Streamable HTTP, SSE and WebSocket MCP upstreams | Real TLS 1.3 on the three normal transports. Inspect the negotiated group before handing the socket to HTTP or WebSocket. Cover classical compatibility, TLS 1.2 refusal, invalid trust and identity, replica inheritance, per-instance policy and transactional reload. |
| Tested | ML-DSA provider and pinned verification | Test native and reference signature interoperability and three pinned ACVP key-generation cases. Verify document key ID, algorithm, subject, validity window and pinned key. Verify that keygen refuses existing files. |
| Experimental | Hybrid application identity, signed audit checkpoints and plugin signatures | Retain the opt-in experimental status and independent-review requirement. |
| Planned | Policy scope and certificate evidence across hops | Preserve Classic, Hybrid Preferred, Hybrid Required and PQC Native as distinct profile goals. Track scope precedence by connection owner, tenant, peer and operation. Add trusted ingress and egress evidence for federation, A2A, Redis, external APIs, edge and SDKs. |
| Planned | Key lifecycle and data protection | Add versioned, purpose-scoped trust and key status; capability-gated KMS audit; atomic rotation, revocation and overlap; then tenant-bound envelope encryption. |
| Planned | Multi-instance audit, Agent trust and diagnostics | Validate external checkpoints and rollback across instances. Extend the existing authorization path, tool binding, dashboard and telemetry with measured evidence. |
| Blocked | Stable release eligibility | Gates A–C need dedicated infrastructure and an independent reviewer. Additional provider, performance and ecosystem interoperability evidence is open. |

[Cryptographic inventory](../security/cryptographic-inventory.md) · [Threat model](../security/threat-model.md) ·
[TLS configuration and migration](../guides/pq-tls.md) · [Key management and identity](../guides/pq-identity.md) ·
[Release gates](../release-gates.md)

## Operational migration

Keep copies of current config and public key pins in the usual protected configuration system. Use the existing
v12-to-v13 config migration when needed. Review `features.pqTls.groups` and `classicalGroups` against the accepted
families, check TLS versions and CA roots on each matching upstream, then apply the selected policy.
Use health and the operator handshake status to verify each target. Roll back to a build that enforces an
equivalent required policy. Remove a mixed deployment from service when that policy cannot be verified.

The development branch exposes three existing upstream TLS modes. `off` leaves TLS negotiation to the runtime
and independently configured mTLS. `prefer` permits a recorded TLS 1.3 classical fallback. `require` demands
verified hybrid TLS on the selected network MCP upstreams. A transport policy is one component of a future
cross-gateway profile and has no effect on OAuth or per-call authorization.

## Next development rounds

1. Qualify TLS across independent client/server implementations. Carry the established reload protections to the
   remaining transports, using trusted evidence from each hop.
2. Add key schedule and trust-store state bound to tenant, signer, algorithm and purpose. Verify historical audit
   checkpoints using retained trust pins and external sequence anchors. Add provider capability contracts through
   the existing secrets entry points.
3. Extend authenticated transport evidence and bounded metrics to each hop. Run fixed-hardware mode comparisons,
   official SDK compatibility checks and the external validation gates before any stable version decision.

## Phase II: trust and transport evidence foundations

The upstream observer reports evidence for the current accepted socket, rather than treating an earlier successful
handshake as current evidence. The policy and trust components are staged separately from runtime integration.
See the [Phase II operations and assurance notes](security-trust-phase2.md).
