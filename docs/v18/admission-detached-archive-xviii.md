# Detached Admission V2 segments

The archive stores the original public signed receipts and original signed seal from a completed
512-decision Admission V2 segment. Extraction requires a stopped or otherwise quiescent, independently pinned
V2 source. It opens the source read-only and replays its complete local history before copying a sealed segment.
It does not modify the source, publish a decision, acquire dispatch authority, or silently repair missing history.

Use the protected local operator functions in `src/security/execution-admission-v2-archive.ts`:

- `exportDetachedAdmissionV2Segment(store, segment, output)` writes one canonical, bounded artifact into a
  stable private POSIX custody directory with create-only semantics. It flushes and checks the written bytes
  and returns a SHA-256 digest. The recovery custodian must retain the exact SHA-256 independently of both copies
  and the live witness DB. This command creates evidence; it does not independently witness custody.
- `openDetachedAdmissionV2History(verification, pins)` accepts the independently retained V1 terminal,
  exact migration digest, witness roots/scopes and one to four ordered file/digest pins starting with segment 1.
  Each pin is mandatory. Read-back verifies exact bytes, all native hybrid receipt signatures, exact signed
  segment boundaries, predecessor receipts, seal chain and historical operation digests. It needs no live DB
  or private key. `lookup(owner)` returns the original receipt only for the exact owner and operation
  commitment. A missing result means only not present in the pinned segments; it is not permission to dispatch.
- The V2 Admission HTTPS service can opt in via `v2.archivePins`, each with an absolute `file` and `digest`.
  Before starting, it must verify the detached archive and match the hot store's closing signed seal and receipt.
  Inside the pinned archived range, a historical reply requires agreement between the authenticated hot
  lookup and detached membership. The result remains historical; it cannot return a fresh dispatch activation.
  A configured but unavailable or inconsistent archive does not fall back silently. The usual authentication,
  scope, reader floor, and claim commitment checks remain in force.

A deployment must keep the original hot rows, including the V1 prefix and every V2 segment. The archive is an
independent physical copy and a checked read path, not live segment eviction, distributed consensus, automatic
archival, or a completeness claim. One to four segments are accepted; the Admission V2 service retains its
existing maximum of 2,560 commitments. Signed artifacts created by the same witness and archive digests
stored alongside a common rollback snapshot are not an independent monotonic recovery anchor.

## Export from a stopped V2 service

Use the authorized read-only configuration and original V1 terminal receipt.
To export from a backup, supply the independently retained V2 receipt as well
when available. The destination must be a new file in the private custody
directory. Store the resulting digest in a separately managed pin. This
command neither activates a successor nor removes the source segment.

```bash
sigilrail pq execution-admission export-v2-segment /recovery/v2.sqlite /recovery/reader.json /recovery/scopes.json /recovery/v1-terminal.json 1 /custody/segment-1.json --retained-receipt /custody/current.json --json
```
