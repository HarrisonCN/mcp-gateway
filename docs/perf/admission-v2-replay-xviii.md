# XVIII Admission V2 component qualification

## Scope and reproducibility

Build both checkouts with their existing `npm run build`. V1 is still measured
with the original benchmark. V2 is a separate workload, never a V1-to-V2
speedup comparison.

```bash
node bench/h1-admission-v2.mjs 1 128 512 1024 2048
node bench/h1-admission-v2-replay-compare.mjs /work/base /work/candidate
```

The matrix measures claims, history lookup, startup replay, and the cost of
writes that seal a segment. It uses real SQLite and hybrid signatures.
Sizes count the migrated V1 receipt plus V2 history. At size 1 there is no
V2 claim to measure. Each case runs in a separate process; at size 2,048 the
script additionally commits and replays the fourth seal at sequence 2,049.
This does not qualify the HTTPS service, Gateway throughput, or physical
archival transitions.

## Observations

Matrix base: [3f9a73c](https://github.com/HarrisonCN/sigilrail/commit/3f9a73cb30f167ba8ca5f85c231103cbaa047e1b).
Linux x64 / AMD EPYC 9V74, Node 24.22.3, OpenSSL 3.5.9, shared cloud machine.
At 2,048 receipts, p50 claim 1.993 ms, p99 claim 5.785 ms, p50 historical lookup
27.0 µs, p50 full replay 1.190 s over five samples, process peak RSS 345 MiB.
Replay p50 at 1 / 128 / 512 / 1,024 was 3.4 / 77.9 / 392.2 / 528.1 ms.
These samples are workload observations, not fixed-hardware thresholds.

Replay optimization base: [65a62a5](https://github.com/HarrisonCN/sigilrail/commit/65a62a5da6061839ac8c24bbb62508f7b4540336).
Each paired run used the same exact SQLite snapshot for baseline and
candidate: one V1 receipt, 2,048 V2 receipts and all four seals. In three
integrated seven-pair rounds, wall medians were **1,072 → 1,041**, **1,058 →
961**, and **1,028 → 897 ms** (1.03×, 1.10×, and 1.15×), with improvement in
16 of 21 pairs. CPU medians improved by 1.03×, 1.09×, and 1.12×. An earlier
isolated prototype sample observed 1.23×; it is not the final candidate's
result. Paired process RSS is contextual and not attributable to a single
implementation. The result applies to startup and offline recovery replay,
not claim throughput or ongoing Gateway requests. Verification remains O(n).

Replay imports the two native public KeyObjects once per verification pass
against the exact configured admission root. It still checks both signatures,
canonical encoding, purpose, scope, signed predecessors, the exact floor and
all required seals. Nothing caches an authorization result, signature
verdict, private key or trust lease. The differential test uses distinct
keys and messages and checks malformed, missing and incorrect signatures.
Historic V1 wire semantics and the V1 verifier are unchanged.

No production benchmark gate, platform qualification, physical archive limit,
or automatic independent anchoring is established by this change.
