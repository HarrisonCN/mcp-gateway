import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { copyFileSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hybridKeygen } from '../src/security/pq.js';
import { durableTrustDigest } from '../src/security/durable-trust.js';
import { verifyTrustReceipt } from '../src/security/trust-witness.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const children: ChildProcess[] = [], dirs: string[] = [];
const scope = { tenant: 'tenant', subject: 'gateway', purpose: 'gateway-identity' };
const target = { ...scope, keyId: 'v1', keyVersion: 1 };

const seal = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
async function stop(c: ChildProcess) {
  if (c.exitCode !== null || c.signalCode !== null) return;
  await new Promise<void>(resolve => { c.once('exit', () => resolve()); c.kill('SIGKILL'); });
}
afterEach(async () => {
  await Promise.all(children.splice(0).map(stop));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sigilrail-authority-'));
  dirs.push(dir);
  const external = mkdtempSync(join(realpathSync(tmpdir()), 'sigilrail-external-pin-'));
  dirs.push(external);
  const allocator = createServer();
  const port = await new Promise<number>(resolve => allocator.listen(0, '127.0.0.1', () => {
    const addr = allocator.address();
    if (addr && typeof addr !== 'string') allocator.close(() => resolve(addr.port));
  }));
  const db = join(dir, 'trust.sqlite'), file = join(dir, 'authority.json'), signingKeyFile = join(dir, 'key.pem');
  const pinFile = join(external, 'pin.json');
  const roots = generateKeyPairSync('ed25519');
  const publicKey = roots.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  writeFileSync(signingKeyFile, roots.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const roles = ['read', 'register', 'lifecycle', 'revoke', 'anchor'] as const;
  const tokens = Object.fromEntries(roles.map(role => [role, randomBytes(32).toString('base64url')]));
  seal(file, { port, db, pinFile, signingKeyFile, witnessPublicKey: publicKey, domain: 'ops', storeId: 'local', witnessId: 'signer',
    operators: roles.map(role => ({ id: role, role, tokenSha256: sha(tokens[role]),
      ...(role === 'read' || role === 'anchor' ? {} : { scope }) })) });
  const args = ['--import', 'tsx', 'src/cli.ts', 'pq', 'authority'];
  const init = spawnSync(process.execPath, [...args, 'init', file], { encoding: 'utf8' });
  expect(init.status, init.stderr).toBe(0);
  const pin = (value: { revision: number; receiptDigest: string }) => {
    seal(pinFile + '.new', { revision: value.revision, receiptDigest: value.receiptDigest });
    renameSync(pinFile + '.new', pinFile);
  };
  pin(JSON.parse(init.stdout));
  async function start(ready = true) {
    const proc = spawn(process.execPath, [...args, 'start', file, '--json']);
    children.push(proc);
    const line = await new Promise<string>((resolve, reject) => {
      let output = '', err = '';
      proc.stdout.on('data', data => { output += data; if (output.includes('\n')) resolve(output.split('\n')[0]); });
      proc.stderr.on('data', data => { err += data; });
      proc.once('error', reject);
      proc.once('exit', code => output ? resolve(output.split('\n')[0]) : reject(new Error(`authority exited ${code} ${err}`)));
    });
    expect(JSON.parse(line).ok).toBe(ready);
    return proc;
  }
  async function call(path: string, actor?: string, value?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: value ? 'POST' : 'GET',
      headers: { ...(actor ? { Authorization: 'Bearer ' + tokens[actor] } : {}), ...(value ? { 'Content-Type': 'application/json' } : {}) },
      body: value ? JSON.stringify(value) : undefined, signal: AbortSignal.timeout(3000) });
    return { status: response.status, body: await response.json() as any };
  }
  const key = hybridKeygen('ml-dsa-44');
  const register = (revision: number, snapshotDigest: string, t = target) => ({
    action: 'register', operationId: 'register-1', expectedRevision: revision, expectedSnapshotDigest: snapshotDigest,
    target: t, validFrom: Date.now() - 3000, validUntil: Date.now() + 60000, publicKey: key.publicKey,
  });
  return { dir, db, pin, start, call, register, root: { domain: 'ops', storeId: 'local', witnessId: 'signer', publicKey } };
}
const submit = '/v1/transition', current = '/v1/current', status = '/v1/status';

