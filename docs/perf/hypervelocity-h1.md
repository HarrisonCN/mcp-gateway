# Hypervelocity H1: reproducible initial measurements

This phase measures the existing implementation before considering a runtime or
language migration. It adds no native dependency and changes neither runtime
behavior nor release build, type-checking, coverage, or security gates.

## Local incremental type checking

The command `npm run typecheck:dev` uses the same strict TypeScript settings as
the existing full type check, with an isolated local cache and **no artifact
emission**. An earlier experimental incremental emitter matched clean output,
but a documentation-only edit left byte differences in eight declarations.
This PR does not offer incremental artifact emission or change the full
release build. JS, declarations, declaration maps and source maps still come
from the existing uncached `npm run build` path.

## Reproduce the baseline

```bash
npm ci
npm run build
npm run bench:h1:build -- --rounds=3 --out=h1-build.json
node bench/kernel.mjs --runs 5
node --expose-gc bench/load.mjs --profile ci --json
node bench/h1-admission.mjs 320
```

The build benchmark leaves the checkout unmodified. It reports raw paired
trials for clean compiler state, an unchanged rebuild, and one identical
source edit. It alternates trial order, checks a full build, compares diagnostics
for the same deliberate type error, and records Node, compiler, host and lockfile.
“Cold” means fresh compiler metadata, not a cleared OS file cache. Use
`--min-warm-speedup=N` on a qualified fixed host if you want a nonzero exit
on a regression. CI and release criteria are not changed by this threshold.

The admission component benchmark uses real SQLite transactions with the
existing durability settings and native Ed25519 + ML-DSA-65. It reports raw
samples for claim, historical lookup, hybrid signing and hybrid verification.
It does not represent a strict Gateway execution, network latency or
Admission V2. The existing Gateway load test uses seed 42 and exercises real
local protocol IO; its memory-state profile is not interchangeable with
strict independent admission and continuous audit. Compare repeated runs of
the same workload and report error rates and tail latency together.

## Sample CPU and allocation profiles

```bash
mkdir -p h1-profiles
node --cpu-prof --cpu-prof-dir=h1-profiles --cpu-prof-name=compiler.cpuprofile \
  --heap-prof --heap-prof-dir=h1-profiles --heap-prof-name=compiler.heapprofile node_modules/typescript/bin/tsc
node --expose-gc --cpu-prof --cpu-prof-dir=h1-profiles --cpu-prof-name=gateway.cpuprofile \
  --heap-prof --heap-prof-dir=h1-profiles --heap-prof-name=gateway.heapprofile bench/load.mjs --profile ci --json
node bench/h1-flame.mjs h1-profiles/gateway.cpuprofile h1-profiles/gateway.svg "Gateway CI workload"
```

CPU profiles are samples, not instruction counts; elapsed CPU-profile
timestamps can also include idle time. V8 heap profiles show sampled
allocations, not a complete allocation count or peak RSS measurement.
Profiled runs locate hotspots; use separately run unprofiled measurements
for timing comparisons. Compare Node versions, workload, hardware and
security settings before reporting any multiplier.

## Acceptance boundary

This is an H1 starting point, not the complete performance matrix or a
fleet-scale performance claim. Optimizing a build does not speed up serving
requests. The existing release, soak, fixed-hardware comparison and
independent-review gates continue to apply. Do not select a native backend
until equivalent hot-path measurements show worthwhile net gains, including
FFI, failure behavior and distribution cost. No global performance target
is claimed from these experiments.

## Native key reuse feasibility probe

Run `node bench/h1-native-key-reuse.mjs` after the normal build. It compares
the current verifier with a small native KeyObject reuse prototype, both on
Node's Ed25519 and ML-DSA-65 provider. Both paths verify both signatures on
every measured valid message and reject wrong signatures, encoding and
algorithm in the differential fixtures. This tests immutable public-key
import overhead only; it does not cache or qualify current trust, implement
Rust FFI, or change any production trust or authorization path.
