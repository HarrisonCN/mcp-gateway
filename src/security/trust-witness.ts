import { canonical } from './pq-documents.js';
import { ed25519Verify } from './pq.js';

const SIGNATURE_CONTEXT = 'sigilrail-trust-witness-receipt:v1';
const PAYLOAD_KEYS = [
  'format', 'domain', 'storeId', 'witnessId', 'revision', 'snapshotDigest', 'previousSnapshotDigest', 'observedAt',
] as const;
const RECEIPT_KEYS = ['payload', 'signature'] as const;

export interface TrustReceiptPayload {
  readonly format: 1;
  readonly domain: string;
  readonly storeId: string;
  readonly witnessId: string;
  readonly revision: number;
  readonly snapshotDigest: string;
  readonly previousSnapshotDigest: string | null;
  /** UTC ISO 8601 timestamp with millisecond precision. */
  readonly observedAt: string;
}

export interface TrustReceipt {
  readonly payload: TrustReceiptPayload;
  /** Canonical padded base64 Ed25519 signature. */
  readonly signature: string;
}

/** The verification key and binding must be established through an independent trusted channel. */
export interface TrustWitnessPin {
  readonly domain: string;
  readonly storeId: string;
  readonly witnessId: string;
  readonly publicKey: string;
}

function invalidReceipt(): Error {
  return new Error('Invalid trust witness receipt');
}

function exactRecord<K extends string>(input: unknown, fields: readonly K[]): Record<K, unknown> {
  const values = Object.create(null) as Record<K, unknown>;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalidReceipt();
  const prototype = Object.getPrototypeOf(input);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(input).length !== fields.length) {
    throw invalidReceipt();
  }
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw invalidReceipt();
    values[field] = descriptor.value;
  }
  return values;
}

function exactId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function sha256Hex(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

function canonicalUtc(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function parsePayload(input: unknown): TrustReceiptPayload {
  const { format, domain, storeId, witnessId, revision, snapshotDigest, previousSnapshotDigest, observedAt } =
    exactRecord(input, PAYLOAD_KEYS);
  if (format !== 1 || !exactId(domain) || !exactId(storeId) || !exactId(witnessId)
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
    || !sha256Hex(snapshotDigest) || !canonicalUtc(observedAt)
    || (previousSnapshotDigest !== null && !sha256Hex(previousSnapshotDigest))
    || ((revision === 1) !== (previousSnapshotDigest === null))) throw invalidReceipt();
  return Object.freeze({ format, domain, storeId, witnessId, revision, snapshotDigest, previousSnapshotDigest, observedAt });
}

function bytes(payload: TrustReceiptPayload): Buffer {
  return Buffer.from(SIGNATURE_CONTEXT + '\n' + canonical(payload), 'utf8');
}

/** Wire-format bytes for an independent witness; this helper does not sign or manage keys. */
export function trustReceiptSigningBytes(payload: TrustReceiptPayload): Buffer {
  return bytes(parsePayload(payload));
}

/**
 * Checks the signature and receipt binding only. The caller must enforce continuity, an independently
 * trusted floor, and freshness where required. A valid signature alone does not establish those facts.
 */
export function verifyTrustReceipt(input: unknown, trusted: TrustWitnessPin, now = Date.now()): TrustReceipt {
  let payload: TrustReceiptPayload;
  let signature: string;
  try {
    const receipt = exactRecord(input, RECEIPT_KEYS);
    payload = parsePayload(receipt.payload);
    if (typeof receipt.signature !== 'string' || receipt.signature.length !== 88
      || !/^[A-Za-z0-9+/]{86}==$/.test(receipt.signature)) throw invalidReceipt();
    signature = receipt.signature;
  } catch {
    // Serialization and shape errors never include caller-supplied values.
    throw invalidReceipt();
  }
  if (!Number.isFinite(now) || Date.parse(payload.observedAt) > now) {
    throw new Error('Trust witness receipt observation time is invalid');
  }
  if (!trusted || payload.domain !== trusted.domain || payload.storeId !== trusted.storeId
    || payload.witnessId !== trusted.witnessId) {
    throw new Error('Trust witness receipt does not match the pinned scope');
  }
  if (typeof trusted.publicKey !== 'string' || trusted.publicKey.length > 1024
    || !ed25519Verify(trusted.publicKey, bytes(payload), signature)) {
    throw new Error('Trust witness receipt signature is invalid');
  }
  return Object.freeze({ payload, signature });
}
