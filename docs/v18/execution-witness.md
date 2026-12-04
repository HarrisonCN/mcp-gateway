# Independent execution checkpoint witness

This separate POSIX service accepts an Audit V2 checkpoint, not a local database, request payload, upstream acknowledgment, or a full ledger. The service verifies the complete hybrid signature (Ed25519 and native ML-DSA-65) against an independently provisioned public audit-signer snapshot, and enforces the exact stream, instance, domain, subject, and null tenant scope of the execution ledger. The independent witness key must not reuse either audit signer key component. The receipt binds the checkpoint digest, its chain head and sequence, witness and signer roots, preceding receipt digest, and the witness's observation time. No response implies completeness or exactly-once execution.

Run `sigilrail pq execution-witness init <config>` for exclusive database provisioning and `sigilrail pq execution-witness start <config>` to serve over IPv4 loopback with TLS 1.3. Bindings and database paths are explicit. The config must be regular and process-owned with private permissions; the SQLite file's canonical directory must be process-owned and private (0700). The JSON config has `port`, `tls: { certFile, keyFile }`, `db`, `signingKeyFile`, `witnessId`, `witnessKeyDigest`, `auditSnapshotFile`, `signerTrustDigest`, `scope: {stream, instance, tenant:null, domain, subject}`, `submitTokenSha256`, and `readTokenSha256`. Key and config paths are absolute. The witness key digest is SHA-256 over canonical normalized public-key JSON. The signer trust digest is SHA-256 over the canonical normalized Trust Store snapshot. Provision the roots, exact endpoint certificate and fresh independent submit/read tokens out of band. Do not copy private keys or SQLite restore access to the gateway.

- Authenticated `POST /v1/checkpoints` accepts one bounded Audit V2 checkpoint. SQLite serializes decisions with an immediate transaction and synchronous rollback-journal writes. It returns a signed receipt only after commit. A repeat of the current identical checkpoint returns the original receipt; a competing successor or wrong scope/key is refused. Accepted sequence values strictly increase and must link to the current checkpoint digest. A first accepted sequence may be above 1 because the checkpoint can cover more than one local entry. The writer CLI `sigilrail pq execution-witness submit <writer-config> <checkpoint>` takes the same shape as the reader config with the submit credential, pins the service certificate and witness root, and emits the verified, signed receipt matched to that checkpoint. Retain the output in a separately managed location.
- Authenticated `POST /v1/head` accepts a fresh random challenge nonce and returns the signed receipt and a separate signature binding the nonce to that receipt. The reader CLI `sigilrail pq execution-witness status <reader-config>` creates the nonce, pins the exact HTTPS certificate, and verifies both signatures against independently configured witness public roots. Its JSON reader config has `endpoint: {port, caFile, tokenFile}`, `witnessId`, `scope`, `signerTrustDigest`, and `publicKey`. A programmatic verifier can also accept a previously retained receipt as a floor; it refuses a lower sequence or a different receipt at the same sequence.

Keep the witness in an operator-independent process and storage/restore boundary; the service's single local database does not detect rollback or compromise of its own separately trusted storage. A retained client floor does not prove continuity over missing witness history. The witness is capped at 256 accepted checkpoints and 4 MiB of SQLite pages per configured stream and does not prune, auto-rotate keys, or dynamically import signer revocations. Change roots and rotation procedures deliberately; do not silently overwrite retained state. Observation time means the witness clock, not a certified external timestamp. Gateway-side automatic transport and inclusion of the signed witness receipt in gateway exports are not established by this service alone.


To verify an exported Gateway ledger against the independent current head, run:

```bash
sigilrail pq audit verify-workload execution.json --stream "$EXPECTED_STREAM" --execution-witness reader.json
```

The verifier refuses success if the independently authenticated current checkpoint is missing from the local chain or has a different digest. This detects a restored Gateway backup predating that checkpoint even if its stream ID has not changed. Retain the receipt JSON (the `receipt` field in the successful output) outside the Gateway and Witness restore domains, and pass it with `--execution-witness-floor` on later checks to detect a rollback behind that retained observation. For historical signer verification also pass `--trust`, `--trust-sha256`, `--domain`, and `--subject` using independently provisioned values. Without that optional verifier the tool does not report local independent signature verification. An unanchored tail remains unproven, and this reference mode does not publish automatically. It does not impose a live dispatch-tail budget. Its witness-side signer authorization is a pinned snapshot, not an online revocation feed.


