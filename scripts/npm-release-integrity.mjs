/** Build and registry verification helpers; this module never writes to the registry. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Parser } from 'tar';
import semver from 'semver';

export const MAX_COMPRESSED = 32 * 1024 * 1024;
const MAX_TAR = 96 * 1024 * 1024;
const MAX_FILES = 4000;
const MAX_FILE = 16 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{40}$/;
const sha = (algorithm, bytes, encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
export const npmDigest = bytes => 'sha512-' + sha('sha512', bytes, 'base64');

export function releaseChannel(version, tag) {
  const v = semver.parse(version);
  if (!v || v.version !== version) throw new Error('Expected canonical SemVer without a build suffix');
  const label = v.prerelease[0];
  const wanted = { rc: 'pq-rc', alpha: 'alpha', beta: 'beta', canary: 'canary' };
  const expected = typeof label === 'string' && Object.hasOwn(wanted, label) ? wanted[label] : undefined;
  if (v.prerelease.length ? tag !== expected || !expected : tag !== 'latest' && tag !== `v${v.major}-${v.minor}`) {
    throw new Error('Version cannot use the requested release channel');
  }
  return tag;
}

/** Bound a read using the same open handle for validation and all bytes. */
export function readReleaseFile(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > limit) throw new Error('Invalid release file size or type');
    const buffer = Buffer.alloc(st.size + 1);
    let at = 0;
    while (at < buffer.length) {
      const n = readSync(fd, buffer, at, buffer.length - at, null);
      if (n === 0) break;
      at += n;
    }
    const after = fstatSync(fd);
    if (at !== st.size || after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) {
      throw new Error('Release file changed while being read');
    }
    return buffer.subarray(0, at);
  } finally { closeSync(fd); }
}

export const readArchiveFile = file => readReleaseFile(file, MAX_COMPRESSED);

export function packageEntry(path, type, mode, size) {
  const fields = path.split('/');
  if (fields[0] !== 'package' || fields.some(p => ['.npmrc', '.git'].includes(p.toLowerCase())) || fields.length < 2 || fields.length > 18 || path.length > 512 ||
      fields.some(p => !/^[A-Za-z0-9._@+()-]+$/.test(p) || p === '.' || p === '..' || /[. ]$/.test(p) ||
        /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) throw new Error('Invalid npm entry path');
  if (type !== 'File' || !Number.isInteger(mode) || (mode !== 0o644 && mode !== 0o755)) throw new Error('Unexpected npm entry type or mode');
  if (!Number.isInteger(size) || size < 0 || size > MAX_FILE) throw new Error('Invalid npm entry size');
  return fields.slice(1).join('/');
}

/** Read the bounded archive without extracting archive-controlled paths or links. */
export function inspectArchive(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > MAX_COMPRESSED) throw new Error('Invalid compressed artifact size');
  const expanded = gunzipSync(bytes, { maxOutputLength: MAX_TAR });
  const entries = new Map(), paths = new Set();
  const parser = new Parser({ strict: true, maxMetaEntrySize: 1024, platform: 'posix' });
  parser.push(expanded);
  parser.end();
  let active, expectedHeader = 0, finished = false;
  for (let event; (event = parser.next());) {
    if (event.type === 'entry') {
      const e = event.entry;
      // This contract is plain npm ustar: no PAX/GNU extension headers or hidden entries.
      if (parser.offset !== expectedHeader + 512 || active) throw new Error('Unexpected npm archive metadata');
      const key = packageEntry(e.path, e.type, e.mode, e.size);
      const normalized = key.toLowerCase();
      if (paths.has(normalized) || paths.size >= MAX_FILES) throw new Error('Duplicate npm entry or too many entries');
      paths.add(normalized);
      expectedHeader = parser.offset + Math.ceil(e.size / 512) * 512;
      active = { key, mode: e.mode, size: e.size, chunks: [] };
    } else if (event.type === 'body') {
      if (!active) throw new Error('Unexpected npm archive body');
      active.chunks.push(event.data);
    } else if (event.type === 'entryEnd') {
      if (!active) throw new Error('Unexpected npm archive entry boundary');
      const contents = Buffer.concat(active.chunks);
      if (contents.length !== active.size) throw new Error('Truncated npm archive entry');
      entries.set(active.key, { mode: active.mode, bytes: contents });
      active = undefined;
    } else if (event.type === 'end') finished = true;
  }
  if (!finished || active || expanded.length < expectedHeader + 1024 ||
      expanded.subarray(expectedHeader).some(byte => byte !== 0)) throw new Error('Invalid npm archive end or metadata');
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join('/'))) throw new Error('Conflicting npm file and directory');
    }
  }
  const pkg = JSON.parse(entries.get('package.json')?.bytes.toString('utf8') ?? '');
  if (!pkg || typeof pkg.name !== 'string' || typeof pkg.version !== 'string' || semver.parse(pkg.version)?.version !== pkg.version) {
    throw new Error('Invalid npm package identity');
  }
  return { pkg, entries, sha256: sha('sha256', bytes), sha512: sha('sha512', bytes), integrity: npmDigest(bytes) };
}

export function normalizedFiles(archive, include = () => true) {
  return [...archive.entries].filter(([p]) => include(p)).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, e]) =>
    ({ path, mode: e.mode, sha256: sha('sha256', e.bytes) }));
}

