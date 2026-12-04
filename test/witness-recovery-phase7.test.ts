import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startLocalAuthority, migrateLocalAuthority } from '../src/security/trust-authority.js';
import { initializeWitness, startWitness } from '../src/security/witness-service.js';
import { witnessTransaction } from '../src/security/witness-log.js';
import { checkWitnessTransition, hash, verifyPublication } from '../src/security/witness-v2.js';
import { deployment, seal } from './helpers/witness-deployment.js';

const servers: Server[] = [];
let deployed: Awaited<ReturnType<typeof deployment>> | undefined;
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>(resolve => s.close(() => resolve()));
  await deployed?.close(); deployed = undefined;
});
describe.skipIf(process.platform === 'win32')('Phase VII recovery boundaries', () => {
  it('pins both independently configured roots before permitting migration or witness startup', async () => {
    const f = deployed = await deployment();
    const wrong = { ...f.roots, terminal: { revision: 1, receiptDigest: 'a'.repeat(64) } };
    const cfg = JSON.parse(readFileSync(f.ac, 'utf8'));
    seal(f.ac, { ...cfg, independentWitness: { ...cfg.independentWitness, roots: wrong } });
    expect(() => migrateLocalAuthority(f.ac, true)).toThrow();
    seal(f.ac, cfg);
    expect(migrateLocalAuthority(f.ac, false).committed).toBe(false);
    expect(migrateLocalAuthority(f.ac, true).committed).toBe(true);
    seal(f.ac, f.acfg);
    await expect(startLocalAuthority(f.ac)).rejects.toThrow();
    seal(f.wc, { ...f.wcfg, roots: { ...f.roots, publicKey: f.regKey.publicKey } });
    expect(() => initializeWitness(f.wc)).toThrow();
    seal(f.wc, { ...f.wcfg, roots: { ...f.roots, authorityPublicKey: f.roots.publicKey.ed25519 } });
    expect(() => initializeWitness(f.wc)).toThrow();
    seal(f.wc, f.wcfg);
    expect(initializeWitness(f.wc).state).toBe('AwaitingTerminal');
    expect(() => initializeWitness(f.wc)).toThrow();
  }, 30000);
  it('finishes the same decision after missing anchor commit and keeps concurrent operator replay deterministic', async () => {
    const f = deployed = await deployment();
    migrateLocalAuthority(f.ac, true); initializeWitness(f.wc);
    const w = await startWitness(f.wc); servers.push(w);
    const a = await startLocalAuthority(f.ac); servers.push(a);
    const g = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    const previousFloor = join(f.dir, 'floor-backup'); copyFileSync(f.anchorDb, previousFloor);
    const reg = f.register(g.receipt.payload.snapshotDigest);
    const pair = await Promise.all([f.call('register', '/v1/transition', reg), f.call('register', '/v1/transition', reg)]);
    expect(pair.map(p => p.revision)).toEqual([2, 2]);
    const second = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    expect(second.candidate.snapshot.keys).toHaveLength(1);
    checkWitnessTransition(g, second.candidate, f.roots);
    const raw = readFileSync(f.wdb);
    await new Promise<void>(resolve => w.close(() => resolve()));
    servers.splice(servers.indexOf(w), 1);
    copyFileSync(previousFloor, f.anchorDb);
    // Disk state at this point matches the durable boundary after decision commit but before anchor commit.
    expect(witnessTransaction(f.wcfg)).toEqual(second);
    expect(witnessTransaction(f.wcfg, undefined, 1)).toEqual(g);
    expect(readFileSync(f.wdb)).toEqual(raw);
    expect(() => witnessTransaction(f.wcfg, undefined, 3)).toThrow();
    expect(() => witnessTransaction({ ...f.wcfg, roots: { ...f.roots, epoch: 'other' } })).toThrow();
    expect(hash(witnessTransaction(f.wcfg)!.receipt)).toEqual(hash(second.receipt));
    await expect(f.call('read', '/v2/current')).rejects.toThrow();
    await expect(f.call('anchor', '/v2/publish', {})).rejects.toThrow();
  }, 30000);
});
