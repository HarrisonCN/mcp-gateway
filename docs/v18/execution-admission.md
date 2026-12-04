# Independent one-shot execution admission

The admission witness is a separate, IPv4-loopback TLS 1.3 process. It is not the execution checkpoint witness. It durably consumes a scoped logical execution key before returning dispatch eligibility. A receipt proves an admission was recorded by this witness; it does not prove that the gateway dispatched, the upstream received or committed anything, or that a log is complete.

## Provisioning

Run `sigilrail pq execution-admission init <config>` once to provision a new local database; `sigilrail pq execution-admission start <config>` reopens it and verifies its receipt history before listening. The private config JSON has:

- `port`, `tls: { certFile, keyFile }`, absolute `db` and `signingKeyFile`, and a distinct `witnessId`.
- One `stream` (UUIDv4) and up to 64 operator-approved exact `scopes`. Each scope specifies `stream`, `domain`, `tenant`, `subject`, `workload`, `operation` (the registered upstream/operation ID), and `protocol` (`connect` or `graphql`).
- `witnessKeyDigest`, SHA-256 of canonical normalized witness public-key JSON. Signing requires an independent native Ed25519 + ML-DSA-65 key. Never copy the private signer to a gateway.
- Different `claimTokenSha256` and `readTokenSha256`, taken over two independently generated 32-byte base64url tokens.

The SQLite directory is canonical, POSIX, process-owned and private (0700); the file is private (0600). Keep the witness service, key, storage and restore permissions independent of the gateway. Each protected client config has `endpoint: {port, caFile, tokenFile}`, `witnessId`, `stream`, and `publicKey`. `caFile` pins the exact endpoint certificate. Do not treat a token, signed receipt, or transport success as authorization for an unconfigured scope.

## Semantics

`POST /v1/claim` accepts a caller's fresh nonce, its optional retained floor, and an exact claim with scope, logical `operationKey`, stable `requestDigest` and the proposed local `executionId`. In an immediate SQLite transaction the witness checks its configured allowlist and any supplied floor, then records either a previously unseen admissible claim or returns the original stable receipt for an exact retry. Reuse of the logical key with a different committed request is refused. A retry may have a different local execution UUID; the original UUID remains in the historical receipt.

Only the original, authenticated response contains a short-lived native hybrid signature for disposition `new`, bound to the exact input, nonce, floor and committed receipt. It is not written to SQLite. It is not a transferable bearer token and must not be used by a reader or persisted for later action. A lost or canceled response consumes the admission without guaranteeing dispatch. Subsequent requests return `historical`, never another `new`. Clients must not turn a timeout into automatic mutation retry.

Authenticated `POST /v1/status` has the read credential and can return `historical` with the original receipt or an authenticated `unknown`; it cannot activate a dispatch. Read requests prove ownership through exact independently configured scope and logical key. No payload, nonce, proof bytes or bearer value is persisted.

The caller should retain the highest verified receipt's `{sequence,digest}` independently of any snapshot it is willing to restore. The witness verifies the exact row under the SQLite transaction before proceeding. A store missing a retained row cannot claim again or pretend a lookup is absent. If the gateway loses its floor and the witness independently retains history, duplicate protection still holds. If both stores are rolled back before the same admission, this implementation cannot establish absence or prevent redispatch.

## Limits

The single SQLite stream has a 512-receipt bound and an 8 MiB database cap. It never silently prunes admissions or rotates a stream; maintenance planning and safe re-provisioning are manual. The service is neither a distributed consensus protocol nor a substitute for application-level idempotency or a transactional outbox.

## Enable independent admission on the Gateway

Complete V2 continuous-audit commissioning first, including its protected evidence database and retained independent witness pin. Give the Gateway separate protected claim and read profiles for the same independently started admission peer. Set this fragment in the existing protected Runtime Trust replica file:

```json
{
  "workloadIndependentAdmission": {
    "writerFile": "/private/admission-writer.json",
    "readerFile": "/private/admission-reader.json"
  }
}
```

This applies to all of that Gateway's protected loopback Connect and selected GraphQL operations. Clients must generate and retain an operation UUID before requesting a format-4 challenge; they use a newly authenticated format-5 query to recover status. Legacy proofs cannot bypass this mode. The service profiles are checked against the pinned ledger stream and one another at startup, and the Gateway retains their independently configured signing roots until a controlled restart.