For a commissioned Gateway, set `workloadEvidenceStream` to the independently pinned stream UUID and add `workloadAuditContinuity: {readerFile, retainedReceiptFile?}` to its protected Runtime Trust settings. The optional receipt file must contain the independently retained receipt itself, not the CLI response wrapper. This starts only if the independent head is reachable, authentic and present in the verified local chain. Commission after submitting the first legitimate checkpoint; do not remove the setting or reset the pin on a mismatch. This is a startup admission check, not an operating-time guarantee for witness outages or a dynamically refreshed signer policy.

## Continuous execution witness (experimental)

The #311 settings without `continuous` retain their original startup-only behavior. For strictly enforced, opt-in continuous assurance, deploy the witness with its own Authority/Trust Witness read credentials, SQLite continuity floor, and protected runtime settings (`auditWitnessOnly: true`, `bindings: []`, plus `roots`, `authority`, `witness`, `floorDb`, `initialPin`, and `maxAgeMs`). Use the existing trust initialization command to create this floor; it does not take a Gateway or workload signing key. The execution witness still pins the original signer snapshot and signing keys, but the dynamic provider does not use that snapshot to authorize a new decision. Its service configuration adds `auditSignerRuntimeSettingsFile` and `auditSignerAuthorityDigest`. The latter is the SHA-256 digest of canonical JSON for `{roots, initial: initialPin, role: "audit-witness"}` using the independently provisioned audit-witness replica configuration. Reader and writer configurations must pin that value as `signerAuthorityDigest` and use distinct credentials.

The witness verifies the current hybrid signature and the live audit signer's purpose, scope, validity and key eligibility before committing a V2 receipt. It includes the observed trust revision and receipt digest in the independently signed V2 format. A revoked, expired, wrong-purpose or unobservable signer cannot earn a new receipt. Already committed receipts, including V1 receipts, are historical evidence; an exact old submission does not become a new approval. Startup and reads replay the bounded receipt chain and verify each signature and exact predecessor. Clients carrying a retained receipt verify the complete bounded suffix up to a nonce-bound current head; a higher sequence alone is not evidence of ancestry.

Commission the stream with a real V2 witness receipt for its first committed checkpoint, then configure the Gateway's existing protected replica settings. The controller adopts an exact first receipt or exact next receipt after a locally installed predecessor. It does not skip to a later checkpoint when the local predecessor is absent.

Example fragment (not a complete replica file):

```json
{
  "workloadAuditContinuity": {
    "readerFile": "/private/audit-reader.json",
    "continuous": {
      "writerFile": "/private/audit-writer.json",
      "refreshMs": 1000,
      "leaseMs": 4000,
      "maxUnanchoredEvents": 96,
      "maxUnsignedEvents": 48,
      "maxUnanchoredAgeMs": 30000,
      "maxUnsignedAgeMs": 15000,
      "signAfterMs": 3000
    }
  }
}
```

This mode needs an independent stream pin, a local execution evidence file, and an eligible configured audit signing key. One worker signs periodically for low-frequency calls and submits already-committed checkpoints in order; the Gateway installs the original receipt only after independent read-back matches. A short monotonic witness lease and atomically reserved intent, dispatch and outcome counts enforce admission at final Connect/GraphQL dispatch. A refresh error, expired evidence or exceeded tail budget denies new protected work rather than silently reverting to startup-only behavior. Disconnection does not withdraw a dispatched operation. An incomplete intent continues to reserve capacity after restart; retention and manual recovery cannot be used to retry an unknown external side effect. Graceful shutdown stops admission first and only attempts a bounded best-effort publication of existing evidence.

The 256-decision Witness and local-ledger bounds remain. The service does not provide archives, online trust-root rollover, distributed deduplication, or a completeness claim. Co-rollback of all independent anchors and databases remains outside the guarantee. Readiness metrics distinguish fresh observation and persisted coverage; liveness is not a permission to dispatch.
