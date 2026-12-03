# Post-quantum TLS for MCP upstreams

The Node gateway can offer hybrid key exchange on its connections to remote MCP servers over Streamable HTTP,
legacy SSE, and WebSocket. The default hybrid group is `X25519MLKEM768`. It combines X25519 with ML-KEM-768
inside OpenSSL's TLS 1.3 handshake, reducing the risk that recorded traffic can be decrypted by a future quantum
computer. The mode controls key agreement. The peer certificate and the gateway's client certificate, if used,
are authenticated independently through the configured PKI. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html)
and [NIST FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) define the group and the KEM.

```yaml
version: 13
features:
  pqTls:
    mode: prefer
    groups: [X25519MLKEM768]
    classicalGroups: [X25519, P-256]
    servers: ["search*"]
    certificatePolicy:
      minRsaBits: 3072
      maxValidityDays: 398
      rejectSha1: true
```

| Mode | Behavior for matching server IDs |
| --- | --- |
| `off` or section omitted | Use the runtime TLS defaults. Existing mTLS and SPIFFE configuration still applies. Default group selection can vary by OpenSSL build. |
| `prefer` | On HTTPS and WSS, require TLS 1.3 and offer approved hybrid groups followed by the configured classical groups. A verified classical handshake is an allowed fallback and is logged. A missing group observation is shown as `Unknown`. |
| `require` | Allow only approved hybrid groups on a fresh and authenticated TLS 1.3 connection. Reject plaintext remote URLs, incompatible groups, unavailable groups, failed certificate policies, and missing negotiation evidence before sending application data. |

A selector matching the primary also applies to its replicas. Use `stdio` process isolation for local children. For
Node builds with hybrid groups, use OpenSSL with the selected group enabled. The active `rejectSha1` check needs
Node's `X509Certificate.signatureAlgorithm` API (Node 24.9+). Upgrade to a current patched Node 24 build before
enabling PQ TLS. Configuration accepts the three RFC 10024 hybrid groups. OpenSSL capability and peer interoperability
are checked separately. [Node crypto API](https://nodejs.org/docs/latest-v24.x/api/crypto.html#x509signaturealgorithm)

## Peer certificates and connection lifecycle

A connection first authenticates the peer through the runtime or configured CA bundle and verifies its hostname or
configured SPIFFE URI. The active leaf policy then checks the key type, RSA size when relevant, validity dates,
maximum lifetime if configured, and the reported certificate signature algorithm. OpenSSL also validates chain
signatures and server certificate purpose. Pin a private CA or SPIFFE identity using the existing
[upstream mTLS configuration](../configuration.md#zero-trust-upstream-mtls-45). `mtls.requireForAll` requires
a loaded client identity for encrypted MCP upstreams. The upstream server controls whether it requires a client
certificate and must enforce that requirement on its side.

Managed TLS pools are isolated by gateway instance, upstream id, origin, and policy. Established connections can
be reused. TLS session resumption is disabled on new managed connections. Managed HTTP requests reject redirects,
including the initial legacy SSE request. Point the configured URL to the final endpoint. A hot reload of PQ TLS
or global mTLS settings prepares new remote sessions before publishing the policy. If an existing connected
upstream cannot satisfy the candidate policy, the reload rejects it and retains the last committed policy and
sessions. Calls that started before a successful reload finish with their pinned policy. Periodic mTLS file
rotation refreshes TLS material for new connections. Reconnect long-lived WebSockets when an immediate
certificate rollover is required.

## Operator evidence

- `GET /api/v1/admin/pq-tls` returns the configured mode, locally supported groups, the offered list, and the latest
  currently usable observed application connection per matching TLS upstream. Evidence expires at the earlier of five minutes or certificate expiry and is invalidated on socket close or identity rotation. When unavailable it is Unknown; a probe is separate and does not replace live evidence. A `Verified` connection includes the actual protocol,
  group, key-exchange family and leaf certificate metadata. `Failed` reports a handshake or policy refusal.
- `POST /api/v1/admin/pq-tls/probe` accepts `{ "server": "search" }` or probes the matching upstreams sequentially
  when given an empty object. It makes fresh connections using the same CA, peer name or SPIFFE ID and optional
  client identity. It sends no MCP request or HTTP authorization header. `pq: true` requires the approved hybrid
  group, authenticated certificate and applicable leaf policy. The classical comparison is diagnostic.
- The gateway's inbound listener is HTTP. At a TLS-terminating reverse proxy, obtain negotiation evidence from
  that proxy and protect the proxy-to-gateway leg independently. The gateway has no inbound TLS group evidence
  and treats it as `Unknown`. Forwarded client headers are outside the negotiation trust boundary.
- The upstream policy covers the core MCP channels. Federation, A2A, REST API adapters, JWKS and KMS endpoints,
  Redis, telemetry and edge hosting have separate connections. See the [cryptographic inventory](../security/cryptographic-inventory.md)
  for their coverage.

## Runtime upstream policy

For the optional `features.pqTls.runtimePolicy` layer, see the
[Phase III runtime guide](../v18/security-runtime-phase3.md). It covers configured network MCP upstreams only;
the diagnostics do not assert tenant-specific enforcement or protection of externally terminated ingress.
