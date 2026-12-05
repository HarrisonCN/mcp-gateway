# Release gates

A release (GitHub release, npm publish, container images) is cut from the **merge commit on `main`** (for the
maintenance lines: the merge commit on `lts/12.x` / `lts/10.x`). Since 13.4.0 nothing is published unless the checks
that CI runs on that commit are green. The policy is machine-readable in
[`scripts/required-checks.json`](../scripts/required-checks.json) and enforced by
[`scripts/release-gate.mjs`](../scripts/release-gate.mjs):

```bash
node scripts/release-gate.mjs <merge-commit-sha> --wait 2400   # waits up to 40 min for running checks
```

Exit code 0 means the gate is open; 1 means refused (a required check missing, failed, cancelled or still running at
the deadline, or any other check failing); 2 means the check runs could not be read. The release scripts call it after
the merge and before they tag, create the GitHub release or run `npm publish`; a refused gate stops the release with
nothing published.

## Check provenance

Use the full 40-character commit SHA. A required success must come from the pinned SigilRail repository and
GitHub Actions App, from the configured workflow ID and path, on a same-repository push to an allowed release
branch. All required successes must share that branch, and the commit must still be reachable from it. The
Actions job, its run and attempt, and the commit check run must agree on their authenticated
identifiers and result. A job name, an unrelated GitHub App, and a manual or pull-request workflow alone cannot
satisfy a required check. Information-only exemptions apply only to their configured workflow producers.

The gate reads all pages of check runs, workflow runs, and matched jobs. It refuses incomplete, changing,
duplicated, or over-budget evidence and rechecks the inventories before opening. It selects a rerun by its
GitHub run and attempt, not timestamps provided by a check. A partial rerun may inherit unaffected prior jobs
of the same run; it must still expose the current attempt's jobs. The GitHub token must have `actions: read`
and `checks: read`. API requests have time and size limits. This proves CI provenance, not completion of
the external gates A/B/C.

## Required checks

Must exist on the release commit and conclude `success`:

| Check | Workflow | What it covers |
|---|---|---|
| `Node 24` | CI | audit, typecheck, full test suite with coverage thresholds, build, CLI smoke test, example validation, kernel benchmark guard (16.x: Node 24 only, `engines.node >= 24`; the 15.x / 14.x branches keep `Node 22` + `Node 24`) |
| `Supply chain (Trivy, SBOM)` | CI | Trivy on dependencies and the container image, image smoke test, SBOM |
| `Docs check` | CI | [`scripts/docs-check.ts`](../scripts/docs-check.ts): config snippets validated against schema v11, CLI commands and flags, links and anchors, image tags and version numbers (fails on stale versions) |
| `JS client (Node 20)` | CI | `@winstonsayno/mcp-gateway-client` tests and build |
| `JS client (Node 22)` | CI | idem |
| `JS client (Node 24)` | CI | idem |
| `Kotlin client` | CI | Kotlin client build and tests |
| `MCP compat matrix` | CI | official TypeScript / Python SDK clients x protocol revisions, upstream transports, Motionary E2E ([client compatibility](guides/client-compatibility.md); required since 13.7.0) |
| `Multi-instance reliability (real Redis)` | CI | two gateway instances on a real `redis-server` with TCP fault injection: session delete/cancel across instances, store reconnect (SELECT/AUTH before commands), re-publish after data loss (required since 13.8.0) |
| `Analyze (javascript-typescript)` | CodeQL | static analysis |

## Conditional checks

Path-filtered workflows: they may be absent on a commit that does not touch their paths, but when they ran they must
conclude `success` (or `skipped`):

| Check | Workflow | Runs when |
|---|---|---|
| `Lint and render chart` | Helm | `deploy/**` changes |
| `Load + faults (Node 24)` | Performance | gateway sources change (Node 22 on the 15.x / 14.x branches) |
| `Compose example boots` | Deployment examples | examples, deployment docs, chart, Dockerfile or sources change |
| `Kubernetes and Helm examples boot (kind)` | Deployment examples | idem |
| `Upgrade + security regressions (real Redis)` | CI | every CI run (14.9.0; conditional until it has run green on `main`, then required) |

## Everything else

Any other check run on the release commit that concludes `failure`, `cancelled`, `timed_out`, `action_required` or
`stale` refuses the gate too, except these informational ones: `Scorecard analysis` (OpenSSF Scorecard), `Module cost report` (Performance, 13.8.0: per-module cost report, report only), `Build site`
and `Deploy` (dashboard demo on GitHub Pages) and the post-release jobs `assets`, `image`, `npm`, `maven-central`
(they run *because* of the release).

