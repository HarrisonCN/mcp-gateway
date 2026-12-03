/** Local reference authority. The deployment operator maintains the release pin outside DB backups. */
import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { applyDurableTrust, durableTrustDigest, readDurableTrustHead } from './durable-trust.js';
import { canonical } from './pq-documents.js';
import { ed25519PublicKey } from './pq.js';
import { trustId, trustTime, trustVersion, type TrustSnapshot } from './trust-store.js';
import { trustReceiptSigningBytes, type TrustReceipt, type TrustReceiptPayload } from './trust-witness.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const absolutePath = z.string().max(4096).refine(isAbsolute);
const purpose = z.enum(['gateway-identity', 'agent-identity', 'audit-signer', 'plugin-signer', 'gitops-signer',
  'configuration-signer', 'release-signer', 'federation-peer', 'edge-node']);
const selector = z.object({ subject: trustId, tenant: trustId.nullable(), purpose, keyId: trustId, keyVersion: trustVersion }).strict();
const role = z.enum(['read', 'register', 'lifecycle', 'revoke', 'anchor']);
const auth = z.object({ id: trustId, tokenSha256: digest, role,
  scope: selector.pick({ subject: true, tenant: true, purpose: true }).strict().optional() }).strict();
const config = z.object({ port: z.number().int().min(1024).max(65535), db: absolutePath, pinFile: absolutePath,
  signingKeyFile: absolutePath, witnessPublicKey: z.string().max(256), domain: trustId, storeId: trustId, witnessId: trustId,
  operators: z.array(auth).min(1).max(32) }).strict();
const pinSchema = z.object({ revision: trustVersion, receiptDigest: digest }).strict();
const requestBase = z.object({ operationId: trustId, expectedRevision: trustVersion, expectedSnapshotDigest: digest, target: selector });
const mutation = z.discriminatedUnion('action', [
  requestBase.extend({ action: z.literal('register'), validFrom: trustTime, validUntil: trustTime,
    publicKey: z.object({ ed25519: z.string().max(256),
      mldsa: z.object({ kty: z.literal('ML-DSA'), alg: z.enum(['ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87']), pub: z.string().max(3500) }).strict(),
    }).strict() }).strict(),
  requestBase.extend({ action: z.enum(['activate', 'retire', 'revoke', 'compromise']) }).strict(),
]);
type Pin = z.infer<typeof pinSchema>;
type Operator = z.infer<typeof auth>;
type Mutation = z.infer<typeof mutation>;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const receiptPin = (receipt: TrustReceipt): Pin => ({ revision: receipt.payload.revision, receiptDigest: sha(canonical(receipt)) });
const matches = (a: Pin, b: Pin) => a.revision === b.revision && a.receiptDigest === b.receiptDigest;
const sameScope = (a: NonNullable<Operator['scope']>, b: NonNullable<Operator['scope']>) =>
  a.subject === b.subject && a.tenant === b.tenant && a.purpose === b.purpose;

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function fileText(path: string, limit: number, secret: boolean): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > limit ||
        (secret ? st.uid !== process.getuid?.() || !!(st.mode & 0o077) : !!(st.mode & 0o022))) {
      throw new Error('Unprotected or oversized authority file');
    }
    const buf = Buffer.alloc(st.size + 1);
    let at = 0;
    while (at < buf.length) {
      const n = readSync(fd, buf, at, buf.length - at, at);
      if (!n) break;
      at += n;
    }
    if (at !== st.size) throw new Error('Authority file changed while reading');
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, at));
  } finally { closeSync(fd); }
}

function setup(path: string) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') throw new Error('Authority requires a supported POSIX deployment');
  const cfg = config.parse(JSON.parse(fileText(path, 32768, true)));
  if (new Set(cfg.operators.map(o => o.id)).size !== cfg.operators.length ||
      new Set(cfg.operators.map(o => o.tokenSha256)).size !== cfg.operators.length ||
      cfg.operators.some(o => (o.role === 'read' || o.role === 'anchor') === !!o.scope)) {
    throw new Error('Invalid authority role assignment');
  }
  const key = createPrivateKey(fileText(cfg.signingKeyFile, 4096, true));
  const pinned = ed25519PublicKey(cfg.witnessPublicKey);
  if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(pinned)) throw new Error('Authority key does not match configured root');
  const witness = { domain: cfg.domain, storeId: cfg.storeId, witnessId: cfg.witnessId, publicKey: cfg.witnessPublicKey };
  return { cfg, witness, key };
}
type Setup = ReturnType<typeof setup>;

