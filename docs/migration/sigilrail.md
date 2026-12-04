# Renaming to Sigilrail

mcp-gateway is now **Sigilrail**: *The Trust Layer for AI Agents.* This page lists what changes with the name, what
deliberately stays the same, and how the published artifacts (npm package, CLI, container image, Pages site, cosign
identity) move over without breaking existing users.

**Nothing you run today has to change.** The npm package, the `mcp-gateway` command, the container image, the config file
names, environment variables, metrics, Kubernetes resources and every protocol identifier keep working under their
current names.

## What changes now

| Area | Before | After | Notes |
|---|---|---|---|
| Project name | mcp-gateway | Sigilrail | README, docs, dashboard and portal titles, Docker image labels |
| GitHub repository | `HarrisonCN/mcp-gateway` | `HarrisonCN/sigilrail` | Renamed in place. History, issues, PRs, releases and tags are kept, and GitHub redirects the old URLs. |
| CLI | `mcp-gateway` | `sigilrail` and `mcp-gateway` | Both commands run the same binary. `sigilrail` ships with the first npm release after the rename. |
| Package metadata | repository, homepage, bugs → old repo | → new repo | Needed so npm provenance matches the renamed repository |
| Live demo | `harrisoncn.github.io/mcp-gateway/` | `harrisoncn.github.io/sigilrail/` | GitHub does not redirect project Pages after a rename. The old address stops working. |
| Dashboard | mcp-gateway logo and title | Sigilrail logo, favicon and title | Local storage keys are unchanged, so saved keys and settings survive |
| Default developer portal title | "MCP Gateway developer portal" | "Sigilrail developer portal" | Only when `portal.title` is not set |

## What stays the same, and why

These names are part of a protocol, a persisted format or a deployment contract. Changing them would break running
deployments, stored data or signatures, so they are **not** renamed.

| Kept as is | Examples | Reason |
|---|---|---|
| npm package | `@winstonsayno/mcp-gateway`, `@winstonsayno/mcp-gateway-client` | Existing installs, lockfiles and `v14-lts` / `latest` channels |
| Container image | `ghcr.io/harrisoncn/mcp-gateway` | Existing pulls, Helm values and digests |
| Config files | `mcp-gateway.yml`, `.yaml`, `.json` | Config discovery |
| Environment variables | `MCP_GATEWAY_*` | Existing deployments |
| Metrics and traces | `mcp_gateway_*` metrics, OpenTelemetry service and scope names | Dashboards, alerts and recording rules |
| MCP `_meta` keys | `mcp-gateway/degraded`, `mcp-gateway/rollout`, `mcp-gateway/flags` and the rest | Clients read these keys |
| Signature domains | `mcp-gateway-identity`, `mcp-gateway-tool-manifest` | Cryptographic domain separation. Changing them would invalidate every existing signature and pin. |
| Kubernetes | API group `mcp-gateway.dev`, CRD `McpGateway`, field manager, labels, selectors, Helm chart name and resource names | Selectors are immutable, and renaming resources would recreate them |
| Plugin runtime | `Symbol.for('mcp-gateway.plugin.runtime')` | Plugin ABI |
| Config schema IDs | `$id` and titles in `schema/v12`, `schema/v13` | Editors and validators that pin these IDs |
| Audit database and dashboard storage keys | audit db file name, `mcp-gateway.*` local storage keys | Persisted data |
| MCP server info and API root `name` | `mcp-gateway` | Clients and tests that match on it |
| OAuth `resource_name`, agent identity issuer default | `mcp-gateway` | Tokens already issued |
| Go module path | `github.com/HarrisonCN/mcp-gateway/clients/go` | Existing imports and `clients/go/vX.Y.Z` tags. Resolves through GitHub's redirect. |
| History | `CHANGELOG.md`, release notes, release tags, versioned docs under `docs/v15`–`docs/v17` | Historical record. No tag is recreated, moved or deleted. |

## Migration plans (not yet done)

None of the steps below has been carried out. Each needs the maintainer's decision.

### npm: `@winstonsayno/sigilrail`

1. Publish `@winstonsayno/sigilrail` from the same source, with the same version numbers, after the stable 18.0 gates pass.
2. Keep publishing `@winstonsayno/mcp-gateway` with identical builds for at least one major version, so `latest` and
   `v14-lts` users are never broken.
3. Only after the new package has been available for a full release cycle, consider an `npm deprecate` *message* on the
   old name that points to the new one. Never unpublish old versions.
