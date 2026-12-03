import { generateKeyPairSync, sign } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyDurableTrust, durableTrustDigest, inspectDurableTrust } from '../src/security/durable-trust.js';
import { trustReceiptSigningBytes } from '../src/security/trust-witness.js';
import type { TrustSnapshot } from '../src/security/trust-store.js';
import { hybridKeygen } from '../src/security/pq.js';
import { checkpointDigest, signCheckpointV2, verifyCheckpointsV2 } from '../src/security/audit-checkpoints.js';
import { loadSqlite } from '../src/monitor/audit.js';

const witness = generateKeyPairSync('ed25519');
const authority = {
  domain: 'ops', storeId: 'local-a', witnessId: 'ops-witness',
  publicKey: witness.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
};
const tick = (r: number) => Date.UTC(2025, 0, 1, 0, 0, r);
const snap = (revision: number, ...keys: TrustSnapshot['keys']): TrustSnapshot => ({ format: 1, revision, keys });
function receipt(s: TrustSnapshot, parent: TrustSnapshot | null, extra: Partial<Parameters<typeof trustReceiptSigningBytes>[0]> = {}) {
  const payload = {
    format: 1 as const, domain: authority.domain, storeId: authority.storeId, witnessId: authority.witnessId,
    revision: s.revision, snapshotDigest: durableTrustDigest(s), previousSnapshotDigest: parent && durableTrustDigest(parent),
    observedAt: new Date(tick(s.revision)).toISOString(), ...extra,
  };
  return { payload, signature: sign(null, trustReceiptSigningBytes(payload), witness.privateKey).toString('base64') };
}
const dirs: string[] = [];
const folder = () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mgw-durable-trust-'));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
};
const create = (file: string, initial = snap(1)) => applyDurableTrust(file, authority, initial, receipt(initial, null), true);
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('Phase IV real SQLite durable trust', () => {
  it('reopens, retries identically, rejects skipped revisions and refuses rollback under a newer external pin', () => {
    const dir = folder(), file = join(dir, 'trust.sqlite'), old = join(dir, 'old.sqlite');
    const one = snap(1), two = snap(2), three = snap(3);
    const signedOne = receipt(one, null), signedTwo = receipt(two, one);
    expect(create(file)).toMatchObject({ revision: 1 });
    copyFileSync(file, old);
    chmodSync(old, 0o600);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => applyDurableTrust(file, authority, three, receipt(three, one))).toThrow('successor');
    expect(inspectDurableTrust(file, authority, signedOne).revision).toBe(1);
    expect(applyDurableTrust(file, authority, two, signedTwo).revision).toBe(2);
    expect(applyDurableTrust(file, authority, two, signedTwo).revision).toBe(2);
    expect(inspectDurableTrust(file, authority, signedTwo)).toMatchObject({ revision: 2, snapshotDigest: durableTrustDigest(two) });
    expect(() => inspectDurableTrust(old, authority, signedTwo)).toThrow('pinned');
    expect(() => inspectDurableTrust(file, authority, signedOne)).toThrow('pinned');
  });

  it('rejects signature, store, same-revision content, symlink and permissions mismatches', () => {
    const dir = folder(), file = join(dir, 'trust.sqlite'), alias = join(dir, 'alias.sqlite');
    const one = snap(1), first = receipt(one, null);
    create(file);
    const key = hybridKeygen('ml-dsa-44');
    const alternate = snap(1, {
      domain: 'ops', subject: 'agent', keyId: 'agent', keyVersion: 1, tenant: null, purpose: 'agent-identity',
      status: 'pending', validFrom: tick(1), validUntil: tick(9), issuer: 'ops', source: 'pin', policyVersion: 1,
      statusChangedAt: tick(1), publicKey: key.publicKey,
    });
    expect(() => inspectDurableTrust(file, authority, receipt(alternate, null))).toThrow('pinned');
    expect(() => inspectDurableTrust(file, { ...authority, storeId: 'other' }, first)).toThrow('scope');
    expect(() => inspectDurableTrust(file, authority, { ...first, signature: Buffer.alloc(64).toString('base64') })).toThrow('signature');
    symlinkSync(file, alias);
    expect(() => inspectDurableTrust(alias, authority, first)).toThrow('regular');
    chmodSync(file, 0o644);
    expect(() => inspectDurableTrust(file, authority, first)).toThrow('private');
  });

  it('recovers the committed state after a real process exits mid-transaction', () => {
    const file = join(folder(), 'trust.sqlite'), one = snap(1);
    create(file);
    const child = spawnSync(process.execPath, ['-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      db.exec('PRAGMA cache_size=1; BEGIN IMMEDIATE');
      db.prepare('INSERT INTO trust_revisions VALUES (2, ?, ?)').run('x'.repeat(360000), 'interrupted');
      process.kill(process.pid, 'SIGKILL');
    `, file], { encoding: 'utf8' });
    expect(child.signal, child.stderr).toBe('SIGKILL');
    expect(inspectDurableTrust(file, authority, receipt(one, null)).revision).toBe(1);
    const two = snap(2);
    expect(applyDurableTrust(file, authority, two, receipt(two, one)).revision).toBe(2);
  });

  it('refuses unsupported journal modes for both inspection and update', () => {
    const file = join(folder(), 'trust.sqlite'), one = snap(1), two = snap(2);
    create(file);
    const db = new (loadSqlite()!.DatabaseSync)(file);
    try { db.exec('PRAGMA journal_mode=WAL'); }
    finally { db.close(); }
    expect(() => inspectDurableTrust(file, authority, receipt(one, null))).toThrow('journal mode');
    expect(() => applyDurableTrust(file, authority, two, receipt(two, one))).toThrow('journal mode');
  });

  it('refuses non-private sidecars while preserving the database and neighboring files', () => {
    const dir = folder(), file = join(dir, 'trust.sqlite'), journal = file + '-journal';
    const nearby = join(dir, 'other');
    const first = receipt(snap(1), null);
    writeFileSync(nearby, 'not a journal', { mode: 0o600 });
    writeFileSync(file + '-wal', '', { mode: 0o600 });
    expect(() => create(file)).toThrow('WAL sidecar');
    expect(existsSync(file)).toBe(false);
    rmSync(file + '-wal');
    create(file);
    symlinkSync(nearby, journal);
    expect(() => inspectDurableTrust(file, authority, first)).toThrow('rollback journal');
    rmSync(journal);
    linkSync(nearby, journal);
    expect(() => inspectDurableTrust(file, authority, first)).toThrow('rollback journal');
    rmSync(journal);
    writeFileSync(journal, '', { mode: 0o644 });
    chmodSync(journal, 0o644);
    expect(() => inspectDurableTrust(file, authority, first)).toThrow('rollback journal');
    rmSync(journal);
    expect(statSync(nearby).nlink).toBe(1);
    expect(inspectDurableTrust(file, authority, first).revision).toBe(1);
  });

  it.each(['snapshot', 'receipt'] as const)('rejects non-canonical stored %s text', (column) => {
    const file = join(folder(), 'trust.sqlite'), one = snap(1);
    create(file);
    const db = new (loadSqlite()!.DatabaseSync)(file);
    try { db.exec(`UPDATE trust_revisions SET ${column} = ' ' || ${column}`); }
    finally { db.close(); }
    expect(() => inspectDurableTrust(file, authority, receipt(one, null))).toThrow('authenticated canonical form');
  });

  it('admits only one of two concurrent signed successors from separate processes', async () => {
    const dir = folder(), file = join(dir, 'trust.sqlite'), one = snap(1);
    create(file);
    const two = snap(2), frames = [receipt(two, one), receipt(two, one, { observedAt: new Date(tick(2) + 1).toISOString() })];
    const children = frames.map((frame, i) => {
      const arg = join(dir, `case-${i}.json`);
      writeFileSync(arg, JSON.stringify({ authority, candidate: two, frame }));
      return new Promise<number | null>((res, rej) => {
        const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
          import { readFileSync } from 'node:fs';
          import { applyDurableTrust } from './src/security/durable-trust.ts';
          const { authority, candidate, frame } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
          try { applyDurableTrust(process.argv[1], authority, candidate, frame); }
          catch { process.exitCode = 3; }
        `, file, arg], { stdio: 'ignore' });
        p.once('error', rej);
        p.once('exit', res);
      });
    });
    const results = await Promise.all(children);
    expect(results.slice().sort()).toEqual([0, 3]);
    expect(inspectDurableTrust(file, authority, frames[results.indexOf(0)]).revision).toBe(2);
  });

  it('replays activation history for audited time windows and preserves terminal revocation after reopening', () => {
    const file = join(folder(), 'trust.sqlite');
    const key = hybridKeygen('ml-dsa-44');
    const base: TrustSnapshot['keys'][number] = {
      domain: 'ops', subject: 'gateway', keyId: 'audit', keyVersion: 1, tenant: null, purpose: 'audit-signer',
      status: 'pending', statusChangedAt: tick(1), validFrom: tick(1), validUntil: tick(12),
      issuer: 'ops', source: 'pin', policyVersion: 1, publicKey: key.publicKey,
    };
    const previous = snap(1, base);
    create(file, previous);
    const active = snap(2, { ...base, status: 'active', statusChangedAt: tick(2) });
    applyDurableTrust(file, authority, active, receipt(active, previous));
    const retiring = snap(3, { ...base, status: 'retiring', statusChangedAt: tick(3) });
    applyDurableTrust(file, authority, retiring, receipt(retiring, active));
    const retired = snap(4, { ...base, status: 'retired', statusChangedAt: tick(4) });
    applyDurableTrust(file, authority, retired, receipt(retired, retiring));
    const ctx = { domain: 'ops', subject: 'gateway', tenant: null, stream: 'audit', instance: 'gw' };
    const c = signCheckpointV2({ ...ctx, format: 2, sequence: 1, head: 'a'.repeat(64), previous: null,
      keyId: base.keyId, keyVersion: 1, algorithm: 'ml-dsa-44', issuedAt: tick(1) }, key.privateKey);
    const historical = inspectDurableTrust(file, authority, receipt(retired, retiring)).store;
    const verify = (observedAt: number, store = historical) =>
      verifyCheckpointsV2([c], store, ctx, { now: tick(6), independentlyWitnessed: [{ sequence: 1, digest: checkpointDigest(c), observedAt }] });
    expect(verify(tick(1))).toMatchObject({ problem: 'UntrustedSigningTime' });
    expect(verify(tick(3))).toMatchObject({ ok: true, logCompleteness: 'Unknown' });
    const revoked = snap(5, { ...base, status: 'revoked', statusChangedAt: tick(5) });
    applyDurableTrust(file, authority, revoked, receipt(revoked, retired));
    const revived = snap(6, { ...base, status: 'active', statusChangedAt: tick(6) });
    expect(() => applyDurableTrust(file, authority, revived, receipt(revived, revoked))).toThrow('transition');
    expect(verify(tick(3), inspectDurableTrust(file, authority, receipt(revoked, retired)).store)).toMatchObject({ problem: 'RevokedSigner' });
  });
});
