/** Native KeyObject reuse feasibility probe. Not imported by the production runtime. */
import { ML_DSA_LENGTHS } from '../dist/security/algorithms.js';
import { createPublicKey, verify } from 'node:crypto';
import { hybridKeygen, hybridSign, hybridVerify, ed25519PublicKey, pqBackend } from '../dist/security/pq.js';

const key = hybridKeygen('ml-dsa-65', 'native');
const message = Buffer.from('Sigilrail H1 local native provider benchmark');
const currentSig = hybridSign(key.privateKey, message, 'native');
function canonicalB64(text, size) {
  if (typeof text !== 'string' || text.length !== 4 * Math.ceil(size / 3)) throw new Error('Bad base64 size');
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length !== size || bytes.toString('base64') !== text) throw new Error('Noncanonical base64');
  return bytes;
}
function prepare(publicKey) {
  const { kty, alg, pub } = publicKey.mldsa;
  if (kty !== 'ML-DSA' || alg !== 'ml-dsa-65' || pqBackend(alg, 'native').backend !== 'node') throw new Error('Native ML-DSA-65 required');
  const ed = ed25519PublicKey(publicKey.ed25519), { publicKey: publicBytes, signature: signatureBytes } = ML_DSA_LENGTHS[alg];
  const ml = createPublicKey({ format: 'jwk', key: { kty: 'AKP', alg: alg.toUpperCase(), pub: canonicalB64(pub, publicBytes).toString('base64url') } });
  // Holds only the parsed public keys; never memoizes a signature or authorization verdict.
  return (input, sig) => {
    try {
      return sig?.alg === 'ed25519+ml-dsa-65' &&
        verify(null, input, ed, canonicalB64(sig.ed25519, 64)) &&
        verify(null, input, ml, canonicalB64(sig.mldsa, signatureBytes));
    } catch { return false; }
  };
}
const prepared = prepare(key.publicKey);
const legacy = (m, sig) => hybridVerify(key.publicKey, m, sig, 'native').ok;
const unrelated = hybridSign(key.privateKey, Buffer.from('different test fixture'), 'native');
const cases = [
  [currentSig, true],
  [{ ...currentSig, ed25519: unrelated.ed25519 }, false],
  [{ ...currentSig, mldsa: unrelated.mldsa }, false],
  [{ ...currentSig, mldsa: currentSig.mldsa + ' ' }, false],
  [{ ...currentSig, alg: 'ed25519+ml-dsa-44' }, false],
  [null, false],
];
for (const [sig, expected] of cases) if (legacy(message, sig) !== expected || prepared(message, sig) !== expected) {
  throw new Error('Hybrid verifier differential failed');
}

const rounds = 5, n = 320, samples = [];
for (let i = 0; i < 80; i++) { legacy(message, currentSig); prepared(message, currentSig); }
for (let i = 0; i < rounds; i++) {
  const order = i % 2 ? ['prepared', 'legacy'] : ['legacy', 'prepared'];
  const sample = { order };
  for (const name of order) {
    const run = name === 'legacy' ? legacy : prepared;
    const start = performance.now();
    for (let j = 0; j < n; j++) if (!run(message, currentSig)) throw new Error('Expected valid hybrid signature');
    sample[name] = (performance.now() - start) / n;
  }
  samples.push(sample);
}
const p50 = name => samples.map(sample => sample[name]).sort((a,b) => a-b)[2];
console.log(JSON.stringify({ node: process.version, openssl: process.versions.openssl, workload: 'valid, same immutable public key; both signatures verified each call',
  rounds, operationsPerRound: n, differentialCases: cases.length, units: 'ms/op', samples,
  legacyP50: p50('legacy'), preparedP50: p50('prepared'), ratio: p50('legacy') / p50('prepared') }, null, 2));
