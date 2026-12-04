# Phase VI.1: local operational Trust Authority

This is an experimental independent process, not a Gateway runtime feature. It listens only on IPv4 loopback. It is not designed for remote clients, proxies, Kubernetes, public exposure, Windows, NFS, shared mounts or multiple writers. Run on a dedicated host or network namespace with trusted local processes, private paths and a distinct service account. Do not forward the cleartext loopback bearer channel.

## Setup

1. Create a private POSIX state directory (mode 0700, owned by the service). Put the authority configuration and its PKCS#8 Ed25519 key in owner-only regular files (0600). Use a dedicated test Ed25519 key when trying this out; for instance generate one offline with OpenSSL using `openssl genpkey -algorithm ED25519`, and export its public key with `openssl pkey -pubout`. Keep the private key out of the config, backup history, and logs.
2. Independently provision the corresponding SPKI public key. Configure separate credentials by generating 32 random bytes for each role, encoding each as unpadded base64url and putting only the SHA-256 of that encoded token in the config. Store the underlying tokens separately. Never pass a production token or hash on a shared command line.
3. Save a JSON config with the following fields. This is a field listing, not a ready-to-run config.

| Field | Value |
|---|---|
| `port` | Unused TCP port between 1024 and 65535 on 127.0.0.1 |
| `db` | Absolute local path in the private SQLite directory, not created yet |
| `pinFile` | Absolute path to a separate administrator-managed pin, outside every authority DB restore |
| `signingKeyFile`, `witnessPublicKey` | Absolute path to the dedicated local key and its public SPKI PEM string |
| `domain`, `storeId`, `witnessId` | Configured identifiers; choose a different store identity for a separate authority |
| `operators` | Array of unique `id`, `tokenSha256`, `role`. For `register`, `lifecycle` and `revoke`, also supply exact `scope`: `{subject,tenant,purpose}`. Use explicit null for a non-tenant scope. `read` and `anchor` are separate domain-wide read roles and cannot mutate. |

4. Run `sigilrail pq authority init /absolute/config.json` once. It creates an empty revision 1 exclusively and prints `{revision,receiptDigest}`. An independent operator verifies the provisioning identity and installs the pin in a separately administered path. Put that path under a different administrative and backup boundary than the DB; the authority account must not be able to modify the pin or its ancestors. File mode must not be group/world writable. Update pins by atomic replacement and never roll them back. Do not initialize a missing or rolled-back DB to recover an existing identity.
5. Run `sigilrail pq authority start /absolute/config.json --json`. A missing/stale pin, missing/corrupt DB or wrong signing root prevents startup. Source-controlled examples and tests do not embed shared credentials.

## API and update sequence

`GET /healthz` is liveness only. The read role can use `GET /readyz` to check pin eligibility without retrieving the snapshot. Bearer-authenticated `GET /v1/current` (read role) returns the published canonical snapshot and v1 receipt when the independently supplied pin matches the head exactly; it returns 503 during staging or on unavailable trust. `GET /v1/status` (anchor role) returns the current revision, snapshot/receipt digests and a release flag, **not** a receipt or any private key material. The anchor role can retrieve the staged public snapshot via `GET /v1/candidate` and independently calculate its canonical digest before approval.

`POST /v1/transition` uses JSON with a bounded Content-Length. Fields: `action`, `operationId`, `expectedRevision`, `expectedSnapshotDigest`, and `target` with `subject`, explicit `tenant`, `purpose`, `keyId`, `keyVersion`. For `register` include `validFrom` and `validUntil` (epoch ms) and the existing public hybrid key object. Registration creates a pending record. Only the matching lifecycle operator can activate it or advance active → retiring → retired; only the matching revocation operator can revoke or mark compromised. Activation checks the public pin validity window. This is a public trust decision, not a proof of possession or permission for a private signer to act.

