# Local evidence for witnessed workload execution

An operator can set `runtimeTrust.workloadEvidenceFile` to an absolute SQLite file under a canonical, process-owned private (0700) directory. This is opt-in and requires the witnessed IPv4 loopback workload ingress. On first startup the gateway creates the database with 0600 permissions. Use a separate file for each configured gateway instance. This slice uses Node's built-in SQLite on POSIX; it does not extend ordinary admin, MCP, Federation, or external-network execution.

After signature, authorization, generation, and exact dispatch binding checks, the gateway commits an intent with SQLite rollback journaling and `synchronous=EXTRA` before calling the Connect or GraphQL upstream. It rechecks admission after persistence so the write cannot turn expired authorization into a new request. An unavailable or full journal blocks a new dispatch. The gateway records the binding and tenant identifiers, operation, protocol, process instance and config generation, local times, and coarse outcome. It does not store arguments, request digests, response bodies, endpoint URLs, credentials, proof material or nonces. Protect the file as local operator data: identifiers still describe deployment and activity.

Outcome semantics:

- `returned-success`: the gateway observed a successful upstream application response. This is not a signed remote acknowledgment or an independently verified business result.
- `failed-or-unknown`: the gateway did not observe a successful response; an operation might already have executed.
- `not-dispatched`: authorization or cancellation intervened after the intent was committed.
- No outcome: the process stalled, crashed, or could not commit the outcome. The upstream may have executed; do not retry based on this record.

The journal is capped at 8,192 intents and does not prune, auto-retry, or offer automatic rotation. When full, it rejects further attempts until an operator deliberately archives and provisions a new file under a controlled restart procedure. Stop the instance before moving a file; keep prior files under the same access controls. An unavailable initial file causes startup to fail if SQLite cannot create it safely; a missing file in an authorized startup directory can initialize a new local history, not prove continuity. If a final outcome cannot be written, the caller receives 503 even if the operation may have run; clients must not treat this as safe to replay a mutation.

This is a local execution record only. Local timestamps are not trusted external time. Local administrators can alter, delete, or roll back files. There is no Audit V2 format integration, signature, witness, completeness claim, distributed ordering, or exactly-once guarantee in this slice.
