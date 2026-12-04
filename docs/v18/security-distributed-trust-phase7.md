# Phase VII independent trust witness

## What runs

A POSIX Authority accepts scoped bearer-authenticated changes. A separately started Witness rechecks the Authority signature, pinned identity and epoch, normalized snapshot, predecessor receipt and allowed public-key transition. Its decision binds the Authority proof, terminal V1 receipt, scope, revision, predecessor, both key references, policy, observation time and algorithm suite. The existing document signer requires Ed25519 and ML-DSA-65 under a new signature context. The Witness requires the qualified native backend. Its statement covers state continuity and transition validity. Business authorization and identification of the original operator are performed by the Authority.

| Capability | Entry and evidence | Boundary |
|---|---|---|
| Independent hybrid publication | `pq witness init/start`, `src/security/witness-service.ts`, `witness-v2.ts`; `test/independent-witness-phase7.test.ts` | Experimental, loopback TLS 1.3, independently pinned service certificates and separate service credentials. Hybrid key exchange on these links is Unknown. |
| Anti-equivocation and recovery | `src/security/witness-log.ts`, protected local SQLite decision and high-water databases | Durable local commits, then a durable independent floor, before any signature leaves the service. Separate backup and administration are deployment requirements. |
| Authority migration and publication | `pq authority migrate/start`, `src/security/authority-publication.ts`, `durable-trust.ts` | V2 minimum stored transactionally. V1 history preserved in place. A strict service rechecks the independent witness for every authoritative read. |
| Durable retry | `POST /v1/transition` in migrated mode | An authenticated operator, scope and operation ID select one immutable request digest. State change and signed operation record commit together. Responses distinguish AwaitingWitness and Published. |
| Verification | `pq witness verify`, `pq witness status` | A historical signature and receipt chain establish integrity. Runtime eligibility additionally needs a fresh authenticated observation. |

### Provision a staging installation

1. Provision three private POSIX directories for the Authority database, Witness decision database, and Witness high-water database. Use separate service UIDs for the Authority and Witness. Put the high-water database on its own protected, independently backed-up local volume. The Witness needs write access to this volume. Administrators must prevent its restoration together with the decision database. Use SQLite-consistent backups. Path checks cannot establish administrative independence or defend against a malicious service UID.
2. Initialize the Phase VI Authority and its independent V1 pin. Stop the writer for migration, save a verified V1 backup and independently approve its exact terminal receipt. Obtain the actual public keys and identities from their custodians. Provision a new Witness key with `sigilrail pq keygen --native --alg ml-dsa-65 -o /private/witness/key`. Protect config, private keys and credential files with mode 0600. Create distinct random 32-byte base64url tokens for Witness submit, Witness read, and each Authority operator. Distribute only the relevant credentials. Use separate certificates with an IP SAN of 127.0.0.1 for the two TLS endpoints. The client verifies the certificate chain, address and exact provisioned certificate. Use a dedicated self-signed service certificate as the endpoint trust anchor.
3. Build the public `roots` object independently on each side. Set `domain`, `storeId`, `epoch`, `authorityId` (the V1 signer ID), `authorityPublicKey` (SPKI PEM), `witnessId`, `keyId`, `keyVersion`, `publicKey` (the hybrid public JSON from keygen) and `terminal: {revision,receiptDigest}`. Different Authority/Witness identities and different Ed25519 keys are compulsory. The independently obtained terminal receipt digest authorizes the V1-to-V2 boundary. Provision the new hybrid root out of band.
4. Write the Witness config with `roots`, `db`, `anchorDb`, `signingKeyFile`, `port`, `tls: {certFile,keyFile}`, `submitTokenSha256`, and `readTokenSha256`. Use absolute paths. Start it with the commands below. Initialization exclusively creates both databases. A partially completed initialization needs investigation before re-provisioning.
5. Keep the existing Authority configuration, add `tls: {certFile,keyFile}` and `independentWitness: {roots,endpoint: {port,caFile,tokenFile}}`. Here `caFile` contains the exact Witness certificate and `tokenFile` holds its submit token. Dry-run the migration on a copy first. Migration with `--commit` is an explicit minimum-version change. Older executables refuse this database. Never serve a V1 backup to clients whose policy requires V2.
6. Start the migrated Authority. An authenticated read of `GET /v2/current` or anchor-role `POST /v2/publish` reconciles the terminal. `GET /readyz` checks eligibility and `GET /healthz` checks liveness. After a successful mutation the Authority attempts immediate publication. The read-only Witness status command takes a private reader config with `{roots,endpoint}` and its own read credential. Witness `GET /v2/head` and `GET /v2/history/<revision>` return independently verifiable evidence.

