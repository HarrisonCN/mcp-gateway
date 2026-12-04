import { createPublicKey } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  ed25519PrivateKey, ed25519PublicKey, hybridSign, hybridVerify, parseMlDsaKey, publicPart,
  type HybridPrivateKey, type HybridPublicKey, type HybridSignature, type HybridVerify, type MlDsaBackendPolicy,
} from './pq.js';

export const DOMAIN = {
  identity: 'mcp-gateway-identity:v1',
  manifest: 'mcp-gateway-tool-manifest:v1',
  audit: 'mcp-gateway-audit:v1',
} as const;

/** Stable ordering for the gateway's existing JSON signature format. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const pairs = Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`);
    return `{${pairs.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function readPqJson(file: string): unknown {
  const contents = readFileSync(file, 'utf8');
  try {
    return JSON.parse(contents);
  } catch {
    // JSON.parse errors may quote the input, including a private seed or PEM.
    throw new Error('invalid post-quantum JSON file');
  }
}

export function loadHybridKey(file: string, backend: MlDsaBackendPolicy = 'auto'): { privateKey: HybridPrivateKey; publicKey: HybridPublicKey } {
  return parseHybridPrivateKey(readPqJson(file), backend);
}

export function parseHybridPrivateKey(value: unknown, backend: MlDsaBackendPolicy) {
  const raw = value as Partial<HybridPrivateKey> | null;
  let ed;
  try {
    ed = ed25519PrivateKey(raw?.ed25519);
  } catch {
    throw new Error('invalid Ed25519 identity private key');
  }
  const ml = parseMlDsaKey(raw?.mldsa, true, backend);
  return {
    privateKey: { ed25519: raw!.ed25519!, mldsa: ml },
    publicKey: { ed25519: createPublicKey(ed).export({ type: 'spki', format: 'pem' }).toString(), mldsa: publicPart(ml) },
  };
}

function parseHybridPublicKey(value: unknown): HybridPublicKey {
  const raw = value as Partial<HybridPublicKey> | null;
  const key = ed25519PublicKey(raw?.ed25519);
  return { ed25519: key.export({ type: 'spki', format: 'pem' }).toString(), mldsa: parseMlDsaKey(raw?.mldsa, false) };
}

export function loadHybridPublicKey(file: string): HybridPublicKey {
  return parseHybridPublicKey(readPqJson(file));
}

/** Create both files exclusively. Roll back only entries created by this invocation. */
export function writeHybridKeyFiles(prefix: string, keys: { privateKey: HybridPrivateKey; publicKey: HybridPublicKey }): void {
  const created: Array<{ path: string; fd: number }> = [];
  const outputs = [
    { path: `${prefix}.hybrid.json`, data: keys.privateKey, mode: 0o600 },
    { path: `${prefix}.pub.json`, data: keys.publicKey, mode: 0o644 },
  ];
  try {
    for (const { path, mode } of outputs) created.push({ path, fd: openSync(path, 'wx', mode) });
    for (const [i, file] of created.entries()) {
      writeFileSync(file.fd, JSON.stringify(outputs[i]!.data, null, 2) + '\n');
      fsyncSync(file.fd);
    }
  } catch (error) {
    for (const { path } of created) unlinkSync(path);
    throw error;
  } finally {
    for (const { fd } of created) closeSync(fd);
  }
}

export interface SignedDocument<T> {
  payload: T;
  keyId: string;
  signature: HybridSignature;
}

export function signDocument<T extends Record<string, unknown>>(
  payload: T, keyId: string, key: HybridPrivateKey, domain: string, backend: MlDsaBackendPolicy = 'auto',
): SignedDocument<T & { keyId: string; signatureAlgorithm: HybridSignature['alg'] }> {
  const bound = { ...payload, keyId, signatureAlgorithm: `ed25519+${key.mldsa.alg}` as const };
  return { payload: bound, keyId, signature: hybridSign(key, `${domain}\n${canonical(bound)}`, backend) };
}

interface VerificationOptions {
  keyId?: string;
  subject?: string;
  now?: Date;
  backend?: MlDsaBackendPolicy;
}

function coversTime(start: unknown, end: unknown, now: Date): boolean {
  const from = typeof start === 'string' ? Date.parse(start) : NaN;
  const to = typeof end === 'string' ? Date.parse(end) : NaN;
  return from <= now.getTime() && now.getTime() < to;
}

/** Verify using an externally selected key; the embedded identity key is signed data. */
export function verifyDocument(doc: unknown, key: HybridPublicKey, domain: string, opts: VerificationOptions = {}): HybridVerify {
  const d = doc as Partial<SignedDocument<Record<string, unknown>>> | null;
  if (!d?.payload || typeof d.payload !== 'object' || Array.isArray(d.payload) || !d.signature) {
    return { ok: false, reason: 'invalid signed document' };
  }

  const payload = d.payload;
  if (typeof d.keyId !== 'string' || !d.keyId || d.keyId !== payload.keyId || (opts.keyId !== undefined && d.keyId !== opts.keyId)) {
    return { ok: false, reason: 'signed key id does not match the expected identity' };
  }
  if (opts.subject !== undefined && opts.subject !== payload.subject) {
    return { ok: false, reason: 'signed subject does not match the expected identity' };
  }
  // Existing identity documents signed their key id and the two algorithm names in the payload.
  const legacy = payload.algorithms as { classical?: unknown; postQuantum?: unknown } | null | undefined;
  const legacyIdentity = domain === DOMAIN.identity && payload.signatureAlgorithm === undefined &&
    legacy?.classical === 'Ed25519' && legacy.postQuantum === key.mldsa.alg.toUpperCase();
  if (!legacyIdentity && payload.signatureAlgorithm !== `ed25519+${key.mldsa.alg}`) {
    return { ok: false, reason: 'signed algorithm does not match the trusted key' };
  }

  const now = opts.now ?? new Date();
  if (domain === DOMAIN.identity && (payload.type !== 'mcp-gateway-identity' || !coversTime(payload.notBefore, payload.notAfter, now))) {
    return { ok: false, reason: 'identity is outside its validity window or has an invalid type' };
  }
  if (domain === DOMAIN.manifest && (payload.type !== 'mcp-gateway-tool-manifest' || !coversTime(payload.issuedAt, payload.expiresAt, now))) {
    return { ok: false, reason: 'manifest is outside its validity window or has an invalid type' };
  }

  try {
    const result = hybridVerify(key, `${domain}\n${canonical(payload)}`, d.signature, opts.backend);
    if (!result.ok || domain !== DOMAIN.identity) return result;
    const embedded = parseHybridPublicKey(payload.publicKey);
    const trusted = parseHybridPublicKey(key);
    if (embedded.ed25519 !== trusted.ed25519 || embedded.mldsa.alg !== trusted.mldsa.alg || embedded.mldsa.pub !== trusted.mldsa.pub) {
      return { ok: false, reason: 'signed public key does not match the trusted key' };
    }
    return result;
  } catch {
    return { ok: false, reason: 'signed document could not be verified' };
  }
}