export function assertPackagePair(legacy, renamed) {
  const { name: from, ...oldFields } = legacy.pkg;
  const { name: to, ...newFields } = renamed.pkg;
  if (from !== '@winstonsayno/mcp-gateway' || to !== '@winstonsayno/sigilrail' ||
      JSON.stringify(oldFields) !== JSON.stringify(newFields) ||
      legacy.entries.get('package.json').mode !== renamed.entries.get('package.json').mode ||
      JSON.stringify(normalizedFiles(legacy, p => p !== 'package.json')) !==
        JSON.stringify(normalizedFiles(renamed, p => p !== 'package.json'))) {
    throw new Error('Dual package file bytes, types or modes differ beyond package name');
  }
}

export function releaseManifest({ repository, commit, tree, lock, tag, build, packages }) {
  if (!DIGEST.test(commit) || !DIGEST.test(tree) || repository !== 'HarrisonCN/sigilrail') throw new Error('Invalid release source identity');
  if (packages.length !== 2 || new Set(packages.map(x => x.archive.pkg.name)).size !== 2 ||
      packages.some(x => x.archive.pkg.version !== packages[0].archive.pkg.version || !/^[A-Za-z0-9._-]+\.tgz$/.test(x.filename))) {
    throw new Error('Invalid release package pair');
  }
  assertPackagePair(packages[0].archive, packages[1].archive);
  const version = packages[0].archive.pkg.version;
  return { format: 1, repository, commit, tree, lockSha256: sha('sha256', lock), version, channel: releaseChannel(version, tag), build,
    artifacts: packages.map(({ archive, filename }) => ({
      name: archive.pkg.name, filename, sha256: archive.sha256, sha512: archive.sha512, integrity: archive.integrity,
      filesSha256: sha('sha256', JSON.stringify(normalizedFiles(archive))),
      distSha256: sha('sha256', JSON.stringify(normalizedFiles(archive, p => p.startsWith('dist/')))),
    })) };
}

async function responseBytes(response, limit) {
  const size = response.headers.get('content-length');
  if (size && Number(size) > limit) { await response.body?.cancel(); throw new Error('Registry response exceeds budget'); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Registry response missing body');
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.length;
      if (total > limit) { await reader.cancel(); throw new Error('Registry response exceeds budget'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

/** Idempotence is based on exact, downloaded bytes, not whether a version string exists. */
export async function verifyRegistryVersion(expected, tag, { origin = 'https://registry.npmjs.org', fetcher = fetch, timeout = 8000 } = {}) {
  const { name, version } = expected.pkg;
  releaseChannel(version, tag);
  const packagePath = '/' + encodeURIComponent(name);
  const get = async (target, allowMissing = false) => {
    const response = await fetcher(target, { redirect: 'error', signal: AbortSignal.timeout(timeout), headers: { accept: 'application/json' } });
    if (allowMissing && response.status === 404) return undefined;
    if (response.status === 401 || response.status === 403) throw new Error('Registry authentication failed');
    if (!response.ok) throw new Error('Registry unavailable (' + response.status + ')');
    return response;
  };
  const json = async r => JSON.parse((await responseBytes(r, 1024 * 1024)).toString('utf8'));
  const r = await get(origin + packagePath + '/' + encodeURIComponent(version), true);
  if (!r) return { state: 'not-found' };
  const meta = await json(r);
  if (meta.name !== name || meta.version !== version || meta.dist?.integrity !== expected.integrity) {
    throw new Error('Registry artifact integrity conflict');
  }
  const tarball = new URL(meta.dist.tarball);
  const filename = name.slice(name.lastIndexOf('/') + 1) + '-' + version + '.tgz';
  if (tarball.origin !== origin || tarball.username || tarball.password || tarball.search || tarball.hash ||
      tarball.pathname !== '/' + name + '/-/' + filename) throw new Error('Unexpected registry tarball URL');
  const bytes = await responseBytes(await get(tarball.href), MAX_COMPRESSED);
  if (npmDigest(bytes) !== expected.integrity) throw new Error('Registry tarball integrity mismatch');
  const archive = await inspectArchive(bytes);
  if (archive.pkg.name !== name || archive.pkg.version !== version) throw new Error('Registry archive identity mismatch');
  const tags = await json(await get(origin + '/-/package/' + encodeURIComponent(name) + '/dist-tags'));
  if (!tags || typeof tags !== 'object' || tags[tag] !== version || (semver.prerelease(version) && tags.latest === version)) {
    throw new Error('Registry tag mismatch');
  }
  return { state: 'verified', integrity: archive.integrity, provenance: 'unverified' };
}

/** Observe partial publication without forcing tag edits, retrying writes or overwriting history. */
export async function inspectRegistryPair(packages, tag, options) {
  const registry = Object.fromEntries(await Promise.all(packages.map(async ({ archive }) =>
    [archive.pkg.name, await verifyRegistryVersion(archive, tag, options)])));
  const old = registry['@winstonsayno/mcp-gateway']?.state, next = registry['@winstonsayno/sigilrail']?.state;
  if (next === 'verified' && old !== 'verified') throw new Error('Registry pair out of order: renamed package exists without its verified legacy counterpart');
  return { state: next === 'verified' ? 'verified-both' : old === 'verified' ? 'legacy-only' : 'absent-both', registry };
}
