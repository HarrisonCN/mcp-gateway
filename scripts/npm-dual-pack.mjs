#!/usr/bin/env node
/**
 * Dual npm package (Sigilrail rename): one build, published under both names.
 *
 *   node scripts/npm-dual-pack.mjs [--from <tgz | npm spec>] [--out <dir>] [--json]
 *   node scripts/npm-dual-pack.mjs --publish --tag <dist-tag> [--from …] [--otp <code>] [--no-gate]
 *
 * The plan in docs/migration/sigilrail.md: `@winstonsayno/sigilrail` is published from the same source, with the same
 * version numbers and identical builds as `@winstonsayno/mcp-gateway`, which keeps being published for at least one
 * major version. This script makes that mechanical so the two packages cannot drift:
 *
 *   1. Source tarball. By default `npm pack` of this checkout (run `npm run build` first). With `--from` it takes an
 *      existing tarball, or an npm spec such as `@winstonsayno/mcp-gateway@17.1.2`, which `npm pack` downloads from
 *      the registry, so an already published version can be republished under the new name byte for byte.
 *   2. The tarball is unpacked, `name` in package.json is changed to the new name and nothing else, and it is packed
 *      again with lifecycle scripts disabled.
 *   3. Both tarballs are compared: the same file list, every file byte-identical except package.json, and package.json
 *      identical except `name`. Any other difference fails.
 *
 * Without `--publish` nothing is published (this is what CI runs). With `--publish` the release gate
 * (scripts/release-gate.mjs, for the HEAD commit) must be open unless `--no-gate` is passed (for `--from` an
 * already published version), then the old name is published first and the new name second, each skipped when that
 * version already exists. Publishing the old name first means a failure never leaves the new package ahead of it.
 *
 * A prerelease (a version with "-") is never the first version of the new package unless --allow-prerelease-first is
 * given, because npm makes a package's first version its `latest` whatever --tag says.
 *
 * Exit 0 = ok, 1 = verification or publish failed, 2 = usage error.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, copyFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';

export const OLD_NAME = '@winstonsayno/mcp-gateway';
export const NEW_NAME = '@winstonsayno/sigilrail';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Change only `name`, keeping key order, two-space indent and the trailing newline npm writes. */
export function renameManifest(text, from = OLD_NAME, to = NEW_NAME) {
  const pkg = JSON.parse(text);
  if (pkg.name !== from) throw new Error(`package.json name is "${pkg.name}", expected "${from}"`);
  pkg.name = to;
  return JSON.stringify(pkg, null, 2) + '\n';
}

/** Differences between two unpacked packages, ignoring `name` in package.json. Empty = identical builds. */
export function comparePackages(a, b, files = (d) => listFiles(d)) {
  const fa = files(a);
  const fb = files(b);
  const problems = [];
  for (const f of fa) if (!fb.includes(f)) problems.push(`only in ${OLD_NAME}: ${f}`);
  for (const f of fb) if (!fa.includes(f)) problems.push(`only in ${NEW_NAME}: ${f}`);
  for (const f of fa.filter((x) => fb.includes(x))) {
    if (f === 'package.json') {
      const pa = JSON.parse(readFileSync(join(a, f), 'utf8'));
      const pb = JSON.parse(readFileSync(join(b, f), 'utf8'));
      const keys = new Set([...Object.keys(pa), ...Object.keys(pb)]);
      for (const k of keys) {
        if (k === 'name') continue;
        if (JSON.stringify(pa[k]) !== JSON.stringify(pb[k])) problems.push(`package.json field "${k}" differs`);
      }
    } else if (sha256(join(a, f)) !== sha256(join(b, f))) {
      problems.push(`content differs: ${f}`);
    }
  }
  return problems;
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...listFiles(p, base));
    else out.push(relative(base, p).split('\\').join('/'));
  }
  return out.sort();
}

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function run(cmd, args, opts = {}) {
  if (cmd === 'npm') [cmd, args, opts] = npmInvocation(args, opts);
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts });
}

/**
 * How to start npm. Under `npm run` npm_execpath points at npm's own CLI script, which runs with this Node on every
 * platform. Otherwise npm is a .cmd file on Windows, which Node only starts through a shell, so arguments are quoted.
 */
export function npmInvocation(args, opts = {}, env = process.env, platform = process.platform) {
  const cli = env.npm_execpath;
  if (cli && /npm-cli\.js$/.test(cli)) return [process.execPath, [cli, ...args], opts];
  if (platform === 'win32') return ['npm', args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)), { ...opts, shell: true }];
  return ['npm', args, opts];
}

function npmInherit(args) {
  const [cmd, a, o] = npmInvocation(args, { stdio: 'inherit' });
  execFileSync(cmd, a, o);
}

