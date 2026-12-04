import { afterEach, describe, expect, it, vi } from 'vitest';
import { hybridKeygen, hybridSign, hybridVerify } from '../src/security/pq.js';
import { startLocalAuthority, workloadRegistrationSigningBytes } from '../src/security/trust-authority.js';
import { readFileSync } from 'node:fs';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, seal } from './helpers/witness-deployment.js';

let fixture: Awaited<ReturnType<typeof deployment>> | undefined;
afterEach(async () => { vi.restoreAllMocks(); await fixture?.close(); fixture = undefined; });

const workload = { subject: 'agent', tenant: 'team', purpose: 'workload-identity' as const, keyId: 'w1', keyVersion: 1 };
const transition = '/v1/transition';
const challengeRoute = '/v2/workload-enrollment/challenge';
const pauseBudget = () => new Promise(resolve => setTimeout(resolve, 1100));
type AuthorityServer = Awaited<ReturnType<typeof startLocalAuthority>>;
const stop = (server: AuthorityServer) => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));

describe.skipIf(process.platform === 'win32')('Phase XIII authorized workload enrollment', () => {
  it('binds the scoped owner, witness root, key, revision, CAS digest and enrollment intent', () => {
    const key = hybridKeygen('ml-dsa-65', 'native');
    const authority = { domain: 'ops', storeId: 'local', authorityId: 'authority', rootDigest: 'a'.repeat(64) };
    const request = { action: 'register', operationId: 'enroll-one', expectedRevision: 10, expectedSnapshotDigest: 'b'.repeat(64),
      target: workload, publicKey: key.publicKey, validFrom: 1, validUntil: 1000 };
    const challenge = { payload: { format: 1, commandDigest: hash({ format: 1, method: 'POST', route: transition,
      authority, owner: 'registrar', ...request }), nonce: 'a'.repeat(43), issuedAt: 1, expiresAt: 45001 },
      signature: 'a'.repeat(88) };
    const signable = (a: typeof authority, o: string, r: typeof request) => workloadRegistrationSigningBytes(a, o, r, challenge);
    const bytes = signable(authority, 'registrar', request);
    const proof = hybridSign(key.privateKey, bytes, 'native');
    expect(bytes.toString()).toMatch(/^sigilrail-workload-registration-proof:v1\n/);
    expect(hybridVerify(request.publicKey, bytes, proof, 'native').ok).toBe(true);
    expect(() => signable(authority, 'other-owner', request)).toThrow(/Challenge does not match/);
    expect(() => signable({ ...authority, domain: 'other' }, 'registrar', request)).toThrow(/Challenge does not match/);
    expect(() => signable({ ...authority, storeId: 'other' }, 'registrar', request)).toThrow(/Challenge does not match/);
    expect(() => signable({ ...authority, authorityId: 'other' }, 'registrar', request)).toThrow(/Challenge does not match/);
    expect(() => signable({ ...authority, rootDigest: 'c'.repeat(64) }, 'registrar', request)).toThrow(/Challenge does not match/);
    expect(() => signable(authority, 'registrar', { ...request, expectedRevision: 11 })).toThrow(/Challenge does not match/);
    expect(() => signable(authority, 'registrar', { ...request, expectedSnapshotDigest: 'd'.repeat(64) })).toThrow(/Challenge does not match/);
    expect(() => signable(authority, 'registrar', { ...request, operationId: 'another-op' })).toThrow(/Challenge does not match/);
    expect(() => signable(authority, 'registrar', { ...request, target: { ...workload, tenant: 'another-team' } })).toThrow(/Challenge does not match/);
    expect(() => signable(authority, 'registrar', { ...request, validUntil: 1001 })).toThrow(/Challenge does not match/);
    const next = hybridKeygen('ml-dsa-65', 'native');
    expect(() => signable(authority, 'registrar', { ...request, publicKey: next.publicKey })).toThrow(/Challenge does not match/);
    expect(() => workloadRegistrationSigningBytes(authority, 'registrar', { ...request,
      target: { ...workload, purpose: 'agent-identity' } }, challenge)).toThrow(/purpose/);
  });

  it('refuses strict startup without an independent witness and a migrated store', async () => {
    const h = fixture = await deployment();
    seal(h.ac, { ...h.acfg, requireWorkloadRegistrationProof: true });
    await expect(startLocalAuthority(h.ac)).rejects.toThrow(/migrated independent witness/);
    seal(h.ac, { ...h.acfg, requireWorkloadRegistrationProof: true,
      independentWitness: { roots: h.roots, endpoint: h.endpoints.wsubmit } });
    await expect(startLocalAuthority(h.ac)).rejects.toThrow();
  }, 30_000);

  it('issues a short-lived scoped challenge and returns an exact accepted retry after expiry and restart', async () => {
    const h = fixture = await deployment();
    const settings = JSON.parse(readFileSync(h.ac, 'utf8'));
    seal(h.ac, {
      ...settings, requireWorkloadRegistrationProof: true,
      operators: h.acfg.operators.map(a => a.scope ? { ...a, scope: { ...a.scope, purpose: 'workload-identity' } } : a),
    });
    cli('pq', 'authority', 'migrate', h.ac, '--commit');
    cli('pq', 'witness', 'init', h.wc);
    await h.start('witness');
    let authority = await startLocalAuthority(h.ac);
    try {
      const before = verifyPublication((await h.call('read', '/v2/current')).publication, h.roots);
      const p = before.receipt.payload;
      const cfg = { domain: h.roots.domain, storeId: h.roots.storeId, authorityId: h.roots.authorityId,
        rootDigest: hash(h.roots) };
      const enrollment = { ...h.register(p.snapshotDigest), target: workload };
      const proofFor = (challenge: unknown) =>
        hybridSign(h.regKey.privateKey, workloadRegistrationSigningBytes(cfg, 'register', enrollment, challenge), 'native');
      await expect(h.call('register', transition, enrollment)).rejects.toThrow();
      await expect(h.call('read', challengeRoute, enrollment)).rejects.toThrow();
      await expect(h.call('register', challengeRoute, { ...enrollment, target: { ...workload, tenant: 'wrong' } })).rejects.toThrow();
      const challenge1 = (await h.call('register', challengeRoute, enrollment)).challenge;
      expect(challenge1.payload.expiresAt - challenge1.payload.issuedAt).toBe(45_000);

      // Controllable Authority clock tests expiry without waiting on real time. The separately running Witness
      // does not inherit this clock, and no new trusted state may be committed with the expired challenge.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(challenge1.payload.expiresAt);
      try {
        await expect(h.call('register', transition, { ...enrollment, challenge: challenge1, proof: proofFor(challenge1) })).rejects.toThrow();
      } finally { clock.mockRestore(); }

      await pauseBudget();
      const { challenge } = await h.call('register', challengeRoute, enrollment);
      const proof = proofFor(challenge);
      const full = { ...enrollment, challenge, proof };
      await expect(h.call('register2', transition, full)).rejects.toThrow();
      const edited = { ...challenge, signature: Buffer.alloc(64).toString('base64') };
      await expect(h.call('register', transition, { ...enrollment, challenge: edited, proof: proofFor(edited) })).rejects.toThrow();
      const accepted = await h.call('register', transition, full);
      expect(accepted).toMatchObject({ state: 'Published', revision: 2, operationId: enrollment.operationId });
      const visible = verifyPublication((await h.call('read', '/v2/current')).publication, h.roots);
      expect(visible.candidate.snapshot.keys).toMatchObject([{ ...workload, publicKey: h.regKey.publicKey, status: 'pending', source: 'register' }]);
      expect(visible.receipt.payload.revision).toBe(2);

      await stop(authority);
      authority = await startLocalAuthority(h.ac);
      const afterExpiry = vi.spyOn(Date, 'now').mockReturnValue(challenge.payload.expiresAt);
      try {
        expect(await h.call('register', transition, full)).toMatchObject({ state: 'Published', revision: 2, receiptDigest: accepted.receiptDigest });
        await expect(h.call('register', transition, { ...full, validUntil: enrollment.validUntil + 1 })).rejects.toThrow();
      } finally { afterExpiry.mockRestore(); }
      const still = verifyPublication((await h.call('read', '/v2/current')).publication, h.roots);
      expect(still.receipt).toEqual(visible.receipt);
    } finally { if (authority.listening) await stop(authority); }
  }, 60_000);
});
