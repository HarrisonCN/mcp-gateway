# Post-quantum identity (experimental)

Gateway identity documents, tool manifests and audit checkpoints use separate Ed25519 and ML-DSA signatures.
Both signatures must verify. This application format is separate from X.509, MCP OAuth, JWT and TLS key
agreement. A self-issued identity requires an independently provisioned trust pin.

## Provider and key files

The gateway supports ML-DSA-44, ML-DSA-65 and ML-DSA-87, with ML-DSA-65 as the key-generation default. It qualifies
Node Crypto separately for each parameter set using generated and imported keys and bidirectional verification
against the pinned reference library. Where the self-test succeeds, Node performs key generation, key import,
signing and verification for that parameter set. The compatibility setting `auto` reports an experimental
`@noble/post-quantum` 0.7.1 fallback when native support is unavailable. Select `native` to require a qualified
native provider for this identity's signing and verification operations. The fallback library is pure JavaScript.
Its maintainers describe their testing and limitations. [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) ·
[@noble/post-quantum 0.7.1](https://github.com/paulmillr/noble-post-quantum/tree/0.7.1)

```bash
mcp-gateway pq info --json
mcp-gateway pq keygen -o keys/gateway --native --json
```

Create the destination directory with restricted access before key generation. The private `.hybrid.json` file
is created with mode 0600 on Unix and contains an Ed25519 PKCS#8 PEM and a canonical base64 32-byte ML-DSA seed.
Protect it with filesystem ACLs and separate backup access. Distribute the `.pub.json` file through a trusted
channel. Key generation refuses to replace existing files. Buffers containing temporary secret bytes are cleared
on a best-effort basis. JavaScript strings, copies held by libraries and runtime memory require process isolation.

```yaml
version: 13
features:
  pqIdentity:
    keyFile: keys/gateway.hybrid.json
    keyId: gw-2026
    gatewayId: gateway.example.com
    backend: native
    validityDays: 90
    toolManifest: true
    auditLog:
      dir: .mcp-gateway/pq-audit
      checkpointEvery: 100
      checkpointSeconds: 300
```

## Pin and verify a document

Use a trusted inventory, configuration process or other separately authenticated channel to provision the public
key file, key ID and expected gateway subject. Pass those values to the verifier.

```bash
mcp-gateway pq verify identity.json --domain identity --public-key keys/gateway.pub.json --key-id gw-2026 --subject gateway.example.com --native --json
```

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/v1/features/pq-identity/identity` | Signed public-key binding for the gateway subject and validity window |
| GET | `/api/v1/features/pq-identity/tool-manifest` | Five-minute manifest of the tools visible to this caller, with upstream ID and SHA-256 of each input schema |
| GET | `/api/v1/admin/pq-identity` | Selected provider, public identity and audit head |
| GET | `/api/v1/admin/pq-identity/audit?limit=` | Recent records, newest first |
| POST | `/api/v1/admin/pq-identity/audit/checkpoint` | Sign the current audit head if new entries exist |
| POST | `/api/v1/admin/pq-identity/audit/verify` | Recompute the supplied records or current retained chain against the active signer |
| POST | `/api/v1/admin/pq-identity/verify` | `{ domain, document }` checked against the active gateway identity |

The envelope is `{ payload, keyId, signature }`. Both signatures cover the UTF-8 domain line, a newline and
the gateway's sorted-key JSON payload. The payload binds the key ID and signature algorithm. The verifier checks
the signed validity window, and the identity's embedded public keys must match the pin. The identity and manifest
have distinct domains. Older identity documents with signed key IDs and both algorithm names can still verify
within their validity window. Obtain a fresh manifest to migrate from the earlier manifest format.

The tool manifest provides integrity evidence. Its signature confers no permission to call tools. A captured
manifest can still be replayed during its validity window. Continue runtime authorization, tenant confinement and
tool description/schema policy.

## Signer changes and audit limitations

Use a new file and unique key ID for a planned signer change. Provision the new public pin through the trusted
channel and retain old public pins for archived data. Use an instance-specific audit directory, and export the
existing chain and latest signed checkpoint before rotation. The active verification endpoint uses the current key.
It will report historical signatures by an older key as invalid with that pin. Multi-key verification, revocation
distribution and automatic KMS-backed rotation are pending.

Records include outcome, client and tool identifiers and a SHA-256 digest of tool arguments. Retention and access
controls still matter because low-entropy arguments can be guessed. A checkpoint signs the chain sequence and hash.
Use an independently retained trusted checkpoint to assess completeness. In-memory verification of a retained suffix
cannot establish that a more recent record existed. The audit stream is per instance.

## Plugin artifacts

```yaml
version: 13
features:
  pluginTrust:
    requirePostQuantum: true
    keys:
      - id: acme-2026
        publicKey: "-----BEGIN PUBLIC KEY-----\n…"
        mldsa: { kty: ML-DSA, alg: ml-dsa-65, pub: "…" }
```

```bash
mcp-gateway plugin sign plugin.mjs -k acme.key --key-id acme-2026 --pq-key keys/acme.hybrid.json
```

`requirePostQuantum` requires a signed file carrying both signatures. Each key containing an ML-DSA part also
requires both signatures. Artifact signatures and their existing message format remain compatible with Sigstore
and npm provenance as independent checks.
