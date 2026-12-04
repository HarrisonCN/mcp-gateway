/**
 * ML-DSA (FIPS 204) and the gateway's experimental Ed25519 + ML-DSA signatures.
 * The interchange format is a public key and, for private keys, a 32-byte key generation seed.
 *
 * @module security/pq
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject, type KeyPairKeyObjectResult } from 'node:crypto';
import { ml_dsa44, ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ML_DSA_LENGTHS, ML_DSA_LEVELS, type MlDsaLevel } from './algorithms.js';

export { ML_DSA_LEVELS, type MlDsaLevel } from './algorithms.js';
export type MlDsaBackendPolicy = 'auto' | 'native';
const NOBLE = { 'ml-dsa-44': ml_dsa44, 'ml-dsa-65': ml_dsa65, 'ml-dsa-87': ml_dsa87 } as const;

export interface MlDsaPublicKey {
  kty: 'ML-DSA';
  alg: MlDsaLevel;
  /** Canonical base64 FIPS 204 public key. */
  pub: string;
}

export interface MlDsaKey extends MlDsaPublicKey {
  /** Canonical base64 32-byte key-generation seed (private). */
  seed: string;
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const messageBytes = (message: Uint8Array | string) => typeof message === 'string' ? Buffer.from(message, 'utf8') : message;

function decodeBase64(value: unknown, length: number, label: string): Buffer {
  // Bound allocation before Buffer decodes, then reject aliases, whitespace and nonzero pad bits.
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(length / 3)) {
    throw new Error(`${label} must encode ${length} bytes`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== length || bytes.toString('base64') !== value) {
    bytes.fill(0);
    throw new Error(`${label} must use canonical base64 for ${length} bytes`);
  }
  return bytes;
}

function nodeKey(level: MlDsaLevel, pub: Uint8Array, seed?: Uint8Array): KeyObject {
  // Node's types still target older versions, which lack the ML-DSA AKP JWK members.
  const jwk = { kty: 'AKP', alg: level.toUpperCase(), pub: b64url(pub), ...(seed ? { priv: b64url(seed) } : {}) };
  return seed ? createPrivateKey({ key: jwk as never, format: 'jwk' }) : createPublicKey({ key: jwk as never, format: 'jwk' });
}

function generateNative(level: MlDsaLevel): KeyPairKeyObjectResult {
  return generateKeyPairSync(level as never) as KeyPairKeyObjectResult;
}

function nativeComponents(privateKey: KeyObject): { pub: Buffer; seed: Buffer } {
  const jwk = privateKey.export({ format: 'jwk' }) as { pub?: string; priv?: string };
  if (!jwk.pub || !jwk.priv) throw new Error('native ML-DSA key export has no AKP seed or public key');
  return { pub: Buffer.from(jwk.pub, 'base64url'), seed: Buffer.from(jwk.priv, 'base64url') };
}

const nativeSupport = new Map<MlDsaLevel, boolean>();

function testNative(level: MlDsaLevel): boolean {
  const { privateKey } = generateNative(level);
  const { pub, seed } = nativeComponents(privateKey);
  try {
    const noble = NOBLE[level];
    const other = noble.keygen(seed);
    try {
      if (!pub.equals(other.publicKey)) return false;
      const message = Buffer.from('mcp-gateway ML-DSA provider self-test');
      const nativeSignature = sign(null, message, nodeKey(level, pub, seed));
      return noble.verify(nativeSignature, message, pub) &&
        verify(null, message, nodeKey(level, pub), noble.sign(message, other.secretKey));
    } finally {
      other.secretKey.fill(0);
    }
  } finally {
    seed.fill(0);
  }
}

function supportsNative(level: MlDsaLevel): boolean {
  const cached = nativeSupport.get(level);
  if (cached !== undefined) return cached;
  let supported = false;
  try {
    supported = testNative(level);
  } catch {
    // A native API can be present without an enabled provider or working AKP import.
  }
  nativeSupport.set(level, supported);
  return supported;
}

/** Runtime selection qualified separately for each parameter set by bidirectional interop. */
export function pqBackend(level: MlDsaLevel = 'ml-dsa-65', policy: MlDsaBackendPolicy = 'auto'): { backend: 'node' | 'noble'; note: string } {
  if (!ML_DSA_LEVELS.includes(level)) throw new Error('unsupported ML-DSA parameter set');
  if (supportsNative(level)) {
    return { backend: 'node', note: `node:crypto (Node ${process.versions.node}, OpenSSL ${process.versions.openssl}); ${level} passed cross-implementation self-test` };
  }
  if (policy === 'native') throw new Error(`native ${level} is unavailable or failed its self-test`);
  return { backend: 'noble', note: `native ${level} is unavailable or failed its self-test; using the experimental @noble/post-quantum backend` };
}

export function mlDsaKeygen(level: MlDsaLevel = 'ml-dsa-65', policy: MlDsaBackendPolicy = 'auto'): MlDsaKey {
  const { backend } = pqBackend(level, policy);
  if (backend === 'node') {
    const { pub, seed } = nativeComponents(generateNative(level).privateKey);
    try {
      return { kty: 'ML-DSA', alg: level, pub: b64(pub), seed: b64(seed) };
    } finally {
      seed.fill(0);
    }
  }
  const seed = randomBytes(32);
  try {
    const { publicKey, secretKey } = NOBLE[level].keygen(seed);
    secretKey.fill(0);
    return { kty: 'ML-DSA', alg: level, pub: b64(publicKey), seed: b64(seed) };
  } finally {
    seed.fill(0);
  }
}

export function publicPart(key: MlDsaKey | MlDsaPublicKey): MlDsaPublicKey {
  return { kty: 'ML-DSA', alg: key.alg, pub: key.pub };
}

function readPublicKey(json: unknown): MlDsaPublicKey {
  const key = json as Partial<MlDsaPublicKey> | null;
  if (!key || key.kty !== 'ML-DSA' || !key.alg || !ML_DSA_LEVELS.includes(key.alg) || typeof key.pub !== 'string') {
    throw new Error('invalid ML-DSA key metadata');
  }
  return { kty: 'ML-DSA', alg: key.alg, pub: key.pub };
}

export function parseMlDsaKey(json: unknown, needPrivate: true, policy?: MlDsaBackendPolicy): MlDsaKey;
export function parseMlDsaKey(json: unknown, needPrivate: false, policy?: MlDsaBackendPolicy): MlDsaPublicKey;
export function parseMlDsaKey(json: unknown, needPrivate: boolean, policy: MlDsaBackendPolicy = 'auto'): MlDsaKey | MlDsaPublicKey {
  const key = readPublicKey(json);
  const pub = decodeBase64(key.pub, ML_DSA_LENGTHS[key.alg].publicKey, `${key.alg} public key`);
  if (!needPrivate) return key;
  const encoded = (json as Partial<MlDsaKey>).seed;
  const seed = decodeBase64(encoded, 32, 'ML-DSA seed');
  try {
    const { backend } = pqBackend(key.alg, policy);
    if (backend === 'node') {
      // AKP JWK imports enforce that the public key matches the private seed.
      try {
        nodeKey(key.alg, pub, seed);
      } catch {
        throw new Error('ML-DSA key: seed does not match pub or key import failed');
      }
    } else {
      const derived = NOBLE[key.alg].keygen(seed);
      derived.secretKey.fill(0);
      if (!pub.equals(derived.publicKey)) throw new Error('ML-DSA key: seed does not match pub');
    }
    return { ...key, seed: encoded! };
  } finally {
    seed.fill(0);
  }
}

export function mlDsaSign(key: MlDsaKey, message: Uint8Array | string, policy: MlDsaBackendPolicy = 'auto'): string {
  const { alg, pub } = readPublicKey(key);
  const backend = pqBackend(alg, policy).backend;
  const publicKey = decodeBase64(pub, ML_DSA_LENGTHS[alg].publicKey, 'ML-DSA public key');
  const seed = decodeBase64(key.seed, 32, 'ML-DSA seed');
  const data = messageBytes(message);
  try {
    if (backend === 'node') return b64(sign(null, data, nodeKey(alg, publicKey, seed)));
    const derived = NOBLE[alg].keygen(seed);
    try {
      if (!publicKey.equals(derived.publicKey)) throw new Error('ML-DSA key: seed does not match pub');
      return b64(NOBLE[alg].sign(data, derived.secretKey));
    } finally {
      derived.secretKey.fill(0);
    }
  } finally {
    seed.fill(0);
  }
}

export function mlDsaVerify(key: MlDsaPublicKey, message: Uint8Array | string, signature: string, policy: MlDsaBackendPolicy = 'auto'): boolean {
  try {
    const { alg, pub } = readPublicKey(key);
    const noble = NOBLE[alg];
    const data = messageBytes(message);
    const sig = decodeBase64(signature, ML_DSA_LENGTHS[alg].signature, 'ML-DSA signature');
    const publicKey = decodeBase64(pub, ML_DSA_LENGTHS[alg].publicKey, 'ML-DSA public key');
    return pqBackend(alg, policy).backend === 'node'
      ? verify(null, data, nodeKey(alg, publicKey), sig)
      : noble.verify(sig, data, publicKey);
  } catch {
    return false;
  }
}

export interface HybridPrivateKey {
  /** Ed25519 PKCS#8 PEM. */
  ed25519: string;
  mldsa: MlDsaKey;
}

export interface HybridPublicKey {
  /** Ed25519 SPKI PEM. */
  ed25519: string;
  mldsa: MlDsaPublicKey;
}

export interface HybridSignature {
  alg: `ed25519+${MlDsaLevel}`;
  ed25519: string;
  mldsa: string;
}

export function ed25519PrivateKey(pem: unknown): KeyObject {
  if (typeof pem !== 'string') throw new Error('expected an Ed25519 private key');
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('expected an Ed25519 private key');
  return key;
}

export function ed25519PublicKey(pem: unknown): KeyObject {
  if (typeof pem !== 'string' || !pem.trimStart().startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('expected an Ed25519 public key');
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('expected an Ed25519 public key');
  return key;
}

export function ed25519Verify(key: string | KeyObject, message: Uint8Array, signature: string): boolean {
  try {
    const publicKey = typeof key === 'string' ? ed25519PublicKey(key) : key;
    return publicKey.type === 'public' && publicKey.asymmetricKeyType === 'ed25519' &&
      verify(null, message, publicKey, decodeBase64(signature, 64, 'Ed25519 signature'));
  } catch {
    return false;
  }
}

export function hybridKeygen(level: MlDsaLevel = 'ml-dsa-65', policy: MlDsaBackendPolicy = 'auto'): { privateKey: HybridPrivateKey; publicKey: HybridPublicKey } {
  const ml = mlDsaKeygen(level, policy);
  const ed = generateKeyPairSync('ed25519');
  return {
    privateKey: { ed25519: ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), mldsa: ml },
    publicKey: { ed25519: ed.publicKey.export({ type: 'spki', format: 'pem' }).toString(), mldsa: publicPart(ml) },
  };
}

export function hybridSign(key: HybridPrivateKey, message: Uint8Array | string, policy: MlDsaBackendPolicy = 'auto'): HybridSignature {
  const data = messageBytes(message);
  return {
    alg: `ed25519+${key.mldsa.alg}`,
    ed25519: b64(sign(null, data, ed25519PrivateKey(key.ed25519))),
    mldsa: mlDsaSign(key.mldsa, data, policy),
  };
}

export type HybridVerify = { ok: true } | { ok: false; reason: string };

/**
 * A verifier for one immutable, already configured native public key.
 * Retains exactly two public KeyObjects; performs both required verifications on
 * each accepted message and never stores a verdict or a current-trust decision.
 */
export function prepareNativeHybridVerifier(key: HybridPublicKey): (message: Uint8Array | string, signature: unknown) => boolean {
  const { alg, pub } = readPublicKey(key.mldsa);
  if (pqBackend(alg, 'native').backend !== 'node') throw new Error('Native hybrid verification unavailable');
  const ed = ed25519PublicKey(key.ed25519), sizes = ML_DSA_LENGTHS[alg];
  const ml = nodeKey(alg, decodeBase64(pub, sizes.publicKey, 'ML-DSA public key'));
  const algorithm = 'ed25519+' + alg;
  return (message, signature) => {
    try {
      const sig = signature as Partial<HybridSignature> | null;
      if (!sig || sig.alg !== algorithm || typeof sig.ed25519 !== 'string' || typeof sig.mldsa !== 'string') return false;
      const data = messageBytes(message);
      return ed25519Verify(ed, data, sig.ed25519) &&
        verify(null, data, ml, decodeBase64(sig.mldsa, sizes.signature, 'ML-DSA signature'));
    } catch { return false; }
  };
}

export function hybridVerify(key: HybridPublicKey, message: Uint8Array | string, signature: unknown, policy: MlDsaBackendPolicy = 'auto'): HybridVerify {
  const sig = signature as Partial<HybridSignature> | null;
  if (!sig || typeof sig.ed25519 !== 'string' || typeof sig.mldsa !== 'string') return { ok: false, reason: 'malformed hybrid signature' };
  const expected = `ed25519+${key.mldsa.alg}`;
  if (sig.alg !== expected) return { ok: false, reason: 'hybrid signature algorithm mismatch' };
  const data = messageBytes(message);
  if (!ed25519Verify(key.ed25519, data, sig.ed25519)) return { ok: false, reason: 'Ed25519 signature does not verify' };
  if (!mlDsaVerify(key.mldsa, data, sig.mldsa, policy)) return { ok: false, reason: `${key.mldsa.alg} signature does not verify` };
  return { ok: true };
}