A new operation must reserve existing strict-audit capacity and persist its local intent before claiming independent admission. Only the original nonce-bound `new` response can arm that in-memory dispatch. The authenticated receipt's local floor is durably advanced before the final policy, trust, audit and target checks. Retrying or querying an operation only recovers its historical identity. If the Gateway's local operation evidence is missing after restore, the authenticated lookup returns the original execution ID with an unknown outcome and `retryable: false`. Never replay an operation based on that response, a timeout, or a duplicate HTTP 202. The local and independent stores are not a distributed transaction.

If startup succeeds but the admission peer is offline, protected operations remain unable to dispatch. The operator-only `GET /api/v1/admin/api-upstreams/assurance` distinguishes freshness, signing/publication failure, observed admission and tentative storage headroom. It neither contacts external services nor replays the ledger as a health check, and is not authorization. The preflight SQLite page and filesystem headroom checks can reject capacity pressure early; they cannot reserve physical space against a failed disk or other processes. If the local receipt floor and independent peer were both restored to old consistent states, this deployment does not claim detection. Do not clear the floor or reinitialize the peer to recover service. If only a historical receipt survives, preserve it and audit the side effect through separate operator evidence.

The peer has an explicit per-role request budget, a bounded 512-operation history, and a single protected local POSIX storage boundary. Partitioned, multi-Gateway ownership, independent root rotation, automatic compaction and deletion are outside this mode. These bounds are deliberately retained until authentic archival and historical deduplication can be verified.

For a read-only backup inspection, run the command below in a private POSIX work directory. Supply the original trusted scope allowlist as a JSON array, and a protected reader profile with separately pinned public roots. This operation does not start a listener, load the peer private key, or repair state. Check its reported receipt digest and sequence against the independently retained expected floor; a valid older backup is not by itself permission to restore or execute.

```bash
sigilrail pq execution-admission inspect /private/admission-backup.sqlite /private/admission-reader.json /private/admission-scopes.json
```

### Qualify a restore against a separately retained receipt

An authorized operator can retain a complete, verified admission receipt separately from both database backup schedules. Supply that receipt as a protected JSON file using `--retained-receipt`. Inspection verifies its hybrid signature against the separately configured reader roots and confirms the **exact** receipt appears in the verified history. The supplied receipt may be an ancestor of the local head. A lower database returns `AdmissionBelowRetainedFloor`; a different receipt at the same sequence returns `AdmissionRetainedHistoryMismatch`. No option grants permission to replace a live database.

```bash
sigilrail pq execution-admission inspect /private/admission-backup.sqlite /private/admission-reader.json /private/admission-scopes.json --retained-receipt /protected-recovery/admission-receipt.json
```

For the service, opt into `retainedReceiptFile` on an already initialized stream. Provision the file through a recovery operator outside the Gateway and admission backup schedules; neither database is a trusted source for the expected file. The service refuses to initialize with a retained receipt, refuses to listen if the fully verified receipt history does not contain it, and checks the exact row under each claim and lookup transaction before making a decision. Changing the retained receipt requires a controlled restart. Keep the highest receipt independently observed; do not lower or remove a configured pin to restore availability.

This is a fixed, operator-provisioned recovery floor, not an automatically advanced third-party transparency log. Admissions newer than the retained receipt can still be lost if all newer evidence rolls back. Independent retention depends on the operator's recovery location and access boundaries; a file next to the database or in the same backup catalog is not sufficient. Restore eligibility is not decided by this receipt alone. Continue to verify operational authorization and reconcile any uncertain side effects. This V1 mode still refuses new admissions beyond 512; no archive is writable history.

### Verify detached V1 backup bytes

`inspect-archive` is for a **quiescent, detached copy** in a private local POSIX directory, never for a running SQLite database. It rejects SQLite sidecars and captures at most 8 MiB through a protected descriptor. It hashes and verifies the same captured bytes through a private scratch copy, checks the exact SQLite schema and signed receipt chain, and removes the scratch copy. The source is not opened by SQLite or modified. If you have an independently expected endpoint or file hash, supply them rather than trusting a copy's self-reported metadata.

```bash
sigilrail pq execution-admission inspect-archive /private/admission-backup.sqlite /private/admission-reader.json /private/admission-scopes.json --retained-receipt /protected-recovery/admission-receipt.json --expected-sequence 512
```

A successful result states whether the supplied floor is exact or an ancestor. It always says overall completeness is unknown and does not determine whether the artifact matches live state or is safe to activate. A temporary I/O failure, unavailable history, wrong digest, or missing floor must not be interpreted as a previously unseen operation. No command archives a live stream, rotates it, reinitializes history or deletes stored operations.
