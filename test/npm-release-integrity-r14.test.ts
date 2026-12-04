import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { inspectArchive, normalizedFiles, releaseChannel, packageEntry, releaseManifest, verifyRegistryVersion, inspectRegistryPair, readReleaseFile } from '../scripts/npm-release-integrity.mjs';
// @ts-expect-error plain ESM script without types
import { verifyBundle } from '../scripts/npm-verify-release.mjs';
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'release-security-test-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture(name = 'mcp-gateway') {
  const cwd = join(dir, name);
  mkdirSync(join(cwd, 'dist'), { recursive: true });
  writeFileSync(join(cwd, 'dist', 'cli.js'), '#!/usr/bin/env node\n');
  if (process.platform !== 'win32') chmodSync(join(cwd, 'dist', 'cli.js'), 0o755);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: '@winstonsayno/' + name,
    version: '18.0.0-rc.3', bin: { sigilrail: 'dist/cli.js' } }));
  const cli = process.env.npm_execpath;
  const args = ['pack', '--json', '--ignore-scripts', '--pack-destination', dir];
  const info = JSON.parse(execFileSync(cli ? process.execPath : 'npm', cli ? [cli, ...args] : args,
    { cwd, encoding: 'utf8' }))[0];
  const bytes = readFileSync(join(dir, info.filename));
  return { filename: info.filename, bytes };
}

it('permits only version-compatible channels', () => {
  expect(releaseChannel('18.0.0-rc.3', 'pq-rc')).toBe('pq-rc');
  expect(releaseChannel('18.1.2', 'v18-1')).toBe('v18-1');
  for (const [v, t] of [['18.0.0-rc.3', 'latest'], ['18.0.0-rc.3','next'], ['18.0.0', 'pq-rc'],
    ['18.0.0-rc.03', 'pq-rc'], ['18.0.0+build', 'latest'], ['18.0.0-beta.2','pq-rc'], ['18.0.0','v18-1']]) {
    expect(() => releaseChannel(v,t)).toThrow();
  }
});

it('qualifies only regular, bounded npm entries and keeps binary modes', async () => {
  const archive = await inspectArchive(fixture().bytes);
  expect(normalizedFiles(archive)).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'dist/cli.js', mode: process.platform === 'win32' ? 0o644 : 0o755 })]));
  expect(packageEntry('package/dist/cli.js','File',0o755,25)).toBe('dist/cli.js');
  expect(() => packageEntry('package/dist/file','Directory',0o755,0)).toThrow();
  expect(() => packageEntry('package/dist/file','File',0o777,0)).toThrow();
  expect(() => packageEntry('package/dist/file','File',0o644,50*1024*1024)).toThrow();
});

it('checks actual npm artifact, exact metadata, tags, and read failures against an isolated HTTP registry', async () => {
  const original = fixture(), second = fixture('sigilrail');
  const archive = await inspectArchive(original.bytes), renamed = await inspectArchive(second.bytes);
  const items = [{ archive }, { archive: renamed }];
  let mode = 'verified', origin: string;
  const server = createServer((req,res) => {
    expect(req.method).toBe('GET');
    const isNew = decodeURIComponent(req.url ?? '').includes('/sigilrail');
    const data = isNew ? renamed : archive, bytes = isNew ? second.bytes : original.bytes;
    if (mode === 'missing' || (mode === 'partial' && isNew) || (mode === 'reversed' && !isNew)) { res.writeHead(404).end(); return; }
    if (mode === 'auth') { res.writeHead(401).end(); return; }
    if (mode === 'remote') { res.writeHead(503).end(); return; }
    if (mode === 'delay') return;
    if (req.url?.includes('/-/package/')) {
      res.end(JSON.stringify({ 'pq-rc': archive.pkg.version, latest: mode === 'wrong-tag' ? archive.pkg.version : '17.1.2' })); return;
    }
    if (req.url?.endsWith('.tgz')) { res.end(mode === 'wrong-body' ? Buffer.from('different') : bytes); return; }
    res.end(JSON.stringify({ ...data.pkg, dist: { integrity: mode === 'wrong-meta' ? 'sha512-other' : data.integrity,
      tarball: origin + '/' + data.pkg.name + '/-/' + (isNew ? 'sigilrail' : 'mcp-gateway') + '-18.0.0-rc.3.tgz' } }));
  }).listen(0,'127.0.0.1');
  try {
    await once(server,'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing test address');
    origin = 'http://127.0.0.1:' + address.port;
    const verify = (timeout=1000) => verifyRegistryVersion(archive,'pq-rc',{ origin,timeout });
    await expect(verify()).resolves.toMatchObject({ state: 'verified', provenance: 'unverified' });
    for (const [state,error] of [['wrong-tag','tag mismatch'],['wrong-meta','integrity conflict'],['wrong-body','integrity mismatch'],['remote','unavailable'],['auth','authentication failed']]) {
      mode = state; await expect(verify()).rejects.toThrow(error);
    }
    mode = 'missing'; await expect(verify()).resolves.toEqual({ state: 'not-found' });
    const inspect = () => inspectRegistryPair(items,'pq-rc',{ origin,timeout:1000 });
    await expect(inspect()).resolves.toMatchObject({state:'absent-both'});
    mode = 'partial'; await expect(inspect()).resolves.toMatchObject({state:'legacy-only'});
    mode = 'verified'; await expect(inspect()).resolves.toMatchObject({state:'verified-both'});
    mode = 'reversed'; await expect(inspect()).rejects.toThrow('out of order');
    mode = 'delay'; await expect(verify(30)).rejects.toMatchObject({ name: 'TimeoutError' });
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('binds two real tarballs to an approved SHA, tree, channel and independent provenance callback', async () => {
  const commit = 'a'.repeat(40), tree = 'b'.repeat(40), lock = Buffer.from('approved dependency lock'), tag = 'pq-rc';
  const packages = await Promise.all(['mcp-gateway','sigilrail'].map(async name => {
    const { filename,bytes } = fixture(name); return { filename,archive: await inspectArchive(bytes) };
  }));
  const manifest = releaseManifest({ repository:'HarrisonCN/sigilrail',commit,tree,lock,tag,build:{ node:process.version },packages });
  writeFileSync(join(dir,'release-manifest.json'),JSON.stringify(manifest));
  const checked: string[] = [];
  const opts = { dir,commit,expectedTree:tree,lock,tag, checkAttestation(file:string, sha:string) { expect(sha).toBe(commit); checked.push(file); } };
  await expect(verifyBundle(opts)).resolves.toHaveLength(2);
  expect(checked).toHaveLength(3);
  expect(checked.every(path => !path.startsWith(dir) && !existsSync(path))).toBe(true);
  expect(() => readReleaseFile(join(dir, 'release-manifest.json'), 1)).toThrow('Invalid release file size');
  expect(() => readReleaseFile(dir, 65536)).toThrow('Invalid release file size');
  await expect(verifyBundle({...opts,commit:'c'.repeat(40)})).rejects.toThrow(/approved source/);
  await expect(verifyBundle({...opts,checkAttestation(){ throw new Error('Not attested'); }})).rejects.toThrow('Not attested');
  await expect(verifyBundle({...opts,lock:Buffer.from('different lock')})).rejects.toThrow(/manifest digest/);
  writeFileSync(join(dir,packages[0].filename),readFileSync(join(dir,packages[1].filename)));
  await expect(verifyBundle(opts)).rejects.toThrow(/package identity/);
});
