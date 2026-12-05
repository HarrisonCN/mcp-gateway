import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const workflow = readFileSync(new URL('../.github/workflows/release-bundle.yml', import.meta.url), 'utf8');

it('requires a downloaded archive digest match before and after draft promotion', () => {
  const promote = workflow.indexOf('gh release edit "$tag" --draft=false');
  const checkpoints = [...workflow.matchAll(/^ +verify_uploaded_archive$/gm)];
  expect(checkpoints).toHaveLength(2);
  expect(checkpoints[0]!.index).toBeLessThan(promote);
  expect(checkpoints[1]!.index).toBeGreaterThan(promote);
  expect(workflow).toContain('select(. == "18.0.0")');
});

it.skipIf(process.platform !== 'linux')('hashes fresh downloaded bytes and fails closed on mismatch or download error', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'sigilrail-readback-'));
  try {
    const fn = workflow.match(/^ {10}verify_uploaded_archive\(\) \{[\s\S]*?^ {10}\}/m)?.[0];
    expect(fn).toBeDefined();
    const localInput = 'attested fixture bytes';
    const expected = createHash('sha256').update(localInput).digest('hex');
    writeFileSync(join(sandbox, 'package.tgz'), localInput);
    const script = [
      'set -euo pipefail',
      'cd "$RUNNER_TEMP"',
      'tag=v18.0.0 archive=package.tgz GITHUB_REPOSITORY=HarrisonCN/sigilrail',
      // Model only the transport. SHA-256, Bash failure handling, and workspace
      // isolation are exercised by the actual workflow implementation.
      'timeout() { shift; "$@"; }',
      'gh() { [[ "$*" == "release download v18.0.0 --repo HarrisonCN/sigilrail --pattern package.tgz --dir "* ]]; [[ ! -e "${!#}/package.tgz" ]]; [[ "$MODE" != "unavailable" ]] || return 7; printf %s "$DOWNLOADED" > "${!#}/package.tgz"; }',
      fn,
      'verify_uploaded_archive',
    ].join('\n');
    const run = (downloaded: string, mode = 'ok') => spawnSync('bash', ['-c', script], {
      env: { ...process.env, RUNNER_TEMP: sandbox, expected, DOWNLOADED: downloaded, MODE: mode }, encoding: 'utf8',
    });
    expect(run(localInput).status).toBe(0);
    expect(run('changed remote bytes').status).not.toBe(0);
    expect(run(localInput, 'unavailable').status).not.toBe(0);
    expect(readFileSync(join(sandbox, 'package.tgz'), 'utf8')).toBe(localInput);
  } finally { rmSync(sandbox, { recursive: true, force: true }); }
});
