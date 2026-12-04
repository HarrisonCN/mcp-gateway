/** Real Admission V2 SQLite component. Run npm ci && npm run build first. */
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, readFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const sizes = [1, 128, 512, 1024, 2048];
const path = fileURLToPath(import.meta.url);
const root = dirname(dirname(path));
const round = value => Math.round(value * 1e6) / 1e6;
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const summary = raw => {
  const values = [...raw].sort((a, b) => a - b);
  const out = { count: values.length };
  for (const p of [50, 95, 99, 100]) out['p' + p] = values.length ? round(values[Math.ceil(values.length * p / 100) - 1]) : null;
  return out;
};
const timed = (samples, f) => {
  const before = performance.now();
  const result = f();
  samples.push(performance.now() - before);
  return result;
};
const phase = f => {
  const before = process.cpuUsage(), now = performance.now();
  const result = f();
  const cpu = process.cpuUsage(before);
  return { result, cpuMs: { user: round(cpu.user / 1000), system: round(cpu.system / 1000) }, wallMs: round(performance.now() - now) };
};
const withoutResult = ({ result: _result, ...timing }) => timing;
const fileHash = file => createHash('sha256').update(readFileSync(file)).digest('hex');

if (process.platform === 'win32') throw new Error('Protected POSIX SQLite required');
if (process.argv[2] !== '--child') {
  const chosen = process.argv.length <= 2 ? sizes : process.argv.slice(2).map(Number);
  assert(chosen.length && new Set(chosen).size === chosen.length && chosen.every(n => sizes.includes(n)), 'Sizes: 1 128 512 1024 2048, distinct');
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  assert(git.status === 0, 'Run in a Git checkout');
  const dirtyPaths = spawnSync('git', ['status', '--porcelain', '--untracked-files=all', '--', 'src', 'package.json',
    'package-lock.json', 'tsconfig.json', relative(root, path)], { cwd: root, encoding: 'utf8' });
  assert(dirtyPaths.status === 0, 'Unable to record source status');
  const cases = [];
  for (const n of chosen) {
    // Separate processes isolate the max RSS readings; all on the same host/filesystem.
    const child = spawnSync(process.execPath, [path, '--child', String(n)], { cwd: root, encoding: 'utf8', timeout: 120_000 });
    if (child.status !== 0) throw new Error('Admission V2 size ' + n + ' failed: ' + (child.stderr || child.error || child.signal));
    cases.push(JSON.parse(child.stdout));
  }
  console.log(JSON.stringify({ suite: 'Sigilrail H1 Admission V2 SQLite storage component',
    measuredAt: new Date().toISOString(), gitCommit: git.stdout.trim(),
    sourceStatus: dirtyPaths.stdout.trim().split('\n').filter(Boolean),
    benchmarkSha256: fileHash(path), lockSha256: fileHash(join(root, 'package-lock.json')),
    distSha256: Object.fromEntries(['execution-admission', 'execution-admission-v2', 'pq'].map(name =>
      [name, fileHash(join(root, 'dist/security', name + '.js'))])),
    node: process.version, openssl: process.versions.openssl, platform: process.platform, arch: process.arch,
    cpuModel: cpus()[0]?.model, backend: 'native Ed25519 + ML-DSA-65; node:sqlite', sizes: chosen,
    method: { count: 'total signed receipts: one migrated V1 and n-1 V2 rows',
      migration: 'one real V1 receipt: freeze, archive, migrate and verify the returned migration pin',
      replay: 'five open/verify/status/close repetitions; OS cache not flushed; full native verification on every reopen',
      lookup: '1024 deterministic owner-scope lookups after an authenticated reopen, with terminal floor checked each time',
      claim: 'each durable V2 insertion once, including separate seal-event timings; crypto and fsync included',
      sealProbe: 'after the 2048-row snapshot, one additional commit to row 2049 closes the fourth segment; excluded from 2048 case RSS/timings',
      memory: 'per fresh process peak RSS; RSS units as reported by process.resourceUsage (KiB on Linux)',
      excluded: 'TLS and network, CLI parsing, application response attestation, external custody and dedicated-hardware qualification' },
    cases }, null, 2));
} else {
  const n = Number(process.argv[3]);
  assert(sizes.includes(n), 'Unsupported size');
  const { executionAdmissionOwner, executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission,
    verifyExecutionAdmissionReceipt } = await import('../dist/security/execution-admission.js');
  const { ADMISSION_SEGMENT_CAPACITY, migrateExecutionAdmissionV2, openExecutionAdmissionV2 } = await import('../dist/security/execution-admission-v2.js');
  const { hybridKeygen } = await import('../dist/security/pq.js');
  const { hash } = await import('../dist/security/witness-v2.js');
  const realTmp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(realTmp, 'sigilrail-h1-admission-v2-'));
  let writer;
  try {
    const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'bench', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' };
    const roots = { stream, publicKey: key.publicKey, witnessId: 'benchmark-v2' };
    const legacy = { roots, scopes: [scope], db: join(dir, 'v1.sqlite') };
    const claim = i => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
    const claims = Array.from({ length: n + (n === 2048 ? 1 : 0) }, (_, i) => claim(i));
    initializeExecutionAdmission(legacy);
    const seed = executionAdmissionTransaction(legacy, claims[0], undefined, key.privateKey);
    assert(seed.disposition === 'new' && seed.receipt?.payload.sequence === 1, 'Expected one real committed V1 receipt');
    verifyExecutionAdmissionReceipt(seed.receipt, roots, 1);
    const migrationFloor = { sequence: 1, digest: executionAdmissionReceiptDigest(seed.receipt) };
    const base = { ...legacy, db: join(dir, 'v2.sqlite'), migrationFloor };
    const migration = phase(() => migrateExecutionAdmissionV2(base, legacy.db, key.privateKey));
    assert(migration.result.sequence === 1 && /^[a-f0-9]{64}$/.test(migration.result.migrationDigest), 'V1 migration failed');
    const config = { ...base, expectedMigrationDigest: migration.result.migrationDigest };
    writer = openExecutionAdmissionV2(config, key.privateKey);
    const claimMs = [], noSealClaimMs = [], sealedClaims = [];
    let terminal = seed.receipt;
    const claimPhase = phase(() => {
      for (let i = 1; i < n; i++) {
        const step = timed(claimMs, () => writer.decide(claims[i], migrationFloor, true));
        assert(step.disposition === 'new' && step.receipt?.payload.sequence === i + 1, 'Wrong committed claim');
        terminal = step.receipt;
        if (i % ADMISSION_SEGMENT_CAPACITY === 0) sealedClaims.push({ sequence: i + 1, ms: round(claimMs.at(-1)) });
        else noSealClaimMs.push(claimMs.at(-1));
      }
    });
    const closedStatus = writer.status();
    const expectedSeals = Math.floor((n - 1) / ADMISSION_SEGMENT_CAPACITY);
    assert(closedStatus.sequence === n && closedStatus.sealedSegments === expectedSeals && !closedStatus.faulted, 'Wrong durable segment state');
    writer.close(); writer = undefined;
    const floor = { sequence: n, digest: executionAdmissionReceiptDigest(terminal) };
    const pinned = { ...config, retainedFloor: floor };
    const replayMs = [];
    const replayPhase = phase(() => {
      for (let i = 0; i < 5; i++) {
        const status = timed(replayMs, () => {
          const reader = openExecutionAdmissionV2(pinned, key.privateKey);
          try { return reader.status(); } finally { reader.close(); }
        });
        assert(status.sequence === n && status.sealedSegments === expectedSeals && status.retainedSequence === n &&
          status.manifestHead === closedStatus.manifestHead, 'Reopen failed its full-history check');
      }
    });
    writer = openExecutionAdmissionV2(pinned, key.privateKey);
    const ids = Array.from({ length: 1024 }, (_, i) => i * 769 % n);
    const queries = ids.map(i => executionAdmissionOwner(claims[i]));
    const lookupMs = [];
    const lookupPhase = phase(() => {
      for (let i = 0; i < queries.length; i++) {
        const hit = timed(lookupMs, () => writer.decide(queries[i], floor));
        assert(hit.disposition === 'historical' && hit.receipt?.payload.executionId === claims[ids[i]].executionId, 'Wrong lookup');
      }
    });
    const rssKiB = process.resourceUsage().maxRSS;
    const memory = process.memoryUsage();
    const dbBytes = statSync(base.db).size;
    let sealProbe = null;
    if (n === 2048) {
      const probe = phase(() => writer.decide(claims[n], floor, true));
      const next = probe.result.receipt;
      assert(probe.result.disposition === 'new' && next?.payload.sequence === n + 1 && writer.status().sealedSegments === 4,
        'Fourth segment did not seal');
      writer.close(); writer = undefined;
      const probeFloor = { sequence: n + 1, digest: executionAdmissionReceiptDigest(next) };
      const replay = phase(() => {
        const p = openExecutionAdmissionV2({ ...config, retainedFloor: probeFloor }, key.privateKey);
        try { return p.status(); } finally { p.close(); }
      });
      assert(replay.result.sequence === n + 1 && replay.result.sealedSegments === 4, 'Fourth seal did not survive replay');
      sealProbe = { sequence: n + 1, sealedSegments: 4, write: withoutResult(probe), replay: withoutResult(replay) };
    }
    console.log(JSON.stringify({ size: n, v2Rows: n - 1, seals: expectedSeals, dbBytes, maxRssKiB: rssKiB, memoryBytes: memory,
      migration: withoutResult(migration), claim: { ...withoutResult(claimPhase), latencyMs: summary(claimMs),
        withoutSealMs: summary(noSealClaimMs), sealedClaims },
      lookup: { ...withoutResult(lookupPhase), latencyMs: summary(lookupMs) },
      replay: { ...withoutResult(replayPhase), latencyMs: summary(replayMs), samplesMs: replayMs.map(round) }, sealProbe }));
  } finally { writer?.close(); rmSync(dir, { recursive: true, force: true }); }
}
