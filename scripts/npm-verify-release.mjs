#!/usr/bin/env node
/** Read-only verification of the exact approved CI bundle and its optional registry state. */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectArchive, readArchiveFile, releaseManifest, releaseChannel, inspectRegistryPair } from './npm-release-integrity.mjs';

const REPO = 'HarrisonCN/sigilrail';
const WORKFLOW = REPO + '/.github/workflows/release-bundle.yml';
export async function verifyBundle({ dir, commit, tag, checkAttestation, lock, expectedTree }) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Expected exact approved source SHA');
  const manifestPath = join(dir, 'release-manifest.json');
  const st = lstatSync(manifestPath);
  if (!st.isFile() || st.size > 64 * 1024) throw new Error('Invalid release manifest file');
  const declared = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (declared.format !== 1 || declared.repository !== REPO || declared.commit !== commit ||
      declared.tree !== expectedTree || declared.channel !== tag) throw new Error('Manifest differs from approved source or channel');
  releaseChannel(declared.version, tag);
  await checkAttestation(manifestPath, commit);
  const items = [];
  for (const name of ['mcp-gateway', 'sigilrail']) {
    const filename = `winstonsayno-${name}-${declared.version}.tgz`;
    const path = join(dir, filename);
    const archive = await inspectArchive(readArchiveFile(path));
    if (archive.pkg.name !== `@winstonsayno/${name}` || archive.pkg.version !== declared.version) throw new Error('Archive package identity mismatch');
    await checkAttestation(path, commit);
    items.push({ archive, filename });
  }
  const actual = releaseManifest({ repository: REPO, commit, tree: expectedTree, lock, tag, build: declared.build, packages: items });
  if (JSON.stringify(actual) !== JSON.stringify(declared)) throw new Error('Release manifest digest or archive inventory mismatch');
  return items;
}

async function main() {
  const [path, commit, tag, flag, ...rest] = process.argv.slice(2);
  if (!path || !/^[a-f0-9]{40}$/.test(commit ?? '') || !tag || (flag && flag !== '--verify-registry') || rest.length) {
    throw new Error('Usage: npm-verify-release.mjs DIRECTORY APPROVED_SHA CHANNEL [--verify-registry]');
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  const gitOpts = { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 };
  const expectedTree = execFileSync('git', ['rev-parse', commit + '^{tree}'], gitOpts).trim();
  const lock = execFileSync('git', ['show', commit + ':package-lock.json'], { ...gitOpts, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
  const dir = resolve(path);
  const packages = await verifyBundle({ dir, commit, tag, expectedTree, lock, checkAttestation(file, sha) {
    execFileSync('gh', ['attestation', 'verify', file, '--repo', REPO, '--signer-workflow', WORKFLOW,
      '--source-ref', 'refs/heads/main', '--source-digest', sha, '--deny-self-hosted-runners'], { stdio: 'inherit', timeout: 60_000 });
  } });
  const registry = flag ? await inspectRegistryPair(packages, tag) : undefined;
  console.log(JSON.stringify({ commit, channel: tag, attestationVerified: true, registry }, null, 2));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) {
    console.error('npm-verify-release: ' + error.message);
    process.exitCode = 1;
  }
}
