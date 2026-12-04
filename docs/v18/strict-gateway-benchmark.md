# Opt-in strict workload benchmark

Use the repository's existing real independent admission integration fixture to measure strict loopback workloads. From a clean checkout with its documented dependencies and native Ed25519 + ML-DSA-65 support, run this POSIX-shell command:

    SIGILRAIL_STRICT_BENCH=1 SIGILRAIL_STRICT_BENCH_JSON=./strict-observations.json \
      npm exec vitest -- run test/independent-admission-xv.test.ts -t strict-benchmark

Record the tested commit, any local fixture diff, CPU quota, filesystem, native libraries and package lock alongside each sample. The test only runs this measurement when explicitly enabled. The JSON path is optional, and the runner creates a new file and refuses to replace existing evidence. By default it alternates sixteen measured Connect and sixteen measured GraphQL calls, with two warmups per protocol. The sampler accepts SIGILRAIL_STRICT_BENCH_PER_PROTOCOL from 8 to 40.

The benchmark enables true strict behavior: a separate CLI Gateway process, authority, independent trust and checkpoint witnesses, migrated V2 admission service over pinned TLS, witnessed and hybrid-signed client challenges, retained admission floor, append-only execution records and real loopback Connect and instrumented GraphQL mutation fixtures. It uses the same fixed budgets as the integration fixture and a 500 ms checkpoint signing interval. Before recording, it commissions an independent audit checkpoint and runs real strict warmups. After recording, it checks that measured results executed exactly once in the two fixtures, the admission floor advanced, and witnessed audit coverage caught up. Publication may occur during the sample; waiting for the final checkpoint is not part of the call latency or timed throughput window. The measurement does not reach an admission segment boundary.

The workload is closed-loop, serial, alternates protocols, and uses a 160 ms minimum start-to-start interval. Each timed request has a single signed attempt. No retries hide errors. The sample reports nearest-rank P50/P95/P99 for successful challenge, client proof creation, call including response JSON consumption, and end-to-end operation; errors retain raw stage and HTTP status when available. Timed successful operations per second is achieved paced throughput, not maximum capacity.

On Linux, process CPU is the Gateway child PID's /proc/PID/stat CPU tick delta converted using CLK_TCK. The RSS read from /proc/PID/status includes only that process, and the peak is an observed sample, not the operating system high-water mark. Separate trust, admission, benchmark driver and upstreams are not included in those figures. They still contend for the same host's quota. Other platforms emit no PID attribution rather than substitute host measurements.

Treat these data as a small same-source fixture observation. Do not claim production SLOs, maximum throughput, hardware qualification, cross-platform performance, or multiplication of speed from them. Compare snapshots only when test source, fixture shape, pacing, security policies and runner constraints are held constant.


On the integrated shared-cloud candidate the 32 measured operations all
completed, with zero errors and final audit catch-up. Observed end-to-end
p50/p99: Connect 25.0/58.4 ms, GraphQL 25.2/39.6 ms. The precise paced
completion rate was 6.41 operations/sec (not saturation). The Gateway's
sampled peak RSS was 203 MB and its CPU time 0.80 s for this fixture.
On earlier identical-fixture reruns, observed tail values varied materially;
16 samples per protocol cannot support a reliable production p99.
