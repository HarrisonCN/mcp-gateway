# Sigilrail Performance Ledger

Project Hypervelocity is part of every Sigilrail architecture phase. The
10,000× challenge is a research direction, not a promised result or a release
criterion. Compare compiler, startup, crypto, storage, protocol, scheduler
and strict end-to-end workloads separately. Never multiply local speedups
to infer system speedup.

## Contribution contract

1. Scan the current repository and pin both baseline and candidate commits.
2. Identify affected workloads and invariants before implementing. Record
   the profile and resource complexity whenever a hot path changes.
3. Build the change, establish functional/security equivalence and run
   relevant regression and performance tests before requesting review.
4. Compare equal work under the same security mode, hardware, runtime,
   dependencies, network/storage conditions, load and warmup. Keep cold,
   warm, incremental, component and end-to-end results distinct. Label
   unsupported or unmeasured scenarios instead of estimating an acceleration.
5. On each PR record the affected benchmark and link the raw runs and
   resulting CI. If no runtime, build or storage path changes, explain why
   no performance run is applicable. Keep larger performance experiments in
   separate PRs when that avoids contention with feature development.

No result is valid if it deletes functionality or weakens authorization,
including the final dispatch check, cryptographic strength, durability,
independent admission or required witnessing, history, tenant isolation,
resource bounds, necessary tests or release verification. Existing security
and production gates remain in force. Alternative languages, runtimes,
storage engines and hardware are open for investigation only when the
measured benefit and functional/security equivalence justify them.

## Entry template

| Field | Record |
|---|---|
| Baseline / candidate | Exact SHAs, dependencies, runtime, configuration and security mode |
| Workload / environment | Seed, sample count, data volume, concurrency, warmup, contact with real IO, hardware and OS |
| Bottleneck and strategy | Profile evidence, behavior changed, and complexity before / after at the measured scale |
| Timing and throughput | Raw samples, median and tails, throughput, errors / timeouts, uncertainty and comparison method |
| Resources | CPU, allocations / GC, RSS, event-loop lag and storage / network metrics when relevant |
| Equivalence | Expected artifacts and API behaviors; positive, negative, and security regression evidence |
| Outcome | Verified workload-specific ratio; remaining limits, unmeasured items and exact remote CI links |

## H1.0 / first local measurements

