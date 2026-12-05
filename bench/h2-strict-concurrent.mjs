/** Run one local strict anchored profile, never a production load test. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const command = 'node bench/h2-strict-concurrent.mjs --concurrency 4 --samples 16 --out ./strict-h2-width4.json';
if (process.argv.includes('--help')) {
  console.log(command + '\nConcurrency: 1, 2, 4 or 8; samples: 8–40 per protocol.\n--mode waves|closed|open; --rate 1–8 offers/s (open only); --out: optional exclusive-create raw JSON');
  process.exit(0);
}
const { values } = parseArgs({ options: {
  concurrency: { type: 'string', default: '4' },
  samples: { type: 'string', default: '16' },
  out: { type: 'string' },
  mode: { type: 'string', default: 'waves' },
  rate: { type: 'string' },
} });
if (!/^(1|2|4|8)$/.test(values.concurrency) || !/^(?:[89]|[1-3][0-9]|40)$/.test(values.samples) ||
    !['waves', 'closed', 'open'].includes(values.mode) ||
    (values.mode === 'open' ? !/^[1-8]$/.test(values.rate ?? '') : values.rate !== undefined) ||
    (values.out !== undefined && !values.out.trim())) {
  console.error('Invalid benchmark options. Example: ' + command);
  process.exit(2);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const env = { ...process.env, SIGILRAIL_ANCHORED_BENCH: '1', SIGILRAIL_ANCHORED_BENCH_CONCURRENCY: values.concurrency,
  SIGILRAIL_STRICT_BENCH_PER_PROTOCOL: values.samples, SIGILRAIL_ANCHORED_BENCH_MODE: values.mode,
  SIGILRAIL_ANCHORED_BENCH_RATE: values.rate ?? '' };
if (values.out) env.SIGILRAIL_STRICT_BENCH_JSON = resolve(values.out);
else delete env.SIGILRAIL_STRICT_BENCH_JSON;
const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'test/independent-admission-xv.test.ts',
  '-t', 'strict-anchored-concurrent', '--reporter=dot'], { cwd: root, env, stdio: 'inherit' });
if (result.error) console.error('Could not launch the local benchmark test:', result.error.code ?? 'unknown error');
process.exitCode = result.status ?? 1;