The service derives the trust domain, source, issuer and time itself. It compares revision and predecessor digest, validates the requested change through the existing Trust Store CAS rules, signs with its local dedicated Ed25519 root, and atomically commits the one staged successor in SQLite. An accepted response is 202 with candidate pin metadata, not a signed receipt. Further writes are blocked until the pin advances. After an independent operator checks the intended change and advances the exact receipt pin, readers can receive the receipt and snapshot. An operator can independently compare the expected resulting public snapshot digest against status before advancing the pin. This is manual release approval, not automatic currentness or a second cryptographic signature.

The expected revision and digest prevent replay of a committed mutation. The operation ID is correlation metadata echoed on success, not a durable idempotency key and not a write-ahead audit record. On lost response, inspect status and reconcile the candidate before approving; don't submit a new operation with an updated expected revision to guess at the outcome.

## Consistency, recovery and security model

- A single enforced loopback listener and existing SQLite `BEGIN IMMEDIATE` serialize commits within the supported deployment. Never run another write API or mutate the DB with offline CLI while the service operates.
- A restart with a staged successor and the correct predecessor pin preserves the pending release without returning its receipt. A restore below the separately maintained pin refuses startup. On a lost response after commit, status identifies the candidate; no automatic sign-again recovery. If only an unreleased candidate is lost, the operator must reconcile before replacing that work.
- The service that decides trust also signs Ed25519 receipts; its receipts are **not independent cryptographic witness signatures**. The separately administered exact pin gates release and rollback recovery within the stated backup model. It does not prevent a compromised signing service/key from issuing receipts out of band, or protect against rollback of both boundaries. Only accept receipts under the exact independently obtained pin. No cryptographic timestamp freshness or distributed consensus.
- File ownership, private signer storage, atomic independent pin deployment and trusted ancestors are required. The server checks basic modes, no symlinks for config/key/pin and runtime pin monotonicity; it cannot prove the true administrative independence of the configured pin path.
- 16 KiB mutation input, maximum 32 credentials, eight TCP connections, header/body deadlines and 12 non-health requests per second globally. Existing history and snapshot limits still apply. SQLite replay remains synchronous and no bounded native-worker latency guarantee exists.
- Failure to authenticate, authorize, verify current state, commit or obtain approval does not release a usable state. Credentials and private key material are never returned by the API; do not expose this reference service over a remote transport.

## Actual implementation matrix

| Capability | Entry / source | Evidence and state |
|---|---|---|
| MCP upstream crypto policy | Managed upstream connection; `src/security/runtime-upstream-policy.ts`, `src/features/pq-tls.ts` | Runtime integrated at connection level; no request/tenant trust authorization |
| Durable public trust | `pq trust apply/verify`; `src/security/durable-trust.ts` | Linux SQLite restart, concurrent writer and journal recovery exercised (Phase IV/V) |
| Local authority | `pq authority init/start`; `src/security/trust-authority.ts` | Integration tested via real child processes, loopback HTTP and SQLite |
| Witness | `src/security/trust-witness.ts` | V1 Ed25519 only. Separate pin required. V2, root migration, external signer proof and automatic freshness not implemented |
| Key state | Scoped authority transitions, `src/security/trust-store.ts` | Public state only; no runtime key selection, proof of possession, rotation or distributed revocation |
| Audit | `pq audit verify`; `src/security/audit-checkpoints.ts` | Offline V2 only, no live writer or independent audit witness; completeness unknown |
| Other runtime surfaces | `src/state/redis.ts`, Federation, A2A, Gateway invocation | No added request enforcement, Redis PQ TLS, distributed sync or tenant protection |

Run `npm exec -- vitest run test/trust-authority-phase6.test.ts test/durable-trust-phase4.test.ts test/trust-store-phase2.test.ts`. Linux tests include concurrent legitimate updates, role/scope checks, restart of a committed staged successor, refusal to restart a DB restored below its pin, and terminal revocation. They do not model simultaneous rollback of both custody domains, disk-full, key compromise or operational failure of an independent network witness.

Next: independently verified hybrid witness with its own identity and pin, external rollback protection, then multi-Gateway freshness and runtime signing. No formal verification, production readiness, 72-hour hardware soak, equivalent-hardware benchmark or independent security review is claimed.

The opt-in successor uses a separately operated hybrid Witness. [Phase VII deployment and recovery](security-distributed-trust-phase7.md)
