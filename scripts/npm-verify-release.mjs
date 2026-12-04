#!/usr/bin/env node
/** Read-only verification of the exact approved CI bundle and its optional registry state. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectArchive, readArchiveFile, readReleaseFile, releaseManifest, releaseChannel, inspectRegistryPair } from './npm-release-integrity.mjs';

const REPO = 'HarrisonCN/sigilrail';
const WORKFLOW = REPO + '/.github/workflows/release-bundle.yml';
export async function verifyBundle({ dir, commit, tag, checkAttestation, lock, expectedTree }) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Expected exact approved source SHA');
  const scratch = mkdtempSync(join(tmpdir(), 'sigilrail-attest-'));
  try {
    // The verifier and parser must consume the exact same bytes, even if the caller's directory changes.
    const attest = async (basename, bytes) => {
      const snapshot = join(scratch, basename);
      writeFileSync(snapshot, bytes, { flag: 'wx', mode: 0o400 });
      await checkAttestation(snapshot, commit);
    };
    const bytes = readReleaseFile(join(dir, 'release-manifest.json'), 64 * 1024);
    const declared = JSON.parse(bytes.toString('utf8'));
    if (declared.format !== 1 || declared.repository !== REPO || declared.commit !== commit ||
        declared.tree !== expectedTree || declared.channel !== tag) throw new Error('Manifest differs from approved source or channel');
    releaseChannel(declared.version, tag);
    await attest('release-manifest.json', bytes);
    const items = [];
    for (const name of ['mcp-gateway', 'sigilrail']) {
      const filename = `winstonsayno-${name}-${declared.version}.tgz`;
      const path = join(dir, filename);
      const packageBytes = readArchiveFile(path);
      const archive = await inspectArchive(packageBytes);
      if (archive.pkg.name !== `@winstonsayno/${name}` || archive.pkg.version !== declared.version) throw new Error('Archive package identity mismatch');
      await attest(filename, packageBytes);
      items.push({ archive, filename });
    }
    const actual = releaseManifest({ repository: REPO, commit, tree: expectedTree, lock, tag, build: declared.build, packages: items });
    if (JSON.stringify(actual) !== JSON.stringify(declared)) throw new Error('Release manifest digest or archive inventory mismatch');
    return items;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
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