```sh
sigilrail pq witness init /private/witness/config.json --json
sigilrail pq witness start /private/witness/config.json --json
sigilrail pq authority migrate /private/authority/config.json --json
sigilrail pq authority migrate /private/authority/config.json --commit --json
sigilrail pq authority start /private/authority/config.json --json
sigilrail pq witness status /private/reader/config.json --json
sigilrail pq witness verify terminal-publication.json --roots /private/reader/roots.json --json
sigilrail pq witness verify successor.json --roots /private/reader/roots.json --previous predecessor.json --previous-sha256 "$PREDECESSOR_FILE_SHA256" --json
```

### Failure and recovery semantics

| Interruption | Durable state and action |
|---|---|
| Before Authority commit | A retry must authenticate as the same operator and satisfy the original expected revision and digest. |
| After Authority commit, before Witness approval | Exactly one successor is staged. Retry the original operation, read the strict head, or call publish to reconcile. Store capacity is 128 revisions. Keep operation records for the lifetime of the epoch. |
| After Witness decision commit, before independent floor commit | The next Witness transaction verifies the signed successor and its predecessor against the floor and completes the missing anchor. The original signed bytes are retained. |
| After either reply is lost | The same candidate retrieves the persisted receipt. A conflicting candidate at the same revision is refused. Repeating the same operator request returns the committed revision. |
| Single database restore | A Witness below its separately retained floor refuses service. A restored Authority cannot publish an alternative or serve an older current state while the independent Witness is ahead. Preserve the files and recover the exact committed chain. |
| Coordinated rollback or signer compromise | Restoring both Witness stores and the Authority to matching old backups can defeat these controls. A privileged Witness account can alter both of its writable stores. Independent immutable archival evidence and incident handling remain operational responsibilities. |

The supported deployment is single-writer per role with a local filesystem. Configured service-to-service transport uses fixed IPv4 loopback, pinned TLS 1.3 and role credentials. Connections, HTTP headers, body length, request time, authenticated read/write rates, history bytes and revisions are bounded. The synchronous SQLite and crypto calls can still delay the event loop. Remote networking, threshold witnesses, safe history compaction, KMS/HSM qualification and independently measured production performance remain open.

### Reproduce the checks

```sh
npm ci
npm run typecheck
npm exec -- vitest run test/independent-witness-phase7.test.ts test/trust-authority-phase6.test.ts test/durable-trust-phase4.test.ts
```

The integration fixture provisions per-run certificates, private directories, independent signing keys and role credentials, and launches the CLI processes. It verifies a native ML-DSA signature using Noble, tests refusal of incomplete hybrid receipts and checks independent restoration of old database copies. Source and test references are for this branch. Existing RC.2 release assets precede Phase VI and VII.

Ed25519 follows RFC 8032. ML-DSA-65 follows FIPS 204. The NIST publication page tracks pending errata. The V2 envelope is a versioned Sigilrail application format. TLS on these service endpoints uses TLS 1.3; its negotiated group is outside the present evidence. [FIPS 204 and errata](https://csrc.nist.gov/pubs/fips/204/final) · [RFC 8032](https://www.rfc-editor.org/rfc/rfc8032) · [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446) · [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024)