function issue(snapshot: TrustSnapshot, previous: string | null, time: number, s: Setup): TrustReceipt {
  const payload: TrustReceiptPayload = {
    format: 1, domain: s.witness.domain, storeId: s.witness.storeId, witnessId: s.witness.witnessId,
    revision: snapshot.revision, snapshotDigest: durableTrustDigest(snapshot), previousSnapshotDigest: previous,
    observedAt: new Date(time).toISOString(),
  };
  return { payload, signature: sign(null, trustReceiptSigningBytes(payload), s.key).toString('base64') };
}

/** Explicit, exclusive provisioning. Never runs as a startup fallback. Only pin metadata is emitted. */
export function initializeLocalAuthority(path: string): Pin {
  const s = setup(path);
  const genesis: TrustSnapshot = { format: 1, revision: 1, keys: [] };
  const receipt = issue(genesis, null, Date.now(), s);
  applyDurableTrust(s.cfg.db, s.witness, genesis, receipt, true);
  return receiptPin(receipt);
}

const MAX_BODY = 16384;
async function input(req: IncomingMessage): Promise<Mutation> {
  const n = req.headers['content-length'];
  if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] ||
      typeof n !== 'string' || !/^[1-9][0-9]{0,4}$/.test(n)) throw new Refusal(400, 'InvalidInput');
  if (Number(n) > MAX_BODY) throw new Refusal(413, 'InputTooLarge');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > Number(n)) throw new Refusal(413, 'InputTooLarge');
    parts.push(chunk);
  }
  try {
    if (size !== Number(n)) throw new Error('Incomplete body');
    return mutation.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))));
  } catch { throw new Refusal(400, 'InvalidInput'); }
}

function response(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(JSON.stringify(data));
}

const transition = { activate: 'active', revoke: 'revoked', compromise: 'compromised' } as const;

