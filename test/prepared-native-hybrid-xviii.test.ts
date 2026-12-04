import { expect, it } from 'vitest';
import { hybridKeygen, hybridSign, hybridVerify, prepareNativeHybridVerifier } from '../src/security/pq.js';

it('reuses pinned native public keys without skipping either signature or trusting later object changes', () => {
  const a = hybridKeygen('ml-dsa-65', 'native'), b = hybridKeygen('ml-dsa-65', 'native');
  const orig = structuredClone(a.publicKey), prepared = prepareNativeHybridVerifier(a.publicKey);
  a.publicKey.ed25519 = b.publicKey.ed25519;
  a.publicKey.mldsa = b.publicKey.mldsa;
  for (const msg of [Buffer.from('first payload'), Buffer.from('second payload')]) {
    const valid = hybridSign(a.privateKey, msg, 'native'), wrong = hybridSign(b.privateKey, msg, 'native');
    const inputs = [
      [valid, true],
      [{ ...valid, ed25519: wrong.ed25519 }, false],
      [{ ...valid, mldsa: wrong.mldsa }, false],
      [{ ...valid, mldsa: valid.mldsa + ' ' }, false],
      [{ ...valid, alg: 'ed25519+ml-dsa-44' }, false],
      [{ alg: valid.alg, ed25519: valid.ed25519 }, false],
      [null, false],
    ] as const;
    for (const [signature, expected] of inputs) {
      expect(prepared(msg, signature)).toBe(expected);
      expect(hybridVerify(orig, msg, signature, 'native').ok).toBe(expected);
    }
    expect(prepared(Buffer.from('different payload'), valid)).toBe(false);
  }
  expect(prepareNativeHybridVerifier(b.publicKey)('new root', hybridSign(b.privateKey, 'new root', 'native'))).toBe(true);
});
