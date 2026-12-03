import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hybridKeygen } from '../src/security/pq.js';
import { TrustStore, type TrustSnapshot } from '../src/security/trust-store.js';
import { checkpointDigest, signCheckpointV2, verifyCheckpointsV2 } from '../src/security/audit-checkpoints.js';
import { readBoundedJson } from '../src/security/trusted-input.js';

const keys = [hybridKeygen('ml-dsa-44'), hybridKeygen('ml-dsa-44')];
const scope = { domain: 'ops', subject: 'gateway', tenant: 'tenant', stream: 'audit', instance: 'gw-a' };
type Pin = TrustSnapshot['keys'][number];
const pin = (n: number, status: Pin['status'], statusChangedAt = 100): Pin => ({
  domain: scope.domain, subject: scope.subject, tenant: scope.tenant, purpose: 'audit-signer',
  keyId: 'rotating', keyVersion: n, publicKey: keys[n - 1]!.publicKey,
  validFrom: 100, validUntil: 900, issuer: 'ops', source: 'operator-pin',
  policyVersion: 1, status, statusChangedAt,
});
const snapshot = (revision: number, ...keys: Pin[]): TrustSnapshot => ({ format: 1, revision, keys });
const cp = (sequence: number, n: number, issuedAt: number, previous: string | null) => signCheckpointV2({
  ...scope, format: 2, sequence, previous, head: 'a'.repeat(64), issuedAt,
  keyId: 'rotating', keyVersion: n, algorithm: 'ml-dsa-44',
}, keys[n - 1]!.privateKey);

describe('public trust store and v2 checkpoint verification', () => {
  it('uses revision CAS, a trusted floor and irreversible revocation', () => {
    const initial = snapshot(1, pin(1, 'active'));
    expect(() => new TrustStore(initial, 2)).toThrow('floor');
    const t = new TrustStore(initial, 1);
    expect(() => t.replace(snapshot(2, pin(1, 'active'), pin(2, 'active')), 1)).toThrow('pending');
    t.replace(snapshot(2, pin(1, 'revoked', 200), pin(2, 'pending', 190)), 1);
    expect(t.resolve(pin(1, 'active'), 300)).toEqual({ ok: false, reason: 'RevokedSigner' });
    expect(() => t.replace(initial, 1)).toThrow('conflict');
    expect(() => t.replace(snapshot(3, pin(1, 'active', 300), pin(2, 'pending', 190)), 2)).toThrow('transition');
    expect(() => t.replace(snapshot(3, pin(2, 'pending', 190)), 2)).toThrow('history');
    t.replace(snapshot(3, pin(1, 'revoked', 200), pin(2, 'active', 300)), 2);
    expect(t.resolve(pin(2, 'active'), 300).ok).toBe(true);
    expect(t.resolve({ ...pin(2, 'active'), tenant: null }, 300)).toEqual({ ok: false, reason: 'UnknownSigner' });
  });

  it('rejects private material or reuse of either public key component', () => {
    const active = pin(1, 'active');
    expect(() => new TrustStore(snapshot(1, { ...active, publicKey: keys[0]!.privateKey }), 1)).toThrow();
    expect(() => new TrustStore(snapshot(1, active, { ...pin(2, 'active'), purpose: 'plugin-signer',
      publicKey: { ...keys[1]!.publicKey, ed25519: keys[0]!.publicKey.ed25519 } }), 1)).toThrow('reused');
  });

  it('verifies a retired signer using an independent witness and a new active signer', () => {
    const trust = new TrustStore(snapshot(4, pin(1, 'retired', 400), pin(2, 'active', 400)), 4);
    const first = cp(10, 1, 200, null);
    const digest = checkpointDigest(first);
    const second = cp(20, 2, 500, digest);
    const independentlyWitnessed = [{ sequence: 10, digest, observedAt: 250 }];
    expect(verifyCheckpointsV2([first, second], trust, scope, { now: 600, independentlyWitnessed }))
      .toEqual({ ok: true, signatureAndCheckpointChain: 'Verified', verifiedThrough: 20, anchoredThrough: 10, logCompleteness: 'Unknown' });
    expect(verifyCheckpointsV2([first, second], trust, scope, { now: 600 })).toMatchObject({ problem: 'UntrustedSigningTime' });
    expect(verifyCheckpointsV2([first, second], trust, scope, { now: 600,
      independentlyWitnessed: [{ ...independentlyWitnessed[0], observedAt: 401 }] })).toMatchObject({ problem: 'UntrustedSigningTime' });
  });

  it('distinguishes scope, purpose, broken order, missing witness and signature failures', () => {
    const first = cp(10, 1, 200, null);
    const second = cp(20, 1, 250, checkpointDigest(first));
    const trust = new TrustStore(snapshot(1, pin(1, 'active')), 1);
    const wrongPurpose = new TrustStore(snapshot(1, { ...pin(1, 'active'), purpose: 'plugin-signer' }), 1);
    expect(verifyCheckpointsV2([first], wrongPurpose, scope, { now: 300 })).toMatchObject({ problem: 'UnknownSigner' });
    expect(verifyCheckpointsV2([first], trust, { ...scope, instance: 'gw-b' }, { now: 300 })).toMatchObject({ problem: 'WrongScope' });
    expect(verifyCheckpointsV2([second], trust, scope, { now: 300 })).toMatchObject({ problem: 'BrokenCheckpointChain' });
    expect(verifyCheckpointsV2([first, first], trust, scope, { now: 300 })).toMatchObject({ problem: 'BrokenCheckpointChain' });
    expect(verifyCheckpointsV2([first], trust, scope, { now: 300, independentlyWitnessed: [
      { sequence: 20, digest: checkpointDigest(second), observedAt: 280 },
    ] })).toMatchObject({ problem: 'MissingCheckpoint', sequence: 20 });
    expect(verifyCheckpointsV2([{ ...first, payload: { ...first.payload, issuedAt: 201 } }], trust, scope, { now: 300 }))
      .toMatchObject({ problem: 'InvalidSignature' });
    const compromised = new TrustStore(snapshot(2, pin(1, 'compromised', 300)), 2);
    expect(verifyCheckpointsV2([first], compromised, scope, { now: 301, independentlyWitnessed: [
      { sequence: 10, digest: checkpointDigest(first), observedAt: 250 },
    ] })).toMatchObject({ problem: 'CompromisedSigner' });
  });

  it('bounds local reads and checks a pin before parsing a trust artifact', () => {
    const d = mkdtempSync(join(tmpdir(), 'trust-input-'));
    try {
      const file = join(d, 'public.json');
      const content = '{"revision":1}';
      writeFileSync(file, content);
      const digest = createHash('sha256').update(content).digest('hex');
      expect(readBoundedJson(file, 100, digest)).toEqual({ revision: 1 });
      expect(() => readBoundedJson(file, 3, digest)).toThrow('size');
      expect(() => readBoundedJson(file, 100, '0'.repeat(64))).toThrow('pin');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});