function npmPack(args, cwd, dest) {
  const out = run('npm', ['pack', ...args, '--json', '--ignore-scripts', '--pack-destination', dest], { cwd });
  const info = JSON.parse(out);
  return join(dest, (Array.isArray(info) ? info[0] : info).filename);
}

function unpack(tgz, into) {
  mkdirSync(into, { recursive: true });
  run('tar', ['-xzf', tgz, '-C', into]);
  return join(into, 'package');
}

function published(name, version) {
  try {
    return run('npm', ['view', `${name}@${version}`, 'version', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '';
  } catch {
    return false;
  }
}

function exists(name) {
  try {
    return run('npm', ['view', name, 'name', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '';
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const opts = { from: null, out: null, publish: false, tag: null, otp: null, gate: true, json: false, allowPrereleaseFirst: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--from') opts.from = val();
    else if (a === '--out') opts.out = val();
    else if (a === '--publish') opts.publish = true;
    else if (a === '--tag') opts.tag = val();
    else if (a === '--otp') opts.otp = val();
    else if (a === '--no-gate') opts.gate = false;
    else if (a === '--json') opts.json = true;
    else if (a === '--allow-prerelease-first') opts.allowPrereleaseFirst = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (opts.publish && !opts.tag) throw new Error('--publish needs --tag (latest, next, canary or a vX-Y line tag)');
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`npm-dual-pack: ${e.message}`);
    return 2;
  }
  const work = mkdtempSync(join(tmpdir(), 'sigilrail-dual-'));
  const out = resolve(opts.out ?? join(work, 'out'));
  mkdirSync(out, { recursive: true });

  let oldTgz;
  if (!opts.from) {
    if (!existsSync(join(root, 'dist', 'cli.js'))) {
      console.error('npm-dual-pack: dist/ is missing, run `npm run build` first');
      return 2;
    }
    oldTgz = npmPack([], root, out);
  } else if (existsSync(opts.from)) {
    oldTgz = join(out, basename(opts.from));
    if (resolve(opts.from) !== oldTgz) copyFileSync(opts.from, oldTgz);
  } else {
    oldTgz = npmPack([opts.from], work, out);
  }

  const oldDir = unpack(oldTgz, join(work, 'old'));
  const newDir = unpack(oldTgz, join(work, 'new'));
  const manifest = join(newDir, 'package.json');
  try {
    writeFileSync(manifest, renameManifest(readFileSync(manifest, 'utf8')));
  } catch (e) {
    console.error(`npm-dual-pack: ${e.message}`);
    return 1;
  }
  const newTgz = npmPack([], newDir, out);
  const repacked = unpack(newTgz, join(work, 'check'));
  const problems = comparePackages(oldDir, repacked);
  const { version } = JSON.parse(readFileSync(join(oldDir, 'package.json'), 'utf8'));
  const result = { version, tarballs: { [OLD_NAME]: oldTgz, [NEW_NAME]: newTgz }, identical: problems.length === 0, problems };

  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`${OLD_NAME}@${version} -> ${oldTgz}`);
    console.log(`${NEW_NAME}@${version} -> ${newTgz}`);
    console.log(problems.length ? `NOT identical:\n  ${problems.join('\n  ')}` : 'identical builds (only package.json "name" differs)');
  }
  if (problems.length) return 1;
  if (!opts.publish) return 0;

  if (version.includes('-') && !opts.allowPrereleaseFirst && !exists(NEW_NAME)) {
    console.error(`npm-dual-pack: ${NEW_NAME} has no version on npm yet, and the first version becomes its "latest". ` +
      `Refusing to start it with the prerelease ${version}; pass --allow-prerelease-first to do it anyway.`);
    return 1;
  }
  if (opts.gate) {
    const sha = run('git', ['rev-parse', 'HEAD'], { cwd: root }).trim();
    try {
      execFileSync(process.execPath, [join(root, 'scripts', 'release-gate.mjs'), sha], { stdio: 'inherit' });
    } catch {
      console.error(`npm-dual-pack: release gate refused for ${sha}, nothing published`);
      return 1;
    }
  }
  for (const [name, tgz] of [[OLD_NAME, oldTgz], [NEW_NAME, newTgz]]) {
    if (published(name, version)) {
      console.log(`${name}@${version} already on npm, skipped`);
      continue;
    }
    const args = ['publish', tgz, '--access', 'public', '--tag', opts.tag];
    if (opts.otp) args.push('--otp', opts.otp);
    try {
      npmInherit(args);
    } catch {
      console.error(`npm-dual-pack: publishing ${name}@${version} failed`);
      return 1;
    }
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
