/** Compare the same TypeScript compiler and outputs, with and without incremental state. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cpus, availableParallelism, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';

const options = Object.fromEntries(process.argv.slice(2).map(argument => {
  const match = /^--(rounds|out|min-warm-speedup)=(.+)$/.exec(argument);
  if (!match) throw new Error('Use --rounds=N, --out=FILE or --min-warm-speedup=N');
  return [match[1], match[2]];
}));
const rounds = Number(options.rounds ?? 3);
const minWarm = Number(options['min-warm-speedup'] ?? 0);
if (!Number.isInteger(rounds) || rounds < 2 || rounds > 10 || !Number.isFinite(minWarm) || minWarm < 0) throw new Error('Invalid H1 benchmark bounds');
const root = resolve(import.meta.dirname, '..');
const compiler = join(root, 'node_modules/typescript/bin/tsc');
const version = JSON.parse(readFileSync(join(root, 'node_modules/typescript/package.json'), 'utf8')).version;
const ref = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
if (ref.status !== 0) throw new Error('H1 requires a Git checkout');
const lock = createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex');
const hash = (value) => createHash('sha256').update(value).digest('hex');

function emitHashes(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort()
    .map(path => [path, hash(readFileSync(join(dir, path)))]);
}

function compile(cwd, args, expectedErrors = false) {
  const before = performance.now();
  const result = spawnSync(process.execPath, [compiler, '--pretty', 'false', ...args], { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 1024 * 1024 });
  const ms = performance.now() - before;
  if (expectedErrors) {
    if (result.status !== 2 || !result.stdout.includes('error TS2322:')) throw new Error('TypeScript did not report the expected invalid assignment');
    return result.stdout.trim();
  }
  if (result.status !== 0) throw new Error('TypeScript failed: ' + (result.stderr || result.stdout || result.error?.message));
  return Math.round(ms * 100) / 100;
}

const work = mkdtempSync(join(root, '.h1-bench-'));
const samples = [];
let baseline;
try {
  cpSync(join(root, 'src'), join(work, 'src'), { recursive: true });
  cpSync(join(root, 'tsconfig.json'), join(work, 'tsconfig.json'));
  symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'), 'junction');
  const output = join(work, 'out');
  const cache = join(work, 'build.tsbuildinfo');
  const target = join(work, 'src/runtime/execution-observation.ts');
  const source = readFileSync(target);
  const modes = {
    full: ['--noEmit'],
    incremental: ['--noEmit', '--incremental', '--tsBuildInfoFile', cache],
  };
  const fullBuildMs = compile(work, ['--outDir', output]);
  const fullBuildArtifacts = emitHashes(output);
  if (!fullBuildArtifacts.length) throw new Error('Full build emitted no artifacts');
  for (let round = 0; round < rounds; round++) {
    // Alternate order; each mode uses the same source, compiler and flags except the cache.
    const order = round % 2 ? ['incremental', 'full'] : ['full', 'incremental'];
    const result = { round: round + 1, order };
    const diagnostics = {};
    for (const mode of order) {
      rmSync(cache, { force: true });
      writeFileSync(target, source);
      const coldMs = compile(work, modes[mode]), warmMs = compile(work, modes[mode]);
      appendFileSync(target, '\n// H1 benchmark: file-local documentation edit.\n');
      const editMs = compile(work, modes[mode]);
      if (round === 0) {
        appendFileSync(target, '\nconst h1BenchmarkDiagnostic: number = "not a number";\n');
        diagnostics[mode] = compile(work, modes[mode], true);
      }
      result[mode] = { coldMs, warmMs, editMs };
    }
    if (round === 0 && diagnostics.full !== diagnostics.incremental) {
      throw new Error('Full and incremental checking reported different diagnostics');
    }
    samples.push(result);
  }
  baseline = { fullBuildMs, fullBuildFiles: fullBuildArtifacts.length };
} finally { rmSync(work, { recursive: true, force: true }); }

const median = values => {
  const sorted = values.slice().sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
};
const medians = Object.fromEntries(['coldMs', 'warmMs', 'editMs'].map(stage => {
  const full = median(samples.map(sample => sample.full[stage]));
  const incremental = median(samples.map(sample => sample.incremental[stage]));
  return [stage, { full, incremental, ratio: full / incremental }];
}));
const report = { sha: ref.stdout.trim(), lockSha256: lock, node: process.version, typescript: version, platform: platform(),
  kernel: release(), arch: process.arch, model: cpus()[0]?.model, parallelism: availableParallelism(), memoryBytes: totalmem(),
  coldDefinition: 'fresh output and compiler cache; OS filesystem cache is not dropped',
  editDefinition: 'documentation-only edit plus separate identical failing diagnostic trial',
  ordering: 'alternating paired trials', mode: 'typecheck-only', diagnosticEquivalence: true, baseline, rounds, samples, medians };
const json = JSON.stringify(report, null, 2) + '\n';
if (options.out) writeFileSync(options.out, json, { flag: 'wx' });
process.stdout.write(json);
if (medians.warmMs.ratio < minWarm) process.exitCode = 1;