- **Baseline:** [df3b523](https://github.com/HarrisonCN/sigilrail/commit/df3b5230902381063656e971c78635a48d47331e).
  Tooling and candidate flags: [68e2d7a](https://github.com/HarrisonCN/sigilrail/commit/68e2d7ac90db86450a8e9f4165a932277d87e7c2), in [PR #318](https://github.com/HarrisonCN/sigilrail/pull/318).
  Subsequent governance documentation does not change benchmark or executable inputs.
- **Host and method:** Linux x64, Node 24.22.3 and TypeScript 5.9.3, same cloud
  host, three alternating paired builds. Not Gate B dedicated hardware.
  Reproduce with the [H1 harness](hypervelocity-h1.md).
- **Local type checking, no change:** full median 6.94 s; optional cached
  check 1.56 s, **4.45×** for this workload. Cold cache 6.77 → 7.14 s; one
  documentation-only source edit 6.69 → 6.83 s. Both modes correctly
  reported the same deliberate error. This skips redundant analysis only
  when TypeScript can reuse unchanged state. Runtime complexity is unchanged.
- **Full build:** one observed baseline 8.56 s, 1,040 emitted files; production
  build unchanged. Experimental incremental emission was not adopted after
  declaration bytes diverged following an edit. See the [paired emitter diagnostic](h1-emitter-equivalence.md) for reproduction.
- **Gateway baseline:** 4,000 local memory-store requests, seed 42, concurrency
  16, 997.58 req/s, p99 43.07 ms and zero unexpected errors. A baseline, not a
  strict-mode or before/after speedup. Five cold startup samples yield median
  268 ms (minimal) and 383.7 ms (all features); these are different configs.
- **Admission V1 baseline:** 320 real POSIX SQLite transactions: claim p50/p99
  2.76/6.71 ms, historic lookup p50/p99 0.73/1.43 ms, total history replay
  156.85 ms, DB 1,789,952 bytes. The sampling profile found native signing,
  verifying and key imports ahead of SQLite opening.
- **Native public key reuse feasibility:** 0.369 → 0.337 ms/op median across five
  paired rounds for the same valid hybrid signature, **1.10×**. Both signatures
  still verified and six differential cases matched. This is a microbenchmark
  only; no production signer, verifier, storage or authorization changed.
- **Not measured as improvements:** full compile, full test suite, strict
  end-to-end runtime, memory delta, storage throughput, multicore, hardware
  comparison, long-running stability and other protocol profiles. No system
  acceleration factor or claim of 10,000×. Production Gates A–C are unchanged.


## XVIII / strict execution and Admission V2 replay

- [Strict Gateway workload](../v18/strict-gateway-benchmark.md) records real
  protected loopback Connect and GraphQL calls and their observed audit and
  admission progress. Its paced completion rate is not maximum throughput.
- [Admission V2 matrix and paired replay](admission-v2-replay-xviii.md) records
  signed history at different sizes and the public key import optimization.
  V1 results remain independent. Replay speedup applies to one verified
  history workload, not serving or authorization latency.

## XIX / H2 strict anchored concurrency

- **Production baseline:** [2de15e2](https://github.com/HarrisonCN/sigilrail/commit/2de15e20bb3557ef02ddf3ef2cb6ea4015509ee8).
  Runner and test changes only. Use `node bench/h2-strict-concurrent.mjs
  --concurrency 4 --samples 16 --out ./strict-h2-width4.json`. Widths 1/2/4
  start one wave every 650 ms when the previous wave has finished; width 8
  uses 1100 ms to respect the existing proof budgets. Do not compare widths
  as equal offered load or claim a saturated capacity.
- **Method:** actual loopback Gateway, Trust Authority and Witness, Execution
  Witness, migrated Admission V2, separate Recovery Anchor and Connect +
  non-idempotent GraphQL fixture processes. Native hybrid signatures, exact
  independent admission and recovery floor, continuous audit and unmodified
  runtime limits. Four serial warmups, then alternating waves; no timed
  retry. Successful effects are counted independently and must match
  accepted results; final audit coverage and fresh signed Recovery Anchor
  floor must agree with the Gateway.
- **Initial measured width 4:** 32 attempts, 8 accepted, 24 expected
  non-retryable admission-busy 429 responses, zero unexpected errors.
  4.608 s elapsed, 1.736 accepted ops/s (paced fixture observation).
  End-to-end P50/P95/P99: Connect 54.574/306.104/306.104 ms (n=3),
  GraphQL 54.124/86.352/86.352 ms (n=5). Such small tails are sample
  maxima, not reliable production quantiles. Admission floor 6→14 and
  independent execution checkpoint coverage 12→39.
- **Resources:** Linux x64, Node 24.22.3, OpenSSL 3.5.9, SQLite 3.54.1,
  AMD EPYC 9V74, effectively nine available threads. Gateway PID CPU
  700 ms, sampled peak RSS 195,448,832 bytes; separate Recovery Anchor
  PID CPU 170 ms and sampled peak RSS 124,854,272 bytes, 47 samples
  each. Colocated processes contend for host resources; CPU is not
  whole-system and sampled RSS is not VmHWM. Gateway event-loop delay,
  saturation and dedicated hardware are unmeasured.
- **Evidence boundaries:** early controlled fixture with no before/after
  runtime change, no speedup ratio. The benchmark does not establish a
  capacity limit, detached storage durability, independent production
  operations, or a release gate. It does not weaken policy to increase
  accepted throughput.

  Additional independent fixture runs (pace and sample sizes vary; elapsed
  runs through the final response, so short-run rates have end effects):

  | Width |  Attempted / accepted / expected refusal / unexpected | Elapsed | Achieved accepted/s | End-to-end P50/P95/P99 ms (Connect; GraphQL) | Gateway / Anchor sampled CPU ms | Gateway / Anchor sampled peak RSS bytes |
  |---:|---|---:|---:|---|---|---|
  | 1 | 16 / 16 / 0 / 0 | 9.794 s | 1.634 | 40.863/71.044/71.044 (n=8); 40.860/103.139/103.139 (n=8) | 1160 / 220 | 160,854,016 / 124,108,800 |
  | 2 | 16 / 8 / 8 / 0 | 4.591 s | 1.743 | 35.658/48.476/48.476 (n=4); 39.615/59.325/59.325 (n=4) | 370 / 130 | 173,625,344 / 124,882,944 |
  | 4, repeat | 32 / 8 / 24 / 0 | 4.605 s | 1.737 | 50.900/55.491/55.491 (n=4); 51.777/58.717/58.717 (n=4) | 470 / 80 | 174,366,720 / 123,531,264 |
  | 8 | 16 / 2 / 14 / 0 | 1.155 s | 1.731 | 66.623/66.623/66.623 (n=1); 54.473/54.473/54.473 (n=1) | 190 / 30 | 155,193,344 / 118,546,432 |

  Measured peak client in-flight matched the selected width on the
  parameterized runs. All expected refusals were admission-busy;
  there were no scheduler-queue-full responses in these samples. Each
  profile verified the independently signed recovery floor and audit
  catch-up. Do not rank concurrency levels by the rates or the single
  width-8 latency sample. The offered wave cadence and short-run
  timing denominators differ. The two width-4 runs also demonstrate
  tail variability at the same stated pace.

- **Separate startup diagnostic (not deployed):** draft [PR #326](https://github.com/HarrisonCN/sigilrail/pull/326),
  candidate [8a2d2b7](https://github.com/HarrisonCN/sigilrail/commit/8a2d2b7705e2f008afa63b02141252a82497c6ea)
  evaluated local startup with 1,024 signed receipts. Median wall
  466.86→458.65 ms (candidate faster in 6/9 pairs) and 493.27→468.95 ms
  (faster in 5/9) across two series. Both candidate median RSS readings
  increased. This independent startup experiment did not change H2's
  production source, has no end-to-end gain claim, and remains experimental.

### H2.1: offered-load pilot on the 18.0.0 runtime

- **Production baseline:** `23f67b7f96456c2bbe6f3afc363d5471be181edf`.
  **Harness measured:** `e9fc33cc287dfd87e57342e32e92eed38647d542`;
  the source runtime is unchanged. Lockfile SHA-256
  `3f8736b1c520ba925ea8b9237c4cebbdfbd01f42e83223ae0852362fbbbfe2da`.
  Shared Linux x64, AMD EPYC 9V74, Node 24.22.3, OpenSSL 3.5.9, SQLite
  3.54.1. Existing strict controls, real local TLS, storage and witnesses.
- Reproduce with `node bench/h2-strict-concurrent.mjs --mode open --rate 1 --concurrency 4 --samples 8 --out open1.json`.
  Open-loop uses a monotonic fixed arrival plan and records late and
  saturated client drops separately. Closed-loop replaces a slot when a
  request completes; legacy waves remain the default. No retry or
  backfilled arrivals. Raw JSON preserves offers, dispatch and completion
  times, successful and refused work, driver drops, and the difference
  between the offered window and post-window drain.
- **Pilot** (16 offers, 8 per protocol, maximum 4 client operations in flight):

  | Mode | Offered / dispatched / successful | Known refusals / unexpected errors | Connect / GraphQL success P99 | Assessment |
  |---|---:|---:|---:|---|
  | Open, 1/s | 16 / 16 / 16 | 0 / 0 | 76.795 / 46.951 ms | 1.00 successful op/s; integration assertions passed |
  | Open, 2/s | 16 / 16 / 16 | 0 / 0 | 65.635 / 43.746 ms | 2.00 successful ops/s; integration assertions passed |
  | Open, 4/s | 16 / 16 / 15 | 0 / 1 (503) | 50.880 / 43.327 ms | 3.75 successful ops/s observed; run failed |
  | Open, 8/s | 16 / 16 / 7 | 0 / 9 (503) | 51.444 / 67.518 ms | 3.49 successful ops/s observed; run failed |
  | Closed, width 4 | 16 / 16 / 2 | 9 / 5 (403) | 73.602 / n/a | Run failed; short burst, not sustained throughput |

  These saw no driver drops. For the passing 1/s pilot, Gateway / Anchor
  CPU were 1,270 / 140 ms, sampled peak RSS 157,384,704 / 123,985,920 bytes.
  CPU excludes other processes. Success-only tail estimates at this
  sample size are maxima, and raw arrival traces are needed to measure
  delay before dispatch. Failed runs are diagnostic only. This is not a
  production saturation ceiling, optimization multiplier, or gate pass.

**Rejected production candidate: cache the Admission V2 INSERT statement.**
Local candidate `4471912a46c491d5ee5056c102e979ef2f9068c3` reused one
statement on the already exclusive SQLite connection. Complexity is
unchanged; it avoids preparing the same SQL per record, without moving
transaction, signature or identity checks. Three counterbalanced pairs
(A/B, B/A, A/B) used the same `bench/h1-admission-v2.mjs 512` driver,
real signed V1 migration, 511 durable V2 commits per run, and subsequent
signed replay and exact historical lookup assertions. It did not test a
seal boundary or network load. All passed component assertions. All three
baseline builds had the same Admission V2 output digest
`86b735a8ceb981b74ea02b0990711afc45c9f51fdcd350eedefc239b7b8be9ff`;
the baseline ledger-only change during pair 3 did not change the build.

| Metric across runs | Baseline median | Candidate median |
|---|---:|---:|
| Claim wall time, 511 records | 1,026.03 ms | 1,090.11 ms |
| Per-claim P50 | 1.765 ms | 1.754 ms |
| Per-claim P99 | 4.753 ms | 6.597 ms |
| Claim CPU (user + system) | 1,107.21 ms | 1,172.93 ms |
| Peak process RSS | 189,948 KiB | 190,812 KiB |

Candidate was faster in one of three paired wall results. These shared-host
samples do not isolate causality or establish a confidence interval. There
was no repeatable throughput gain; the candidate is not in this PR's
production source. No broader security equivalence or E2E speedup claim.
