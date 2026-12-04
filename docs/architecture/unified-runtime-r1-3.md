# R1.3: shared witnessed Connect and GraphQL dispatch

Status: experimental, local integration verified. This is a bounded unary execution slice, not a general-purpose runtime or a production qualification.

## Ownership and contracts

- The operator registers the upstream ID, operation, network policy and wire codec in the existing `apiUpstreams` configuration. The runtime builds a lookup registry per configuration object. A change to the configuration generation invalidates issued challenges and pending calls. Requests cannot claim a different destination, add HTTP headers, register a capability, or supply a GraphQL document.
- Protected replica settings join the existing witnessed identity to one registered operation. With format 2, the reference includes a protocol, capability version, exact URL, and SHA-256 digest of the complete canonical arguments as its resource constraint. GraphQL also pins the complete configured document. All values, nested fields and JSON types must match, with no wildcard, prefix, partial matching, or dynamic registration. This is exact structured authorization, not general JSON Schema validation.
- Both protocols use the same local challenge book, key eligibility checks, authorization functions, queue and permit. Express decodes bounded UTF-8 before proof processing. Duplicate keys, including escaped aliases, are rejected before the parsed data enters the authorization boundary. Valid lexical representations that normalize to the same Node JSON value deliberately sign that value, not raw request bytes. This canonical implementation is not qualified for cross-language signing.
- A format 2 proof independently domain-separates from format 1 with `sigilrail-workload-capability-proof:v2`. It signs the server-issued identity, audience, destination, operation, argument and resource digests, protocol, version and descriptor digest, expiry and nonce. Both Ed25519 and native ML-DSA-65 are mandatory. Existing format 1 callers remain supported with their original signed bytes and Connect-only scope.
- Authority/Witness do not run the scheduler. Scheduling is local: at most 8 active and 16 admitted globally, at most 4 active and 6 admitted per tenant, and up to 5 seconds to obtain resources or earlier proof expiry. The tenant and global admission lanes are FIFO within each semaphore. This is not a weighted scheduler or a distributed queue. A cancelled caller does not release an active slot until its dispatch settles. Admission is not authorization: the shared final permit rechecks configuration, policy, cancellation, and current witnessed key eligibility after queueing. It also checks the actual encoded arguments, destination, protocol and pinned document before sending. Over-capacity requests return 429. Expired/revoked requests are refused. No automatic replay is introduced; an upstream timeout or 502 can leave the result unknown.
- Single-use nonces have the existing 15-second lifetime and 128-entry process budget, now also at most six pending per workload ID. The global rate limit is not a reserved admission guarantee; a local caller can still compete for it. No distributed nonce store or restart recovery is claimed. Use a distinct audience per instance.

## Reproduce

Use the isolated Authority/Witness and protected replica setup from the [R1.2 guide](universal-runtime-r1-2.md). Keep the Gateway and upstream endpoints on literal IPv4 loopback, with separate test credentials and a distinct local replica floor. The [integration test](../../test/workload-connect-ix.test.ts) contains a complete fixture that provisions both protocols and a real revocation. After installing dependencies:

```bash
node node_modules/vitest/vitest.mjs run test/workload-connect-ix.test.ts test/execution-scheduler-r13.test.ts test/runtime-execution-r1.test.ts
```

A format 2 GraphQL workload binding in the protected settings has `format: 2`, `protocol: "graphql"`, `capabilityVersion: 1`, the existing workload / tenant / subject / key ID / key version fields, `upstream`, `operation`, exact `target`, `documentDigest`, and `resource: { exactArgumentsDigest }`. Use the existing `hash(document)` from the built Witness module for the document string, and `workloadArgumentsDigest(args)` from the built proof module for the exact argument object. The Connect format uses `protocol: "connect"` and the existing explicit `service` and `method` instead of `documentDigest`. The built example signer accepts arguments JSON, protocol and the independently provisioned `workloadDescriptorDigest(binding)` in place of its original SKU argument. It checks the expected versioned descriptor before signing. Keep the private key in the local signer only.

The test starts independent Connect and fixed-operation GraphQL subprocesses, a Gateway, an Authority and a Witness. It observes successful results from both real network endpoints, rejects mismatched protocol proofs and structured resource changes, fills the execution lanes, waits for the replica's durable revocation revision, then confirms the queued request never reached Connect. Already dispatched GraphQL operations are not rolled back.

## Limits and rollback

Disable the workload binding to stop admission. Do not clear the replica floor. The existing refusal for unsupported hooks, approval modes, tenant-isolation configuration, response governance, transport policies, cache and federation is unchanged. There are no changes to historical signatures, configuration Schema v13, or existing release artifacts.

There is no remote workload admission, TLS qualification, cross-instance replay guarantee, automatic key rotation, registration proof, online Audit V2, independently witnessed execution evidence, or formal production qualification. Queue and proof state are local and ephemeral. A signed operation descriptor proves what was authorized; it does not attest to the remote service's implementation.
