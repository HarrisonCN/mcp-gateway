# Local evidence for witnessed workload execution

Set `runtimeTrust.workloadEvidenceFile` to an absolute SQLite path in a canonical, process-owned private (0700) directory. This is opt-in and requires the witnessed IPv4 loopback Connect or GraphQL workload route. On first startup the gateway creates the database with 0600 permissions. Use a separate file for each configured gateway instance. This does not extend ordinary admin, MCP, Federation, or external-network execution.

## Execution results and protected lookup

The gateway records intent and a dispatch boundary before touching the network. It rechecks admission after persistence so the write cannot turn expired authorization into a request. Dispatched calls have an opaque, durable execution ID. Read it from the `Sigilrail-Execution-Id` response header or the structured error. It is not a credential and not an idempotency key.

| Wire signal | What is known |
| --- | --- |
| `workload-intent-unavailable`, `state: not-dispatched` | Required persistence did not complete. Nothing was sent. |
| `workload-upstream-failed`, `state: outcome-unknown` | The gateway attempted the operation but did not observe a response. Side effects may exist. |
| `workload-upstream-failed`, `state: upstream-response-observed` | HTTP response headers were observed, but no successful application outcome was established. |
| `workload-evidence-commit-failed` | An attempt already began, but the result could not be saved. Even if response headers were observed, do not replay automatically. |
| Successful operation | The gateway observed success. No independent proof of a remote business effect is implied. |

The error payload uses `retryable: false`; an HTTP 502 or 503 does not grant retry authorization. If no terminal event is present, status reports an incomplete record and an unknown outcome.

With the journal enabled, send `{workload, executionId}` to `POST /api/v1/workload/api-upstreams/status-challenge` and sign the returned challenge using `sigilrail-workload-execution-status:v1` and the existing hybrid proof format. Post the signed `{nonce, arguments: {executionId}, signature}` to `/api/v1/workload/api-upstreams/status`. The current witnessed key and the original tenant, trust domain, subject, workload binding and operation must match. A valid proof for a different owner receives the same 404 as a missing record. There is no unauthenticated enumeration, general admin listing or automatic replay. A distinct proof cannot be consumed by the dispatch endpoint.

Status separates `dispatch`, `transport`, `application`, `evidence`, `signature`, `witness`, and `retryable`. A valid GraphQL error or structured Connect error is a failure observed by the adapter, not proof that no remote change occurred. No response or a missing terminal record remains unknown. A stored checkpoint gives `checkpoint-recorded-not-verified` in the online status, not a verified signature or witnessed coverage.

### Client-known operation IDs

For a version 2 capability with a journal, generate and retain a random UUIDv4 before requesting a challenge. Send it as `operationId` alongside `workload` and `argumentsDigest` in `/challenge`. Verify the returned field and use format 4, signed under `sigilrail-workload-correlated-proof:v1`. Its signed payload includes protocol, capability version and descriptor, exact arguments, destination, operation and workload identity. Existing proof formats and their signing domains have not changed. Correlation is not available on the older version 1 capability.

If the entire response is lost, obtain a fresh `/status-challenge` using `{workload, operationId}`. Sign format 5 under `sigilrail-workload-correlated-status:v1` and submit `{nonce, arguments: {operationId}, signature}` to `/status`. Only the currently eligible original owner and operation can read the stored state. There is no need to replay the operation. Status 404 is not a guarantee that a request queued earlier cannot still be admitted.

The owner-scoped operation key and request commitment are recorded atomically with the execution intent, before any dispatch. Presenting the same ID with a fresh valid proof and the same request returns HTTP 202 and the existing status, without returning the historical response or dispatching again. A different signed request under the same owner and operation ID returns HTTP 409. This is local durable admission, not distributed deduplication or an exactly-once guarantee at the remote service. Use a single shared journal only within its tested local POSIX storage boundary; do not rely on it after restoring an older backup or when dispatching through another independent Gateway.


## Local chain and optional signed checkpoints

The same SQLite database appends intent, a conservative dispatch boundary and terminal outcome as hash-linked records. A random persistent stream ID scopes those entries; a separate per-process ID distinguishes boots. V2 entries use a new hash domain for correlation and observed application failure; V1 entries retain the original hashes. An atomic transaction also updates the legacy outcome projection. The original schema is upgraded in place on startup and no existing rows are deleted or retroactively signed. Older local records remain legacy projection rows. Stop the process and back up the protected database before deployment. An old binary rejects the evolved schema; do not roll back by silently deleting the ledger.

The journal is capped at 8,192 execution intents, 24,576 events and 32 MiB of SQLite pages, with a 100 ms busy budget. It does not prune, auto-retry, or offer automatic rotation. Exports larger than the verifier's 32 MiB input budget are refused; keep the original evidence database and do not delete records. No streaming archive is provided. The opt-in is local and synchronous. An authorized operator that starts with a missing file can start a new stream; the new ID is not a continuity claim. Retain the old stream ID and backups separately. After commissioning, pin the accepted ID as `workloadEvidenceStream` in the protected replica settings. A pinned deployment refuses to start if the file disappears or the stream changes. A stream pin alone does not detect an old backup with the same ID. The ledger contains deployment identifiers, local timestamps and observed revision numbers, not raw arguments or response bodies, endpoint URLs, credentials, proofs or nonces.

Optionally configure `auditSigner: {subject, keyId, keyVersion, keyFile}` in the protected Runtime Trust replica settings. The file must contain the protected Ed25519 + native ML-DSA-65 private key; configure a separate, instance-wide (`tenant: null`) `audit-signer` record through the real Authority and Witness. The Gateway checks purpose, current lease, key state and actual matching public key before signing and again before retaining the output. It reuses the existing V2 signature domain and checkpoint format. Checkpoints are produced after the first terminal event, then at least 128 entries apart. If a signer cannot produce a checkpoint, the durable evidence remains, but the tail is unsigned. This mode does not promise a signature on every request or block a successful response solely for missing optional signatures.

Export a bounded local bundle from the existing protected file. Verify against an independently provisioned stream ID and, for signature verification, a separately pinned public trust snapshot and expected signer scope:

```bash
sigilrail pq audit export-workload /private/execution.sqlite > execution.json
sigilrail pq audit verify-workload execution.json --stream "$EXPECTED_STREAM"
sigilrail pq audit verify-workload execution.json --stream "$EXPECTED_STREAM" --trust trusted-public.json --trust-sha256 "$TRUST_SHA256" --domain ops --subject audit-reader
```

The first verification reports structure and coverage, not signature validity. The second verifies the signatures and signer scope in that same bundle. The existing offline V2 verifier and historical signature domain are unchanged. Without independently authenticated observation, these checks **do not** prove completeness, prevent rollback or detect a recomputed or truncated unsigned tail. A signed checkpoint proves a chain head, not whether an external action really had an effect. The separate [execution checkpoint witness](execution-witness.md) can independently attest the current checkpoint and detect a missing or conflicting witnessed prefix during explicit verification. An opt-in commissioned Gateway can require this check at startup. There is no automatic publication or continuous runtime witness-tail enforcement.

Format-4 workload calls can opt into [independent admission](execution-admission.md) before actual network dispatch. The independent database preserves the operation decision when a Gateway backup predates its unanchored local tail. A historical receipt is not a renewable dispatch permit.

The witnessed unary adapters validate response framing and structure before treating it as success. Malformed JSON or protocol envelopes, a valid partial GraphQL result, and a valid application error are distinct observations. None proves the absence of an external side effect or permits automatic replay. Ordinary non-witnessed admin response handling remains compatible.
