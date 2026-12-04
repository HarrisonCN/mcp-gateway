# R1.2: witnessed workload execution for one Connect operation

For the later shared scheduler and format 2 GraphQL option, see [R1.3](unified-runtime-r1-3.md). This page describes the original R1.2 baseline.

Status: **experimental; real process integration**. This adds a non-API-key authentication option to a new, narrow loopback route. It does not replace the Gateway lifecycle, introduce a parallel policy engine, or enable arbitrary non-MCP admin dispatch under strict runtime trust.

## Path and invariants

1. The existing Authority and independent Witness publish a scoped hybrid public key in the new `workload-identity` purpose. The existing replica floor, freshness proof and lease remain the source of live eligibility. Other purposes, including `agent-identity`, do not grant this ability.
2. A protected Gateway replica settings file binds one workload ID to a tenant, subject, exact key/version, a named configured Connect operation, its service and method, the exact final URL and one explicitly allowed resource argument. Binding configuration is restart-only. Registered keys alone do not authorize any operation.
3. On a loopback-only Gateway, `POST /api/v1/workload/api-upstreams/challenge` accepts a workload ID and the canonical JSON argument digest. A server-owned challenge binds nonce, configured audience, trust domain, tenant, workload/subject, purpose, key/version, protocol operation, final destination, resource binding digest, arguments digest, algorithm, and expiry.
4. The workload signs the canonical challenge under the new `sigilrail-workload-connect-proof:v1` domain with Ed25519 **and** native ML-DSA-65. `POST /api/v1/workload/api-upstreams/call` verifies both against the current witnessed key and atomically consumes the local nonce. The API key of a Gateway administrator is not a substitute for this proof. Existing signatures and trust proofs are unchanged.
5. The shared execution boundary grants a single-use internal permit after the scoped principal and existing deny/approval logic agree. Before network dispatch the adapter rechecks the exact encoded business arguments and URL, the same committed configuration, cancellation and fresh key status. A refusal does not fall back to another service or route. Remote execution that already began cannot be undone. This adapter does not queue, cache, federate, retry, or stream. Exactly one string resource selector is accepted. A single target cannot be assigned to different tenants in one replica configuration.

The challenge book is process-local (128 entries, 15-second monotonic TTL, shared bounded proof/challenge admission), plus a limit of eight in-flight dispatches without an unbounded queue. An old nonce does not survive restart or migrate between replicas. Both the proof role and the configured destination are required; do not expose the loopback transport through a shared reverse proxy. The route has a separate 16 KiB JSON input limit and the underlying Connect adapter still bounds output and rejects redirects. HTTPS/mTLS remote deployment is not enabled. The native backend protects the application proof, not a wire-level PQ key exchange.

Any management/admin call remains fail closed when witnessed mode is enabled. On this new path, a policy requiring approval is denied rather than skipped; unimplemented MCP hook, plugin or policy controls make the workload route refuse instead of silently bypassing those controls. Configured tenant isolation, quotas, transport requirements and response filtering that do not yet have an equivalent non-MCP implementation are not silently carried across. The workload binding is explicitly scoped to a single tenant and operation. Do not combine this experiment with an assumption that unrelated MCP modules govern its output.

## Local provisioning

- Build the repository. Start the standalone [Connect JSON example](../../examples/connect-runtime-adapter/README.md) with `PORT=8790`. Set the example upstream timeout to at most 10 seconds. Provision the independent Phase VII Authority, Witness, and separate replica floor as in [Phase VIII.1](../v18/security-runtime-enforcement-phase8.md). Keep all Authority/Witness credentials out of the sidecar and workload processes.
- Generate an isolated test workload key with `sigilrail pq keygen --native --out /private/inventory-worker`. Register the **public** key for the authorized tenant/subject/purpose/key ID/version via the actual Authority operators, activate it, and wait for independently published V2 evidence. The workload alone holds its private key.
- Set `workloadIdentity` in the protected replica settings JSON:

```json
{
  "audience": "inventory-gateway:instance-one",
  "bindings": [
    {
      "id": "inventory-worker",
      "tenant": "team",
      "subject": "inventory-worker",
      "keyId": "inventory-key",
      "keyVersion": 1,
      "upstream": "local-inventory",
      "operation": "lookup",
      "service": "example.Inventory",
      "method": "Lookup",
      "resource": { "argument": "sku", "value": "demo" },
      "target": "http://127.0.0.1:8790/example.Inventory/Lookup"
    }
  ]
}
```

This is the value of the settings field, not the complete settings document. Keep distinct audiences and floor files per replica. Existing `bindings` (API-key-principal bindings) may remain populated or be empty when workload bindings exist. Gateway admin authentication remains configured separately. On a Gateway listening on 127.0.0.1:3000:

```bash
node examples/connect-runtime-adapter/workload.mjs http://127.0.0.1:3000 inventory-worker inventory-gateway:instance-one http://127.0.0.1:8790/example.Inventory/Lookup /private/inventory-worker.hybrid.json demo
```

Use the release gate and standard security tests; the real integration is `test/workload-connect-ix.test.ts`. It starts the Authority, Witness, Gateway and Connect processes, checks positive and negative outcomes, and verifies that published revocation blocks a previously issued challenge without a second upstream call.

## Not delivered in this slice

General-purpose embedding and scheduler, offline history pagination, secure remote admission, automatic key rotation, trust-aware caches/federation, online witnessed audit, and independent third-party or production certification. Do not loosen a prerequisite to make a previously unsupported path run.
