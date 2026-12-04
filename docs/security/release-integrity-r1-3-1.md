# R1.3.1 release bundle integrity

The dual package utility builds artifacts only. It never writes to npm and rejects `--publish`, `--no-gate`,
and `--allow-prerelease-first`. No release or tag is migrated automatically. A local `--from` archive
is pack-only; it is not release provenance. A historical registry migration must have its own reviewed workflow.

## Prepare the approved commit

Dispatch the [Prepare verified npm release bundle](../../.github/workflows/release-bundle.yml) workflow on `main`
with its exact approved full commit SHA and channel. The workflow compares the input against that specific run's
checkout, requires an empty worktree and no previous `dist`, checks existing release gates, installs from
the committed lockfile with install scripts disabled, builds, then packs under both fixed names. A separate
minimal job downloads the immutable artifact by ID and attests it; no build installs run with attestation credentials. It produces no npm publication. A failing
or incomplete preparation is not production approval.

The paired archives are parsed in memory with limits before writing files. Only regular, bounded npm entries
with accepted portable paths/modes are used; symlinks, hardlinks, collision-prone names and unrecognized tar
extensions are not accepted. The repack must retain identical file bytes and executable modes except the
package name. Private temporary files are cleaned on normal completion and caught failure. Existing output
files are never overwritten. After abrupt process termination an orphaned private temporary directory may
require manual cleanup.

The release manifest binds the repository, exact commit and tree, lockfile SHA-256, channel, version, Node
and runner metadata, package names, normalized file/mode inventories, build output digests, tarball SHA-256,
SHA-512 and npm integrity. GitHub attestations cover the manifest and both actual tarball subjects. A plain
manifest or local hash is **not** a substitute for this provenance; output equality is not a reproducible-build claim.

## Verify the three artifacts

From a trusted checkout holding the approved Git commit, install development dependencies via `npm ci`.
Download the bundle from its identified workflow run to a private directory. Use a recent GitHub CLI able
to verify artifact attestations.

```bash
node scripts/npm-verify-release.mjs "$BUNDLE_DIRECTORY" "$APPROVED_SHA" pq-rc
node scripts/npm-verify-release.mjs "$BUNDLE_DIRECTORY" "$APPROVED_SHA" pq-rc --verify-registry
```

The verifier pins the exact SHA and main ref and verifies attestations against the designated repository
and workflow. It checks the source tree and lock from Git, then compares the actual tarball identities and
byte/mode digests. Registry verification is optional and read-only; it checks exact version metadata,
downloads the corresponding same-origin tarball without redirects, checks SRI against the bundle, and
validates the channel. It treats missing versions, failures and mismatches differently. Existing artifacts
are not silently skipped or treated as identical. Pair status explicitly distinguishes both absent, legacy only,
and both verified; renamed-only is refused. npm publication provenance is reported as unverified;
GitHub artifact provenance does not automatically imply npm publication provenance.

The SemVer policy reserves `pq-rc` for RC and will not accept them for `latest`. Alpha, beta and canary labels
map to their like-named channels; stable uses `latest` or the explicit matching `vMAJOR-MINOR` line. The packer
does not attempt a first publication, apply tag repair, or resume a partial release. Registry visibility,
two-phase staging, first-version behavior and partial publication recovery still require a separately
approved integration. This is safe preparation and verification, not production release authorization.

The separate legacy GitHub Release assets workflow now checks tagged source, the existing gate and the
prerelease flag, and refuses to overwrite assets. It still runs after a GitHub Release is published and
does not upload the attested pair. This workflow does not attest or authorize independently triggered
container/client builds.