A re-run that succeeds replaces the failed attempt (the most recent run of a check counts). After two failed re-runs
of the same infrastructure failure (registry rate limits, an arm64 emulation hang) the release is stopped and the
cause reported rather than retried further.

## After the release

Post-release workflows (`Docker image`, `Release assets`, `Publish clients`) are verified separately: GHCR tags and
digests, `cosign verify` of the image, and an install-and-start check of the npm package. They are not part of the
gate because they need the release to exist.

## Changing the policy

Add a job to `required` only once it has run green on `main`; rename entries together with the job. The test
`test/release-gate-13-4-0.test.ts` fails when a listed check is no longer a job name in the workflows or is missing
from this page.

## 17.0.0: released by owner decision with the gates open

17.0.0 (npm `latest`, 2026-10-15) was **released by owner decision; external security review and dedicated-hardware soak not yet performed**. The project owner decided the release and signed it
off; gates A (72 h soak on dedicated hardware), B (performance baseline on the same fixed hardware) and C (independent
external security review) below have **not** been passed for 15.0, 16.0 or 17.0 — they are not redefined, relaxed or
marked passed. The required CI checks above were green on the merge commit as for every release. Running A / B / C
against 17.x is still open work ([docs/v15/gates.md](v15/gates.md) describes how).

## Post-quantum development track

The stable 18.0 target retains the existing required Actions checks and gates A–C. Each verification record must
name the tested commit, workflow run, runtime and scope. The provider and transport tests qualify specific operations
and paths. A stable decision also needs the continuous 72-hour fault-injection soak on dedicated hardware, a
same-hardware comparison against the approved baseline and an independent security review with high findings closed.
Dedicated hardware and independent review evidence remain open. [Post-quantum security foundation](v18/security-foundation.md)

### 18.0.0 GitHub-only maintainer exception

The maintainer waived A, B and C for this one GitHub release. The dedicated-hardware
soak, equivalent fixed-hardware performance comparison and external audit
were not completed and are not represented as passed. This is not a
production qualification or a change to the default gates for future releases.
Only the verified Sigilrail tarball is published to GitHub; npm and container
channels remain unchanged. Deployment examples and the Helm chart keep their
existing registry version. The operator keeps its previous image tag until a
container is published for this version; set the workload image explicitly
if you intend to deploy a different build. The required Actions checks, exact source binding
and artifact attestation are not waived.

## v15 gates

15.0.0 ships only when these hold in addition to the required checks (roadmap; status in
[docs/v15/release-candidate.md](v15/release-candidate.md)):

How to run gates A / B / C, their criteria and what the maintainer has to provide: [docs/v15/gates.md](v15/gates.md)
(harness `scripts/gate-a.sh`, workflow `Gate A (72 h soak)` on a self-hosted runner).

1. **72 h soak** — workflow `Soak` (`.github/workflows/soak.yml`, `workflow_dispatch`) on a dedicated self-hosted runner
   (labels `self-hosted, linux, soak`; GitHub-hosted jobs stop after 6 h): `gh workflow run soak.yml -f duration=72h
   -f runner=soak -f baseline=13.3.0 -f baseline_duration=6h`. `scripts/soak.mjs` runs two instances sharing a real
   Redis (AOF, fsync always), steady load from three tenants plus cross-tenant attempts, and every 5 minutes one fault:
   kill -9 + restart of instance A, a 20 s partition between instance B and Redis, or a Redis kill + restart. It fails
   on any cross-tenant call that is allowed or reaches an upstream, any response carrying another tenant's data, and
   any non-idempotent call executed more than once (plain calls and durable task runs retried with the same
   Idempotency-Key).
2. **Baseline comparison** — the same harness, settings and machine with `--impl` pointing at 13.3.0: p95, p99,
   throughput, RSS growth (linear fit over the run, instance that is never killed) and recovery time per fault
   (`vsBaseline` in the report).
3. **External security review** of the release scope, high findings closed.
4. **Migration and rollback** 13.x / 14.x → 15 — CI job `Upgrade + security regressions (real Redis)` and
   `test/rc-migration-14-9-0.test.ts`.

A short soak (30–45 min) on a shared machine shows the harness and the invariants work; it is not the gate, and its
latency numbers are not comparable with a baseline measured at another time on a busy machine.

Phase VII requires process evidence for the Witness, Authority migration, and recovery on the candidate SHA. Gate A, Gate B and Gate C remain open. [Phase VII security boundaries](v18/security-distributed-trust-phase7.md)

Phase VIII.1 adds reproducible evidence for two Gateway processes, witnessed freshness, revocation of future dispatch, expired observation rejection and replica recovery. This is supplementary evidence and does not change A/B/C. [Phase VIII.1 security boundaries](v18/security-runtime-enforcement-phase8.md)
