# Phase III: runtime cryptographic enforcement

## Integrated: managed MCP upstream connections

`features.pqTls.runtimePolicy` is an opt-in connection policy for Streamable HTTP, SSE and WebSocket
upstreams. Sigilrail resolves exact `upstream` and `transport` selectors from the registered server and passes
the resulting policy to the outbound TLS connector. It does not derive scope from an HTTP header, MCP request,
or caller's asserted tenant. A rule for a primary is inherited by replicas; replica rules can further restrict it.
Stdio has no TLS socket and is outside this feature.

Example for schema v13:

```yaml
version: 13
host: 127.0.0.1
security:
  dnsRebindingProtection: true
features:
  pqTls:
    mode: 'off'
    runtimePolicy:
      layers:
        - id: remote-default
          version: 1
          profile: hybrid-required
          allowedTlsGroups: [X25519MLKEM768]
        - id: finance-certificate
          version: 1
          selector:
            upstream: finance
          allowedPeerIdentities: [finance.example.test]
          minRsaBits: 3072
servers: []
```

Set `mode: 'off'` to disable the legacy PQ selector **without** disabling runtime policy. If legacy
`prefer` or `require` also applies, it acts as a floor; the legacy mode and allowlist cannot be weakened by a
runtime layer. Leaf restrictions still apply. The adapter verifies peers using the configured CA plus hostname or
SPIFFE policy, then enforces any exact peer allowlist. It requires TLS 1.3 and a known approved group before handing
the socket to MCP. Runtime `classic` restricts the connection to classical groups; `hybrid-preferred` offers
qualified approved hybrid groups before explicitly approved classical alternatives; `hybrid-required` cannot
fall back. The default leaf policy requires Node 24.9+ for the certificate signature API. `pqc-native` and
tenant-, operation-, or request-scoped policies are not accepted by this adapter.

Policy changes stage new transport sessions using the existing transactional reload. An existing connected upstream
that cannot pass candidate policy causes rejection of the reload; the prior generation keeps serving. New managed
pools are partitioned by gateway, upstream, origin, credentials/TLS options and effective transport policy. Previously
pinned calls retain their prior generation. This is not an emergency revocation mechanism.

The operator route `GET /api/v1/admin/pq-tls` separates local configuration from live observations; a policy
fingerprint labels the effective snapshot and is not an authorization token. On opt-in runtime policy, this route's
legacy A/B test probe is disabled because its comparisons would not prove the configured connection policy.
Live evidence is per socket and upstream; the latest operator observation never authorizes other sockets.
Independently witnessed signing time, durable trust, and request-level revocation are not yet integrated.

## Integration matrix

| Area | State | Boundary |
|---|---|---|
| Connection policy | Runtime Integrated | Registered network MCP channels; policy checked on TLS connection creation, before application data. |
| Runtime scopes | Runtime Integrated | Global, exact upstream and exact transport only. No tenant/client/operation-level enforcement is claimed. |
| TLS policy reload | Integration Verified | Existing sessions staged; failed policy update retains previous generation. |
| Provider | Runtime Integrated | Node/OpenSSL capabilities only. No cloud KMS or HSM qualification. |
| Trust Store | Unit Tested | Phase II in-memory scoped CAS only. A durable provider needs an independent revision **and** digest, not a local revision number alone. |
| Distributed trust/keys | Planned | No revocation propagation, authenticated node admission or transactional key rotation. |
| Audit v2 and anchors | Experimental | Offline checkpoint verification exists; live writer, migration and external witness persistence are not yet integrated. |
| Other transport/data | Planned | Redis, federation, ingress, A2A, external services and tenant encryption retain existing coverage. |
| Production validation | Blocked | Dedicated 72-hour hardware soak, equivalent fixed-hardware measurements and independent external review remain open. |

[Phase IV.1](security-trust-phase4.md) adds an optional local witnessed database for offline trust and audit verification;
it does not alter this runtime connector's trust sources.
