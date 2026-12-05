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

## Bounded offline cutover (POSIX)

For controlled maintenance, the library entry point
`activateExecutionAdmissionV2Archive(sourceConfig, successorPath)` accepts a complete V2
source, the independently retained **exact current terminal** and migration pins, and a
nonempty contiguous array of independently retained `archivePins`. Stop all witness
writers before calling it. The same operation is available offline through the explicit
`--confirm-freeze` CLI option. The reader profile supplies public roots and the migration
digest; a private signing key is not needed. Create the private `pins.json` in independent
custody as an ordered array of objects with absolute `file` paths and corresponding
`digest` values (the exact SHA-256 digests returned by export).

```bash
sigilrail pq execution-admission activate-v2-archive /recovery/v2.sqlite /recovery/reader.json /recovery/scopes.json /recovery/v1-terminal.json /custody/current.json /custody/pins.json /recovery/successor.sqlite --confirm-freeze --json
```

Without confirmation the command does not touch either database. With confirmation,
a failed command requires checking whether the source has already frozen before any
attempt to restart a writer. The operation acquires the original SQLite exclusive lock,
validates that the detached prefix matches the signed local history, and builds a new
database in a private staging directory. The staged successor contains the V1 history
and only the V2 hot tail, not detached records or seals. Its verified replay must match
every original receipt digest and seal before the original is frozen. It then
transactionally freezes the source before publishing the successor create-only. There is
no overwrite or unfreeze operation. A failure at or after freeze may leave no usable
successor; do not retry using an older copy or remove the freeze. Recover under a
separate reviewed procedure and independently verified latest receipt.

Configure the service with only the published successor, retain the terminal pin, and
provide the same ordered archive content pins. On each restart it authenticates the
detached bytes and joins the exact records into the historical index together with the
V1 rows and hot tail. Missing archives, mismatched pins, or discontinuous history block
startup. Archive files are startup inputs, not read on every individual operation;
deletion after verification is detected on the next recovery/startup. A historical
lookup or claim returns the original receipt and cannot activate it again.

The exclusivity guarantee covers the supported writer and offline cutover on the
original protected POSIX file (and create-only successor); it does not cover writable
backup clones, arbitrary SQLite edits, multiple independent signers with the same key,
unsupported tooling, or inconsistent storage. Forbid reintroducing a writable
pre-freeze source in deployment and keep the artifacts under independent custody.
The capacity limit is unchanged. This is a manual maintenance operation, not an unattended
migration, consensus mechanism, or qualification of all crash points.

### Interrupted cutover with a recorded rotation

For new cutovers using the resumable marker, if publication is interrupted after
the source was frozen, keep the service stopped and repeat the **same**
`activate-v2-archive` command with the original absolute source and destination,
independently retained terminal, migration pin, and ordered archive byte pins.
The CLI re-verifies the frozen source, reconstructs the exact successor if needed,
and never overwrites an existing file. If publication already succeeded but the
reply was lost, it verifies the existing quiescent successor and returns the
original terminal. The successor will not start from its staging or a different
path; a recovery copy must be verified and restored to its authorized path. A
different destination, changed pins, unverified existing
database, or previous-generation marker without a recorded rotation is refused.
Do not remove the freeze or treat a private staging file as the active database.
Do not remove the staging link manually: it blocks normal writers until the source
durably records publication. If the source already records publication and the
successor is missing, the CLI refuses to recreate it from the frozen source. This is offline recovery for a single
cutover with trusted private POSIX storage, not repeatable generations, capacity
expansion, or independent certification of the physical archive directory.

| Boundary | Durable state and refusal |
| --- | --- |
| Source freeze committed, publication not linked | The v2 cutover marker binds the exact receipt floor, directory pins, and canonical paths. The original writer remains frozen; only the recorded rotation can be resumed. |
| Successor linked, publication not recorded | Two verified hard links mark the file ineligible as a live SQLite writer. Resume verifies the exact staged projection, persists publication in the source, then removes only the staging alias. |
| Publication recorded, successor missing | Return recovery required. The frozen prefix cannot recreate a possibly newer active database. |

The cutover marker is part of the local trusted storage boundary, not a new
independent authority. This does not detect a coordinated rollback of all
custodians. The independent receipt anchor and independent byte pins retain
their existing scope.

### Further offline rotations within the V2 envelope

A successor with a recorded, path-bound cutover can itself be frozen by the same
activation command once it has an additional complete sealed segment. Export
that new hot segment with `export-v2-segment ... --archive-pins <current-pins>`
against the stopped successor. Keep the existing ordered archive list unchanged,
append the independently retained new pin, and use that full list with the new
retained terminal for activation. The operation must strictly extend the old
prefix. New markers bind the predecessor rotation, generation and old prefix;
frozen old-generation writers remain ineligible. Legacy marker v1 remains
readable but is not eligible for this repeated rotation command.

This enables multiple physical generations inside the original four-segment
Admission V2 and anchor capacity, not a larger protocol limit. New operators must
not use the physical archive pins as a substitute for independent receipt
anchoring. No independent archive-directory signing or cross-host fencing is asserted.
After a successor has itself been frozen, retrying its predecessor's original
activation command will refuse. It is not a query for the latest generation.

### Offline generation catalog evidence

For an existing path-bound successor, the internal
`inspectExecutionAdmissionV2Generation` API replays the original signed migration,
receipts and archive seals in a read-only transaction. It requires the caller's
migration pin, complete archive pins and an independently retained receipt floor
at or after cutover. It returns an **Observed** catalog that commits to the
Admission root, path hash, exact cutover endpoint, local predecessor rotation
metadata, and ordered archive content and signed seal digests. Hot signed appends
do not change the catalog digest; the separately reported verified head can
advance.

`verifyExecutionAdmissionV2Generation` additionally requires an externally
retained expected catalog digest. **MatchedExternalPin** means exact equality
with that supplied digest; it does not mean this implementation checked the
source of that digest, that this generation is the latest, or that a third party
approved it. Do not derive the expected digest from the database under review.
Keep the expected digest and current receipt floor in independent custody. An
observed catalog is not an independent catalog authority, a rotation permission,
or permission to dispatch. No wire protocol, activation sequence, writer rule
or receipt capacity changes as part of this evidence API.
