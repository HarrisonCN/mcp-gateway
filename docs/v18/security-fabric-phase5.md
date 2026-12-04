# Phase V: security fabric

## 5.0 — Durable trust hardening

The existing `pq trust apply`, `pq trust verify` and `pq audit verify --trust-db` use the same local SQLite implementation. Reads and updates now require DELETE journaling. An ordinary private, single-link rollback journal can still be recovered; WAL/SHM sidecars and unexpected rollback-journal paths are refused, not deleted. Inspection enables SQLite query-only mode without disabling SQLite's own journal recovery.

An on-disk revision must be the same canonical UTF-8 snapshot and receipt the writer emitted. The reader counts actual stored UTF-8 bytes against the replay budget and verifies the snapshot digest before parsing that snapshot. Normalized import input remains supported; no change to receipt v1, snapshot v1, offline audit v2, CLI arguments, or config schema v13. No migration is needed for DBs written by the supported writer.

| Boundary | Status | What this proves or does not prove |
|---|---|---|
| SQLite trust storage | Integration Verified | Exact pinned revision, canonical rows, mode and sidecar checks, one concurrent successor per local DB and recovery from a killed writer on tested Linux. |
| Manual Ed25519 witness | Implemented | Validates signature, identity, scope and predecessor snapshot. Import validity is not current authority. The exact current receipt and its pin must be obtained independently. A clock timestamp and a maximum DB revision do not establish freshness. |
| Offline Audit V2 | Implemented | Can use the locally replayed trust state; an independent audit checkpoint anchor is separate from the trust witness. Log completeness remains unknown. No online audit writes. |
| Runtime crypto policy | Runtime Integrated (MCP upstream) | Connection-level evidence for the configured upstream path; not tenant/request-level trust authorization. |
| Trust Authority, compaction, hybrid witness, freshness, distributed signing/revocation | Planned | No authority server, network lease, automated distribution, or validated compaction is added by 5.0. |
| Windows, NFS, shared mounts, multi-region failover | Unsupported / not qualified | No equivalent Windows security contract, distributed lock or failover guarantee. |

## Assumptions and recovery

All ancestor directories and processes with the operator UID must be trusted. Path checks are not an atomic open of a prevalidated file descriptor: SQLite may open and recover journals itself. Do not rely on these checks to defend against an operator or another same-UID process actively replacing files. Keep the witness root, latest receipt and pins outside the DB restore boundary. A restore that also rolls back the independent pin can still accept an older authentic state.

Use a protected local directory and SQLite-consistent backups. An unexpected sidecar or noncanonical row is a recovery incident: stop writers, preserve the DB and sidecars for diagnosis, and restore an approved backup. Reapply witnessed successors in order and verify against the exact externally pinned current receipt. Do not delete journals or lower a pin to make a restored DB pass. Replay is still synchronous and caps out at the existing 128 revisions, 32 MiB logical history budget and 2048 public records per snapshot. This is not a bound on SQLite's total native work or disk pages.

Run the known-behavior checks with `npm exec -- vitest run test/durable-trust-phase4.test.ts`. This is not cross-platform qualification, formal verification or an independent review. Gate A (72-hour dedicated hardware), Gate B (fixed-hardware performance) and Gate C (independent audit) remain open.

Next: introduce an independently administered single-writer authority that validates transitions before issuing receipts, pairs authoritative reads with explicit freshness checks, and can never silently fork on restore. Do not archive terminal key history until a separately witnessed compaction boundary demonstrably preserves permanent denial of retired key components where required by policy.

See [Phase VI operational trust authority](security-authority-phase6.md) for the local service, manual release pin, and remaining witness limits.

The opt-in successor uses a separately operated hybrid Witness. [Phase VII deployment and recovery](security-distributed-trust-phase7.md)
