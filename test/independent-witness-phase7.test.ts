import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { canonical } from '../src/security/pq-documents.js';
import { trustRequest } from '../src/security/trust-service-io.js';
import { hash, makeCandidate, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, seal, stop } from './helpers/witness-deployment.js';

let f: Awaited<ReturnType<typeof deployment>> | undefined;
afterEach(async () => { await f?.close(); f = undefined; });

describe.skipIf(process.platform === 'win32')('Phase VII real independent witness', () => {
  it('migrates only an approved V1 terminal and publishes an independently hybrid-witnessed operator transition', async () => {
    const h = f = await deployment();
    expect(cli('pq', 'authority', 'migrate', h.ac)).toMatchObject({ committed: false });
    expect(cli('pq', 'authority', 'migrate', h.ac, '--commit')).toMatchObject({ committed: true });
    cli('pq', 'witness', 'init', h.wc);
    const w = await h.start('witness'), a = await h.start('authority');
    const g = verifyPublication((await h.call('read', '/v2/current')).publication, h.roots);
    expect(g.receipt.payload).toMatchObject({ revision: 1, previousReceiptDigest: null });
    expect(ml_dsa65.verify(Buffer.from(g.receipt.signature.mldsa, 'base64'),
      Buffer.from('sigilrail-trust-witness-receipt:v2\n' + canonical(g.receipt.payload)),
      Buffer.from(h.roots.publicKey.mldsa.pub, 'base64'))).toBe(true);
    const path = join(h.dir, 'genesis'); seal(path, g);
    expect(cli('pq', 'witness', 'verify', path, '--roots', h.rootFile)).toMatchObject({ ok: true, revision: 1 });
    await expect(h.call('read', '/v1/current')).rejects.toThrow();
    await expect(h.call('wread', '/v2/approve', g.candidate)).rejects.toThrow();
    await expect(trustRequest({ ...h.endpoints.wread, caFile: h.acfg.tls.certFile }, '/v2/head', 32768)).rejects.toThrow();
    const archived = join(h.dir, 'witness-old'), former = join(h.dir, 'authority-old');
    copyFileSync(h.wdb, archived); copyFileSync(h.db, former);
    const reg = h.register(g.receipt.payload.snapshotDigest);
    const { request } = await import('node:https');
    // Send an authenticated mutation and discard the response at the client. Recovery goes through the normal API.
    await new Promise<void>((resolve, reject) => {
      const b = Buffer.from(JSON.stringify(reg));
      const req = request({ host: '127.0.0.1', port: h.acfg.port, method: 'POST', path: '/v1/transition',
        ca: readFileSync(h.acfg.tls.certFile), headers: { authorization: 'Bearer ' + h.tokens.register,
          'content-type': 'application/json', 'content-length': b.length } }, res => { res.destroy(); resolve(); });
      req.on('error', reject); req.end(b);
    });
    const retried = await h.call('register', '/v1/transition', reg);
    expect(retried).toMatchObject({ state: 'Published', revision: 2 });
    await expect(h.call('register', '/v1/transition', { ...reg, validUntil: reg.validUntil + 1 })).rejects.toThrow();
    await expect(h.call('register2', '/v1/transition', reg)).rejects.toThrow();
    const next = verifyPublication((await h.call('read', '/v2/current')).publication, h.roots);
    expect(next.receipt.payload.previousReceiptDigest).toBe(hash(g.receipt));
    expect((await h.call('wsubmit', '/v2/approve', next.candidate)).publication).toEqual(next);
    for (const field of ['mldsa', 'ed25519'] as const) {
      expect(() => verifyPublication({ ...next, receipt: { ...next.receipt,
        signature: { ...next.receipt.signature, [field]: '' } } }, h.roots)).toThrow();
    }
    expect(() => verifyPublication(next, { ...h.roots, storeId: 'other' })).toThrow();
    expect(() => verifyPublication(next, { ...h.roots, keyVersion: 2 })).toThrow();
    expect(() => verifyPublication({ ...next, candidate: { ...next.candidate, snapshot: g.candidate.snapshot } }, h.roots)).toThrow();
    // A real authority signature over a different candidate at the same revision cannot reserve a second receipt.
    const conflict = makeCandidate(next.candidate.snapshot, next.candidate.authorityReceipt, 'a'.repeat(64), h.roots, h.authorityKey);
    await expect(h.call('wsubmit', '/v2/approve', conflict)).rejects.toThrow();
    expect((await h.call('wread', '/v2/head')).publication).toEqual(next);
    await stop(a);
    const restarted = await h.start('authority');
    expect((await h.call('register', '/v1/transition', reg)).revision).toBe(2);
    await stop(restarted);
    copyFileSync(former, h.db);
    await h.start('authority');
    await expect(h.call('read', '/v2/current')).rejects.toThrow();
    await stop(w);
    copyFileSync(archived, h.wdb);
    await expect(h.start('witness')).rejects.toThrow();
  }, 60000);
});