export async function startLocalAuthority(path: string) {
  const s = setup(path);
  let lastPin: Pin | undefined;

  function state() {
    try {
      const pin = pinSchema.parse(JSON.parse(fileText(s.cfg.pinFile, 256, false)));
      if (lastPin && (pin.revision < lastPin.revision ||
          (pin.revision === lastPin.revision && !matches(pin, lastPin)))) throw new Error('Pin rolled back');
      const current = readDurableTrustHead(s.cfg.db, s.witness);
      const currentPin = receiptPin(current.receipt);
      const released = matches(pin, currentPin);
      if (!released && (!current.previousReceipt || !matches(pin, receiptPin(current.previousReceipt)))) {
        throw new Error('Local head does not match the independent pin or its staged successor');
      }
      lastPin = pin;
      return { current, currentPin, released };
    } catch { throw new Refusal(503, 'TrustUnavailable'); }
  }

  function authorize(req: IncomingMessage): Operator {
    const token = req.headers.authorization;
    if (typeof token !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(token)) throw new Refusal(401, 'Unauthorized');
    const hash = Buffer.from(sha(token.slice(7)), 'hex');
    let operator: Operator | undefined;
    for (const candidate of s.cfg.operators) {
      if (timingSafeEqual(hash, Buffer.from(candidate.tokenSha256, 'hex'))) operator = candidate;
    }
    if (!operator) throw new Refusal(401, 'Unauthorized');
    return operator;
  }

  function stage(op: Mutation, operator: Operator) {
    const expectedRole = op.action === 'register' ? 'register' :
      op.action === 'revoke' || op.action === 'compromise' ? 'revoke' : 'lifecycle';
    if (operator.role !== expectedRole || !operator.scope || !sameScope(operator.scope, op.target)) {
      throw new Refusal(403, 'Forbidden');
    }
    const { current, released } = state();
    const previous = current.receipt.payload;
    if (!released) throw new Refusal(409, 'ApprovalPending');
    if (previous.revision !== op.expectedRevision || previous.snapshotDigest !== op.expectedSnapshotDigest) {
      throw new Refusal(409, 'RevisionConflict');
    }
    const keys = current.snapshot.keys;
    const i = keys.findIndex(k => sameScope(k, op.target) && k.keyId === op.target.keyId && k.keyVersion === op.target.keyVersion);
    const now = Date.now();
    if (now < Date.parse(previous.observedAt)) throw new Refusal(503, 'ClockUnavailable');
    if (op.action === 'register') {
      if (i >= 0) throw new Refusal(409, 'AlreadyRegistered');
      if (op.validUntil <= now || op.validFrom >= op.validUntil) throw new Refusal(422, 'InvalidTransition');
      keys.push({ ...op.target, domain: s.cfg.domain, status: 'pending', statusChangedAt: now,
        publicKey: op.publicKey, validFrom: op.validFrom, validUntil: op.validUntil,
        issuer: s.cfg.witnessId, source: operator.id, policyVersion: 1 });
    } else {
      const old = keys[i];
      if (!old || now <= old.statusChangedAt || (op.action === 'activate' && (now < old.validFrom || now >= old.validUntil))) {
        throw new Refusal(422, 'InvalidTransition');
      }
      const status = op.action === 'retire' ? (old.status === 'retiring' ? 'retired' : 'retiring') : transition[op.action];
      if (status === old.status) throw new Refusal(422, 'InvalidTransition');
      keys[i] = { ...old, status, statusChangedAt: now };
    }
    const next = { format: 1 as const, revision: previous.revision + 1, keys };
    try {
      // Validate before signing; this in-memory CAS does not persist or expose the candidate.
      current.store.replace(next, previous.revision);
      const receipt = issue(next, previous.snapshotDigest, now, s);
      try { applyDurableTrust(s.cfg.db, s.witness, next, receipt); }
      catch { throw new Refusal(503, 'CommitUnavailable'); }
      return { ...receiptPin(receipt), snapshotDigest: receipt.payload.snapshotDigest, operationId: op.operationId };
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal(422, 'InvalidTransition');
    }
  }

  state(); // Never start from a missing pin, corrupt history or a restored released revision.
  let window = performance.now(), calls = 0;
  const server = createServer({ headersTimeout: 2500, requestTimeout: 5000,
    connectionsCheckingInterval: 1000, maxHeaderSize: 4096 }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return response(res, 200, { ok: true });
      const now = performance.now();
      if (now - window >= 1000) { window = now; calls = 0; }
      if (++calls > 12) throw new Refusal(429, 'Busy');
      const operator = authorize(req);
      if (req.method === 'GET' && (req.url === '/v1/current' || req.url === '/readyz') && operator.role === 'read') {
        const { current, released } = state();
        if (!released) throw new Refusal(503, 'ApprovalPending');
        if (req.url === '/readyz') return response(res, 200, { ok: true, revision: current.snapshot.revision });
        return response(res, 200, { snapshot: current.snapshot, receipt: current.receipt });
      }
      if (req.method === 'GET' && (req.url === '/v1/status' || req.url === '/v1/candidate') && operator.role === 'anchor') {
        const { current, currentPin, released } = state();
        return response(res, 200, { ...currentPin, snapshotDigest: current.receipt.payload.snapshotDigest, released,
          ...(req.url === '/v1/candidate' ? { snapshot: current.snapshot } : {}) });
      }
      if (req.method === 'POST' && req.url === '/v1/transition') {
        if (operator.role === 'read' || operator.role === 'anchor') throw new Refusal(403, 'Forbidden');
        return response(res, 202, { state: 'AwaitingIndependentPin', ...stage(await input(req), operator) });
      }
      return response(res, 404, { problem: 'NotFound' });
    } catch (e) {
      if (!res.headersSent && !res.destroyed) response(res, e instanceof Refusal ? e.status : 503,
        { problem: e instanceof Refusal ? e.code : 'TrustUnavailable' });
    }
  });
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(5000, socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: s.cfg.port, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