4. Until step 1 has happened, documentation installs `@winstonsayno/mcp-gateway`. The new package name is not advertised
   as available.

Both names were checked as unregistered on npm on 4 December 2026 (`@winstonsayno/sigilrail` and the unscoped
`sigilrail`). Nothing has been published under either.

#### How the two packages are built and published

[`scripts/npm-dual-pack.mjs`](../../scripts/npm-dual-pack.mjs) (`npm run pack:dual`) turns one build into two tarballs:
the normal `@winstonsayno/mcp-gateway` package, and the same files with only `name` in `package.json` changed to
`@winstonsayno/sigilrail`. It then unpacks both and fails if anything else differs. CI runs it on every pull request
(step "Package under both names" in the `Node 24` job), installs the new name in a scratch directory and runs both
`sigilrail` and `mcp-gateway`. CI never publishes.

When the maintainer decides to publish, from a clean checkout of the release commit:

```bash
npm ci && npm run build
npm run pack:dual                                  # pack and compare only
npm run pack:dual -- --publish --tag latest        # release gate, then old name, then new name
```

`--publish` runs [`scripts/release-gate.mjs`](../../scripts/release-gate.mjs) for the checked-out commit first and stops
with nothing published if the gate is refused. It publishes the old name before the new one, and skips a name whose
version is already on npm. `--otp <code>` passes a two-factor code to `npm publish`.

To publish an already released version under the new name without rebuilding it, take the tarball from npm:

```bash
npm run pack:dual -- --from @winstonsayno/mcp-gateway@17.1.2 --publish --tag latest --no-gate
```

This republishes the published files byte for byte and needs no build. Run it through `npm run` as shown, which also
works on Windows. Versions released before the rename do not contain the
`sigilrail` command, so `npx @winstonsayno/sigilrail` on such a version runs `mcp-gateway`.

The first version published under a new name also becomes its `latest` tag on npm, whatever `--tag` says. Publishing a
release candidate first would therefore make the release candidate the default install of `@winstonsayno/sigilrail`, so
the script refuses a prerelease as the first version unless `--allow-prerelease-first` is passed.

So the first publish of `@winstonsayno/sigilrail` is a manual `npm publish` by the maintainer. npm only lets a package
be connected to a GitHub Actions trusted publisher once it exists.

### CLI

`sigilrail` and `mcp-gateway` are two entries in `bin` that point to the same `dist/cli.js`. Help output uses the name you
invoked. `mcp-gateway` stays as an alias for the foreseeable future.

### Container image: `ghcr.io/harrisoncn/sigilrail`

1. Add a second tag target in the image workflow so each release is pushed to both `ghcr.io/harrisoncn/mcp-gateway` and
   `ghcr.io/harrisoncn/sigilrail`, with the same digest, SBOM and provenance.
2. Keep the old image name for at least one major version. The Helm chart's default `image.repository` stays on the old
   name until then.

### cosign identity

Images are signed keylessly by the repository's `docker.yml` workflow, so the signing identity contains the repository
name. Images built before the rename carry `HarrisonCN/mcp-gateway`, images built after it carry `HarrisonCN/sigilrail`.
Verification commands in the docs accept both:

```bash
cosign verify ghcr.io/harrisoncn/mcp-gateway:17.1.2 \
  --certificate-identity-regexp '^https://github.com/HarrisonCN/(mcp-gateway|sigilrail)/.github/workflows/docker.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Narrow the pattern to the one you expect if you pin by version.

### GitHub Pages

The demo is published by `.github/workflows/pages.yml`. After the repository rename it is served from
`https://harrisoncn.github.io/sigilrail/` once the workflow runs again (any push to `site/**` or `dashboard/**` on `main`, or a manual
run). The old `harrisoncn.github.io/mcp-gateway/` address stops working, because GitHub does not redirect project Pages.

### Domains

`sigilrail.dev`, `sigilrail.io` and `sigilrail.org` were considered as candidates. Their availability was not confirmed,
and no domain has been bought or configured.

### Redirects to keep

GitHub keeps redirecting `HarrisonCN/mcp-gateway` to `HarrisonCN/sigilrail` (web, git, API, Go module fetches) **as long
as no new repository named `mcp-gateway` is created under the same account.** Do not create one.

## Checklist for operators

- Nothing is required.
- Optional: update git remotes with `git remote set-url origin https://github.com/HarrisonCN/sigilrail.git`.
- Optional: once the new npm package is published, switch to it in a planned upgrade.
- If you verify images with an exact `--certificate-identity`, switch to the regular expression above before upgrading
  to an image built after the rename.
