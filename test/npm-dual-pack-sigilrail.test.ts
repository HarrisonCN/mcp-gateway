/** Sigilrail rename: the npm package is published under both names from one build (scripts/npm-dual-pack.mjs). */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
// @ts-expect-error plain ESM script without types
import { renameManifest, comparePackages, main, npmInvocation, OLD_NAME, NEW_NAME } from '../scripts/npm-dual-pack.mjs';

const manifest = (name: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name, version: '1.2.3', bin: { 'mcp-gateway': 'dist/cli.js', sigilrail: 'dist/cli.js' }, ...extra }, null, 2) + '\n';

describe('npm dual pack', () => {
  let dir: string;
  const pkg = (sub: string, files: Record<string, string>) => {
    const d = join(dir, sub);
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(d, f, '..'), { recursive: true });
      writeFileSync(join(d, f), body);
    }
    return d;
  };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dual-pack-test-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('targets the names in the migration plan', () => {
    expect(OLD_NAME).toBe('@winstonsayno/mcp-gateway');
    expect(NEW_NAME).toBe('@winstonsayno/sigilrail');
  });

  it('changes only the name and keeps key order and formatting', () => {
    const out = renameManifest(manifest(OLD_NAME));
    expect(out).toBe(manifest(NEW_NAME));
  });

  it('refuses a manifest that is not the old package', () => {
    expect(() => renameManifest(manifest('something-else'))).toThrow(/expected "@winstonsayno\/mcp-gateway"/);
  });

  it('accepts two packages that differ only in package.json name', () => {
    const a = pkg('a', { 'package.json': manifest(OLD_NAME), 'dist/cli.js': 'x' });
    const b = pkg('b', { 'package.json': manifest(NEW_NAME), 'dist/cli.js': 'x' });
    expect(comparePackages(a, b)).toEqual([]);
  });

  it('reports any other difference', () => {
    const a = pkg('a', { 'package.json': manifest(OLD_NAME), 'dist/cli.js': 'x', 'dist/only-old.js': '' });
    const b = pkg('b', { 'package.json': manifest(NEW_NAME, { version: '1.2.4' }), 'dist/cli.js': 'y', 'dist/only-new.js': '' });
    expect(comparePackages(a, b).sort()).toEqual([
      'content differs: dist/cli.js',
      `only in ${OLD_NAME}: dist/only-old.js`,
      `only in ${NEW_NAME}: dist/only-new.js`,
      'package.json field "version" differs',
    ]);
  });

  it('starts npm in a way that works on Windows too', () => {
    const viaRun = npmInvocation(['pack'], {}, { npm_execpath: '/x/npm/bin/npm-cli.js' }, 'win32');
    expect(viaRun).toEqual([process.execPath, ['/x/npm/bin/npm-cli.js', 'pack'], {}]);
    expect(() => npmInvocation(['pack', 'C:\\Users\\A B\\x.tgz'], {}, {}, 'win32')).toThrow(/npm run pack:dual/);
    const safePath = 'C:\\Users\\A B\\x.tgz';
    expect(npmInvocation(['pack', safePath], {}, { npm_execpath: 'C:/npm/bin/npm-cli.js' }, 'win32'))
      .toEqual([process.execPath, ['C:/npm/bin/npm-cli.js', 'pack', safePath], {}]);
    expect(npmInvocation(['pack'], {}, {}, 'linux')).toEqual(['npm', ['pack'], {}]);
  });

  it('rejects publishing, exceptions and bad arguments before doing any work', async () => {
    for (const args of [['--publish', '--tag', 'latest'], ['--no-gate'], ['--allow-prerelease-first'], ['--bogus'], ['--from'],
      ['--manifest', '--tag', 'pq-rc', '--from', 'local.tgz', '--out', dir]]) expect(await main(args)).toBe(2);

  });
});
