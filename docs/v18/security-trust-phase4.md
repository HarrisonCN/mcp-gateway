# Phase IV.1: local durable trust with an independent receipt

## What runs today

`pq trust apply` imports a signed **public** trust snapshot into a protected SQLite database.
`pq trust verify` replays the bounded revision history and checks the newest receipt against the operator's
independently obtained current receipt. `pq audit verify` can use this database as its trust source; it still verifies
the existing offline v2 checkpoint format and does not write live audit entries or prove complete logs.

| Capability | Verified boundary |
|---|---|
| Local durable trust | SQLite on a canonical, owner-only directory on a supported POSIX local filesystem. An exclusive file bootstrap and immediate transaction prevent a partial or competing write from being accepted. |
| Independent witness input | Ed25519 receipt from an operator-approved, independently controlled signer. The CLI separately requires trusted hashes of the witness key file and the exact current receipt file. This is not a PQ witness or a witness daemon. |
| Recovery | Rejects an older valid SQLite copy when checked against the independently pinned current receipt, and refuses same-revision content divergence. A hot SQLite journal is rolled back on reopening. |
| Key history | Replays every accepted successor through the existing CAS rules. Historical audit verification checks known activation times, and remains unable to use revoked/compromised keys even with an older audit anchor. |
| Not delivered | Distributed consensus, automatic witness freshness, emergency revocation across gateways, provider-backed signing, live audit writing, request-level trust enforcement, Redis PQ TLS and tenant encryption. |

Do not place the authority, the only copy of the expected current receipt and its pin inside the DB's backup or
administrative boundary. A valid older signature replays if its own pin is also restored as if it were the newest:
**authenticity is not freshness**. Sigilrail does not use a timestamp, or the largest revision in SQLite, as current
authority. Revocation and provider state must be obtained independently before making a trusted recovery decision.

## Operator workflow

1. Create a dedicated, canonical local directory with mode 0700 owned by the operator. Keep SQLite and its journal together
   when operating on it; use an SQLite-consistent backup. Do not copy a live DB file as a backup.
2. Build the public snapshot and obtain the canonical digest with `pq trust digest`. This calculation alone does not grant trust.
   Use an independently controlled witness to authorize the next snapshot and issue its receipt.
3. Obtain the expected SHA-256 of both the witness public-key JSON and the **current** signed receipt through an independent
   trusted channel. The key JSON contains only the `ed25519` public SPKI PEM. Never generate the expected pins from the same
   untrusted bundle you are trying to validate.
4. Use `pq trust apply <snapshot>` with `--db`, `--domain`, `--store-id`, `--witness-id`, `--witness-key`,
   `--witness-key-sha256`, `--receipt` and `--receipt-sha256`. Use `--bootstrap` only for an exclusive new file and
   the witnessed revision 1. Replay an independently signed missing successor in sequence if the external witness is ahead;
   never decrease the expected verification pin just to reopen an old backup.
5. Use `pq trust verify` with the same authority options to verify what was committed. For an offline audit use
   `pq audit verify <checkpoints> --trust-db <file>` with the same witness options plus the expected stream,
   instance, domain, subject, and tenant if applicable. `--trust-db` and legacy `--trust` are mutually exclusive.

Receipt v1 signs the ASCII domain `sigilrail-trust-witness-receipt:v1`, a newline and the UTF-8 bytes of the
canonical JSON payload. See `trustReceiptSigningBytes` for the format. The payload binds the trust domain, store,
witness, revision, canonical snapshot digest, predecessor snapshot digest (null only at revision 1), and UTC
observation time. A snapshot digest covers its own domain prefix and normalized canonical public pins sorted by
selector. Operators must ensure the witness does not authorize conflicting successors.

## Failure and scope limits

Same-host writers serialize with SQLite `BEGIN IMMEDIATE`. Writes use DELETE journaling and FULL synchronous mode.
The tests exercise recovery from a killed writer on Linux; they do not prove resilience to every hardware or filesystem failure.
Do not place the store on NFS, shared unsafe mounts, or a path writable by a separate security principal. Windows is
not qualified for this provider. The store is bounded to 128 witnessed revisions and 32 MiB of authenticated history;
capacity exhaustion rejects updates. There is no compaction yet. Do not delete tombstones to free capacity.

A restore cannot reach trust beyond what the independent receipt pins. Conflicts, missing trust and unavailable
witness artifacts cause rejection, not fallback to legacy file trust. A valid witnessed trust history is not proof
of when a historical checkpoint was signed: the audit verifier separately requires an exact checkpoint observation for
historical-only keys. Stable release gates remain open: dedicated hardware soak, equivalent-hardware benchmarks and
independent security review.

See [Phase V durable trust hardening](security-fabric-phase5.md) for the updated
SQLite recovery assumptions, canonical storage rules, and current limits.

The opt-in successor uses a separately operated hybrid Witness. [Phase VII deployment and recovery](security-distributed-trust-phase7.md)