describe.skipIf(process.platform === 'win32')('Phase VI local Trust Authority CLI, HTTP and SQLite', () => {
  it('authenticates reads, separates write roles and persists one concurrent successor before release', async () => {
    const f = await fixture();
    await f.start();
    expect((await f.call(current)).status).toBe(401);
    const genesis = await f.call(current, 'read');
    expect(genesis.status).toBe(200);
    const reg = f.register(1, genesis.body.receipt.payload.snapshotDigest);
    expect((await f.call(submit, 'read', reg)).status).toBe(403);
    expect((await f.call(submit, 'register', { ...reg, target: { ...target, tenant: 'other' } })).status).toBe(403);
    const results = await Promise.all([f.call(submit, 'register', reg), f.call(submit, 'register', { ...reg, operationId: 'second' })]);
    expect(results.map(x => x.status).sort()).toEqual([202, 409]);
    const staged = results.find(r => r.status === 202)!.body;
    expect(staged).toMatchObject({ revision: 2, state: 'AwaitingIndependentPin' });
    expect(staged).not.toHaveProperty('receipt');
    expect((await f.call(current, 'read')).status).toBe(503);
    expect((await f.call('/readyz', 'read')).status).toBe(503);
    const candidate = await f.call('/v1/candidate', 'anchor');
    expect(candidate.body).toMatchObject({ revision: 2, released: false });
    expect(candidate.body).not.toHaveProperty('receipt');
    expect(durableTrustDigest(candidate.body.snapshot)).toBe(staged.snapshotDigest);
    expect((await f.call('/v1/candidate', 'read')).status).toBe(404);
    f.pin(staged);
    const visible = await f.call(current, 'read');
    expect(visible.body.snapshot.keys[0].status).toBe('pending');
    expect(verifyTrustReceipt(visible.body.receipt, f.root).payload.snapshotDigest).toBe(staged.snapshotDigest);
    expect((await f.call(submit, 'register', reg)).body.problem).toBe('RevisionConflict');
  }, 15000);

  it('recovers committed staged state after a killed process and refuses backup restoration below external pin', async () => {
    const f = await fixture();
    const before = await f.start();
    const old = join(f.dir, 'backup.sqlite');
    copyFileSync(f.db, old);
    const g = await f.call(current, 'read');
    const staged = (await f.call(submit, 'register', f.register(1, g.body.receipt.payload.snapshotDigest))).body;
    await stop(before);
    const after = await f.start();
    expect((await f.call(current, 'read')).status).toBe(503);
    expect((await f.call(status, 'anchor')).body.receiptDigest).toBe(staged.receiptDigest);
    f.pin(staged);
    expect((await f.call(current, 'read')).body.snapshot.revision).toBe(2);
    await stop(after);
    copyFileSync(old, f.db);
    await f.start(false);
  }, 20000);

  it('applies scoped activation and terminal revocation without exporting a private key', async () => {
    const f = await fixture();
    await f.start();
    const g = await f.call(current, 'read');
    const reg = (await f.call(submit, 'register', f.register(1, g.body.receipt.payload.snapshotDigest))).body;
    f.pin(reg);
    const update = (action: string, prior: { revision: number; snapshotDigest: string }) => ({
      action, operationId: action + '-' + prior.revision, expectedRevision: prior.revision,
      expectedSnapshotDigest: prior.snapshotDigest, target,
    });
    expect((await f.call(submit, 'register', update('activate', reg))).status).toBe(403);
    const active = await f.call(submit, 'lifecycle', update('activate', reg));
    expect(active.status).toBe(202);
    f.pin(active.body);
    expect((await f.call(current, 'read')).body.snapshot.keys[0].status).toBe('active');
    expect((await f.call(submit, 'lifecycle', update('revoke', active.body))).status).toBe(403);
    const revoked = await f.call(submit, 'revoke', update('revoke', active.body));
    expect(revoked.status).toBe(202);
    f.pin(revoked.body);
    const trusted = (await f.call(current, 'read')).body;
    expect(trusted.snapshot.keys[0].status).toBe('revoked');
    expect(JSON.stringify(trusted)).not.toContain('PRIVATE KEY');
    expect((await f.call(submit, 'lifecycle', update('activate', revoked.body))).status).toBe(422);
  }, 15000);
});
