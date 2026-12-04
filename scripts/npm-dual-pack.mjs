#!/usr/bin/env node
/** Prepare and verify the npm pair. This command never publishes or changes registry tags. */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, lstatSync, copyFileSync, existsSync, chmodSync, rmSync, constants } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { assertPackagePair, inspectArchive, inspectRegistryPair, readArchiveFile, releaseChannel, releaseManifest } from './npm-release-integrity.mjs';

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
    if (lstatSync(p).isDirectory()) out.push(...listFiles(p, base));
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
 * platform. On Windows call through npm run or supply the actual npm CLI path; never invoke cmd.exe with user paths.
 */
export function npmInvocation(args, opts = {}, env = process.env, platform = process.platform) {
  const cli = env.npm_execpath;
  if (cli && /npm-cli\.js$/.test(cli)) return [process.execPath, [cli, ...args], opts];
  if (platform === 'win32') throw new Error('On Windows use npm run pack:dual or set npm_execpath to npm-cli.js');
  return ['npm', args, opts];
}

function npmPack(args, cwd, dest) {
  const out = run('npm', ['pack', ...args, '--json', '--ignore-scripts', '--pack-destination', dest], { cwd });
  const info = JSON.parse(out);
  return join(dest, (Array.isArray(info) ? info[0] : info).filename);
}

function materialize(archive, dir) {
  mkdirSync(dir);
  for (const [path, entry] of archive.entries) {
    const target = join(dir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.bytes, { flag: 'wx', mode: entry.mode });
    chmodSync(target, entry.mode);
  }
  return dir;
}

function parseArgs(argv) {
  const opts = { from: null, out: null, tag: null, json: false, manifest: false, verify: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--from') opts.from = val();
    else if (a === '--out') opts.out = val();
    else if (a === '--tag') opts.tag = val();
    else if (a === '--json') opts.json = true;
    else if (a === '--manifest') opts.manifest = true;
    else if (a === '--verify-registry') opts.verify = true;
    else throw new Error(`Unsupported argument ${a}; this utility cannot publish`);
  }
  if ((opts.manifest || opts.verify) && !opts.tag) throw new Error('Verification needs an explicit --tag');
  if (opts.manifest && (opts.from || !opts.out)) throw new Error('A source manifest requires a current CI build and explicit output');
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) { console.error(`npm-dual-pack: ${e.message}`); return 2; }
  let work;
  try {
    work = mkdtempSync(join(tmpdir(), 'sigilrail-dual-'));
    const out = resolve(opts.out ?? 'npm-dual-artifacts');
    const stage = join(work, 'pack');
    mkdirSync(stage);
    let source;
    if (opts.from) {
      // Only a local regular file is accepted. It remains a pack-only input, never a release identity.
      source = resolve(opts.from);
    } else {
      if (!existsSync(join(root, 'dist', 'cli.js'))) throw new Error('Run npm run build first');
      source = npmPack([], root, stage);
    }
    const sourceBytes = readArchiveFile(source);
    const old = await inspectArchive(sourceBytes);
    if (old.pkg.name !== OLD_NAME) throw new Error('Unexpected input package name');
    if (opts.tag) releaseChannel(old.pkg.version, opts.tag);
    const newDir = materialize(old, join(work, 'new'));
    const manifest = join(newDir, 'package.json');
    writeFileSync(manifest, renameManifest(readFileSync(manifest, 'utf8')));
    const newPacked = npmPack([], newDir, stage);
    const renamed = await inspectArchive(readArchiveFile(newPacked));
    assertPackagePair(old, renamed);
    const artifacts = [
      { archive: old, filename: 'winstonsayno-mcp-gateway-' + old.pkg.version + '.tgz' },
      { archive: renamed, filename: basename(newPacked) },
    ];
    let identity, registry;
    if (opts.manifest) {
      const git = (...args) => run('git', args, { cwd: root }).trim();
      const commit = git('rev-parse', 'HEAD');
      const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== 'HarrisonCN/sigilrail' ||
          process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_SHA !== commit || old.pkg.version !== source.version ||
          git('status', '--porcelain', '--untracked-files=all')) throw new Error('Manifest requires a clean, matching GitHub Actions main checkout');
      identity = releaseManifest({ repository: process.env.GITHUB_REPOSITORY, commit, tree: git('rev-parse', 'HEAD^{tree}'),
        lock: readFileSync(join(root, 'package-lock.json')), tag: opts.tag, packages: artifacts,
        build: { node: process.version, os: process.platform, arch: process.arch, workflow: process.env.GITHUB_WORKFLOW_REF,
          runId: process.env.GITHUB_RUN_ID, provenance: 'requires verified GitHub attestation' } });
    }
    if (opts.verify) registry = await inspectRegistryPair(artifacts, opts.tag);
    mkdirSync(out, { recursive: true });
    for (const filename of [...artifacts.map(x => x.filename), ...(identity ? ['release-manifest.json'] : [])]) {
      if (existsSync(join(out, filename))) throw new Error('Refusing to overwrite an existing artifact');
    }
    writeFileSync(join(out, artifacts[0].filename), sourceBytes, { flag: 'wx' });
    copyFileSync(newPacked, join(out, artifacts[1].filename), constants.COPYFILE_EXCL);
    if (identity) writeFileSync(join(out, 'release-manifest.json'), JSON.stringify(identity, null, 2) + '\n', { flag: 'wx' });
    const result = { version: old.pkg.version, tarballs: Object.fromEntries(artifacts.map(x => [x.archive.pkg.name, join(out, x.filename)])),
      identical: true, problems: [], ...(registry ? { registry } : {}) };
    console.log(opts.json ? JSON.stringify(result, null, 2) : `Verified dual package build ${result.version}: ${out}`);
    return 0;
  } catch (e) {
    console.error(`npm-dual-pack: ${e.message}`);
    return 1;
  } finally { if (work) rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
