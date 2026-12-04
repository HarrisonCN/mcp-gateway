/** Local reference authority. The deployment operator maintains the release pin outside DB backups. */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, timingSafeEqual } from 'node:crypto';
import { boundedBody, listenLocal, protectedText, serverLimits, serviceTls, tlsOptions, TrustHttpError, trustResponse } from './trust-service-io.js';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { applyDurableTrust, durableTrustDigest, enableIndependentWitness, localPublication, readDurableTrustHead, recordedOperation } from './durable-trust.js';
import { authorityPublisher, independentWitness } from './authority-publication.js';
import { hash, verifyPublication } from './witness-v2.js';
import { canonical } from './pq-documents.js';
import { ed25519PublicKey, ed25519Verify, hybridVerify, parseMlDsaKey } from './pq.js';
import { trustId, trustTime, trustVersion, type TrustSnapshot } from './trust-store.js';
import { trustReceiptSigningBytes, type TrustReceipt, type TrustReceiptPayload } from './trust-witness.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const absolutePath = z.string().max(4096).refine(isAbsolute);
const purpose = z.enum(['gateway-identity', 'agent-identity', 'workload-identity', 'audit-signer', 'plugin-signer', 'gitops-signer',
  'configuration-signer', 'release-signer', 'federation-peer', 'edge-node']);
const selector = z.object({ subject: trustId, tenant: trustId.nullable(), purpose, keyId: trustId, keyVersion: trustVersion }).strict();
const role = z.enum(['read', 'register', 'lifecycle', 'revoke', 'anchor']);
const auth = z.object({ id: trustId, tokenSha256: digest, role,
  scope: selector.pick({ subject: true, tenant: true, purpose: true }).strict().optional() }).strict();
const config = z.object({ port: z.number().int().min(1024).max(65535), db: absolutePath, pinFile: absolutePath,
  signingKeyFile: absolutePath, witnessPublicKey: z.string().max(256), domain: trustId, storeId: trustId, witnessId: trustId,
  independentWitness: independentWitness.optional(), tls: serviceTls.optional(),
  requireWorkloadRegistrationProof: z.boolean().default(false), operators: z.array(auth).min(1).max(32) }).strict();
const pinSchema = z.object({ revision: trustVersion, receiptDigest: digest }).strict();
const requestBase = z.object({ operationId: trustId, expectedRevision: trustVersion, expectedSnapshotDigest: digest, target: selector });
const registration = requestBase.extend({ action: z.literal('register'), validFrom: trustTime, validUntil: trustTime,
  publicKey: z.object({ ed25519: z.string().max(256),
    mldsa: z.object({ kty: z.literal('ML-DSA'), alg: z.enum(['ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87']), pub: z.string().max(3500) }).strict(),
  }).strict() }).strict();
const registrationProof = z.object({
  alg: z.literal('ed25519+ml-dsa-65'), ed25519: z.string().length(88), mldsa: z.string().length(4412),
}).strict();
const enrollmentChallengePayload = z.object({
  format: z.literal(1), commandDigest: digest, nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  issuedAt: trustTime, expiresAt: trustTime,
}).strict();
const enrollmentChallenge = z.object({
  payload: enrollmentChallengePayload, signature: z.string().length(88),
}).strict();
const mutation = z.discriminatedUnion('action', [
  registration.extend({ proof: registrationProof.optional(), challenge: enrollmentChallenge.optional() }),
  requestBase.extend({ action: z.enum(['activate', 'retire', 'revoke', 'compromise']) }).strict(),
]);
const registrationAuthority = z.object({ domain: trustId, storeId: trustId, authorityId: trustId, rootDigest: digest }).strict();
type RegistrationAuthority = z.infer<typeof registrationAuthority>;
type Registration = z.infer<typeof registration>;
const REGISTRATION_DOMAIN = 'sigilrail-workload-registration-proof:v1';
const CHALLENGE_DOMAIN = 'sigilrail-workload-registration-challenge:v1';
const CHALLENGE_ROUTE = '/v2/workload-enrollment/challenge';
const CHALLENGE_TTL_MS = 45_000;
type EnrollmentChallenge = z.infer<typeof enrollmentChallenge>;
type EnrollmentChallengePayload = EnrollmentChallenge['payload'];

const enrollmentChallengeBytes = (payload: EnrollmentChallengePayload) => Buffer.from(CHALLENGE_DOMAIN + '\n' + canonical(payload));

/** Enrollment proof only: the signed command cannot authorize dispatch or confirm public trust. */
export function workloadRegistrationSigningBytes(authority: RegistrationAuthority, operatorId: string, command: unknown, challenge: unknown): Buffer {
  const request = registrationPayload(authority, operatorId, registration.parse(command));
  const packet = enrollmentChallenge.parse(challenge);
  if (packet.payload.commandDigest !== hash(request.canonical)) throw new Error('Challenge does not match the registration command');
  return registrationProofBytes(request.canonical, packet);
}

const registrationProofBytes = (command: ReturnType<typeof registrationPayload>['canonical'], challenge: EnrollmentChallenge) =>
  Buffer.from(REGISTRATION_DOMAIN + '\n' + canonical({ command, challenge }));

function registrationPayload(authority: RegistrationAuthority, operatorId: string, command: Registration) {
  if (command.target.purpose !== 'workload-identity' || command.publicKey.mldsa.alg !== 'ml-dsa-65') {
    throw new Error('Unsupported workload registration purpose or suite');
  }
  const publicKey = {
    ed25519: ed25519PublicKey(command.publicKey.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
    mldsa: parseMlDsaKey(command.publicKey.mldsa, false),
  };
  return {
    publicKey, canonical: {
      format: 1, method: 'POST', route: '/v1/transition', authority: registrationAuthority.parse(authority),
      owner: trustId.parse(operatorId), ...command, publicKey,
    },
  };
}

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


function setup(path: string) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') throw new Error('Authority requires a supported POSIX deployment');
  const cfg = config.parse(JSON.parse(protectedText(path, 32768, true)));
  if (new Set(cfg.operators.map(o => o.id)).size !== cfg.operators.length ||
      new Set(cfg.operators.map(o => o.tokenSha256)).size !== cfg.operators.length ||
      cfg.operators.some(o => (o.role === 'read' || o.role === 'anchor') === !!o.scope)) {
    throw new Error('Invalid authority role assignment');
  }
  const key = createPrivateKey(protectedText(cfg.signingKeyFile, 4096, true));
  const pinned = ed25519PublicKey(cfg.witnessPublicKey);
  if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(pinned)) throw new Error('Authority key does not match configured root');
  const witness = { domain: cfg.domain, storeId: cfg.storeId, witnessId: cfg.witnessId, publicKey: cfg.witnessPublicKey };
  const r = cfg.independentWitness?.roots;
  if (r && (!cfg.tls || r.domain !== cfg.domain || r.storeId !== cfg.storeId || r.authorityId !== cfg.witnessId ||
      r.authorityPublicKey !== cfg.witnessPublicKey || cfg.port === cfg.independentWitness!.endpoint.port)) {
    throw new Error('Invalid independent witness binding');
  }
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
  if (s.cfg.requireWorkloadRegistrationProof) throw new Error('Workload enrollment policy requires a migrated independent witness');
  if (s.cfg.independentWitness) throw new Error('Bootstrap the V1 terminal before explicit V2 migration');
  const genesis: TrustSnapshot = { format: 1, revision: 1, keys: [] };
  const receipt = issue(genesis, null, Date.now(), s);
  applyDurableTrust(s.cfg.db, s.witness, genesis, receipt, true);
  return receiptPin(receipt);
}

export function migrateLocalAuthority(path: string, commit: boolean) {
  const { cfg, witness } = setup(path);
  const roots = cfg.independentWitness?.roots;
  if (!roots) throw new Error('Independent witness roots required');
  const pin = pinSchema.parse(JSON.parse(protectedText(cfg.pinFile, 256, false)));
  const head = readDurableTrustHead(cfg.db, witness);
  if (!matches(pin, roots.terminal) || !matches(receiptPin(head.receipt), pin)) throw new Error('Wrong V1 terminal');
  if (commit) enableIndependentWitness(cfg.db, witness, hash(roots), roots.terminal);
  return { ok: true, committed: commit, terminalRevision: pin.revision, rootDigest: hash(roots) };
}

async function input(req: IncomingMessage): Promise<Mutation> {
  const body = await boundedBody(req, 16384);
  const result = mutation.safeParse(body);
  if (!result.success) throw new Refusal(400, 'InvalidInput');
  return result.data;
}

const transition = { activate: 'active', revoke: 'revoked', compromise: 'compromised' } as const;

export async function startLocalAuthority(path: string) {
  const s = setup(path);
  const independent = s.cfg.independentWitness;
  const rootHash = independent && hash(independent.roots);
  if (s.cfg.requireWorkloadRegistrationProof && !rootHash) throw new Error('Workload enrollment policy requires a migrated independent witness');
  const publish = independent && authorityPublisher(s.cfg.db, s.witness, s.key, independent);
  const registrationAuthorityOf = (rootDigest: string): RegistrationAuthority => ({
    domain: s.cfg.domain, storeId: s.cfg.storeId, authorityId: s.cfg.witnessId, rootDigest,
  });
  const challengeKey = createPublicKey(s.key);
  let lastPin: Pin | undefined;

  function state() {
    try {
      const pin = pinSchema.parse(JSON.parse(protectedText(s.cfg.pinFile, 256, false)));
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

  async function issueEnrollmentChallenge(command: Registration, operator: Operator) {
    if (operator.role !== 'register' || !operator.scope || !sameScope(operator.scope, command.target)) {
      throw new Refusal(403, 'Forbidden');
    }
    if (!publish || !rootHash) throw new Refusal(409, 'WitnessV2Required');
    let commandDigest: string;
    try { commandDigest = hash(registrationPayload(registrationAuthorityOf(rootHash), operator.id, command).canonical); }
    catch { throw new Refusal(422, 'InvalidTransition'); }
    const observed = await publish();
    const current = readDurableTrustHead(s.cfg.db, s.witness, rootHash);
    const previous = current.receipt.payload;
    if (hash(current.receipt) !== observed.receipt.payload.authorityReceiptDigest) throw new Refusal(409, 'ApprovalPending');
    if (previous.revision !== command.expectedRevision || previous.snapshotDigest !== command.expectedSnapshotDigest) {
      throw new Refusal(409, 'RevisionConflict');
    }
    const now = Date.now();
    if (now < Date.parse(previous.observedAt)) throw new Refusal(503, 'ClockUnavailable');
    if (command.validUntil <= now || command.validFrom >= command.validUntil) throw new Refusal(422, 'InvalidTransition');
    const payload: EnrollmentChallengePayload = {
      format: 1, commandDigest, nonce: randomBytes(32).toString('base64url'), issuedAt: now, expiresAt: now + CHALLENGE_TTL_MS,
    };
    return { payload, signature: sign(null, enrollmentChallengeBytes(payload), s.key).toString('base64') };
  }

  async function stage(op: Mutation, operator: Operator) {
    const expectedRole = op.action === 'register' ? 'register' :
      op.action === 'revoke' || op.action === 'compromise' ? 'revoke' : 'lifecycle';
    if (operator.role !== expectedRole || !operator.scope || !sameScope(operator.scope, op.target)) {
      throw new Refusal(403, 'Forbidden');
    }
    if (op.action === 'register') {
      if ((op.proof || op.challenge) && (!op.proof || !op.challenge || op.target.purpose !== 'workload-identity' || !rootHash)) {
        throw new Refusal(422, 'InvalidRegistrationProof');
      }
      if (s.cfg.requireWorkloadRegistrationProof && op.target.purpose === 'workload-identity' && !op.proof) {
        throw new Refusal(422, 'RegistrationProofRequired');
      }
    }
    const id = hash([operator.id, operator.scope, op.operationId]);
    const request = hash(op);
    const lookup = () => {
      if (!rootHash) return undefined;
      const prior = recordedOperation(s.cfg.db, rootHash, id, s.cfg.witnessPublicKey);
      if (!prior) return undefined;
      if (prior.request !== request) throw new Refusal(409, 'OperationConflict');
      const proof = prior.evidence && independent ? verifyPublication(prior.evidence, independent.roots) : undefined;
      if (proof && (proof.receipt.payload.authorityReceiptDigest !== prior.receiptDigest || proof.receipt.payload.revision !== prior.revision)) {
        throw new Refusal(503, 'InvalidOperationEvidence');
      }
      return { operationId: op.operationId, revision: prior.revision, receiptDigest: prior.receiptDigest,
        witnessReceiptDigest: proof ? hash(proof.receipt) : undefined, state: proof ? 'Published' : 'AwaitingWitness' };
    };
    const prior = lookup();
    if (prior?.state === 'Published') return prior;
    const observed = publish ? await publish() : undefined;
    // Another request may have committed while witness I/O was pending.
    const committed = publish && lookup();
    if (committed) return committed;
    const { current, released } = rootHash
      ? { current: readDurableTrustHead(s.cfg.db, s.witness, rootHash), released: true } : state();
    const previous = current.receipt.payload;
    if (!released || (observed && hash(current.receipt) !== observed.receipt.payload.authorityReceiptDigest)) {
      throw new Refusal(409, 'ApprovalPending');
    }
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
      const { proof, challenge, ...command } = op;
      let publicKey = op.publicKey;
      if (proof && challenge && rootHash) {
        try {
          const material = registrationPayload(registrationAuthorityOf(rootHash), operator.id, command);
          const claim = challenge.payload;
          if (claim.issuedAt > now || now >= claim.expiresAt || claim.expiresAt - claim.issuedAt !== CHALLENGE_TTL_MS ||
              claim.commandDigest !== hash(material.canonical) ||
              !ed25519Verify(challengeKey, enrollmentChallengeBytes(claim), challenge.signature) ||
              !hybridVerify(material.publicKey, registrationProofBytes(material.canonical, challenge), proof, 'native').ok) {
            throw new Error('Registration proof verification failed');
          }
          publicKey = material.publicKey;
        } catch { throw new Refusal(422, 'InvalidRegistrationProof'); }
      }
      keys.push({ ...op.target, domain: s.cfg.domain, status: 'pending', statusChangedAt: now,
        publicKey, validFrom: op.validFrom, validUntil: op.validUntil,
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
      try { applyDurableTrust(s.cfg.db, s.witness, next, receipt, false,
        rootHash ? { roots: rootHash, id, request, signer: s.key } : undefined); }
      catch { throw new Refusal(503, 'CommitUnavailable'); }
      let state = 'AwaitingIndependentPin';
      if (publish) {
        state = 'AwaitingWitness';
        try { await publish(); state = 'Published'; } catch { /* The original committed operation remains retryable. */ }
      }
      return { state, ...receiptPin(receipt), snapshotDigest: receipt.payload.snapshotDigest, operationId: op.operationId };
    } catch (e) {
      if (e instanceof Refusal || e instanceof TrustHttpError) throw e;
      throw new Refusal(422, 'InvalidTransition');
    }
  }

  if (rootHash) readDurableTrustHead(s.cfg.db, s.witness, rootHash);
  else state();
  let window = performance.now();
  const calls = new Map<string, number>();
  const handler: RequestListener = async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') return trustResponse(res, 200, { ok: true });
      const operator = authorize(req);
      const now = performance.now();
      if (now - window >= 1000) { window = now; calls.clear(); }
      // Authenticate before spending a work slot. Keep reads, administrative changes and publication independent.
      const bucket = operator.role;
      const n = (calls.get(bucket) ?? 0) + 1;
      calls.set(bucket, n);
      if (n > (bucket === 'read' ? 8 : 4)) throw new Refusal(429, 'Busy');
      // Replica reads cannot advance publication or authorize a locally staged successor.
      if (rootHash && req.method === 'GET' && req.url === '/v2/published' && operator.role === 'read') {
        const current = readDurableTrustHead(s.cfg.db, s.witness, rootHash);
        const evidence = localPublication(s.cfg.db, rootHash, current.snapshot.revision);
        if (!evidence || typeof evidence !== 'object' || !('proof' in evidence) || !('receipt' in evidence)) {
          throw new Refusal(503, 'ApprovalPending');
        }
        const published = verifyPublication({ candidate: { snapshot: current.snapshot, authorityReceipt: current.receipt, proof: evidence.proof },
          receipt: evidence.receipt }, s.cfg.independentWitness!.roots);
        return trustResponse(res, 200, { revision: published.candidate.snapshot.revision, receiptDigest: hash(published.receipt) });
      }
      if (publish && (req.url === '/v2/current' || req.url === '/readyz') && req.method === 'GET' && operator.role === 'read') {
        const publication = await publish();
        return trustResponse(res, 200, req.url === '/readyz' ? { ok: true, revision: publication.receipt.payload.revision } : { publication });
      }
      if (publish && req.url === '/v2/publish' && req.method === 'POST' && operator.role === 'anchor') {
        const publication = await publish();
        return trustResponse(res, 200, { state: 'Published', revision: publication.receipt.payload.revision, receiptDigest: hash(publication.receipt) });
      }
      if (publish && (req.url === '/v1/current' || req.url === '/v1/status' || req.url === '/v1/candidate')) {
        throw new Refusal(409, 'WitnessV2Required');
      }
      if (req.method === 'GET' && (req.url === '/v1/current' || req.url === '/readyz') && operator.role === 'read') {
        const { current, released } = state();
        if (!released) throw new Refusal(503, 'ApprovalPending');
        if (req.url === '/readyz') return trustResponse(res, 200, { ok: true, revision: current.snapshot.revision });
        return trustResponse(res, 200, { snapshot: current.snapshot, receipt: current.receipt });
      }
      if (req.method === 'GET' && (req.url === '/v1/status' || req.url === '/v1/candidate') && operator.role === 'anchor') {
        const { current, currentPin, released } = state();
        return trustResponse(res, 200, { ...currentPin, snapshotDigest: current.receipt.payload.snapshotDigest, released,
          ...(req.url === '/v1/candidate' ? { snapshot: current.snapshot } : {}) });
      }
      if (req.method === 'POST' && req.url === CHALLENGE_ROUTE) {
        if (operator.role !== 'register') throw new Refusal(403, 'Forbidden');
        const result = registration.safeParse(await boundedBody(req, 16384));
        if (!result.success) throw new Refusal(400, 'InvalidInput');
        return trustResponse(res, 200, { challenge: await issueEnrollmentChallenge(result.data, operator) });
      }
      if (req.method === 'POST' && req.url === '/v1/transition') {
        if (operator.role === 'read' || operator.role === 'anchor') throw new Refusal(403, 'Forbidden');
        return trustResponse(res, 202, await stage(await input(req), operator));
      }
      return trustResponse(res, 404, { problem: 'NotFound' });
    } catch (e) {
      if (!res.headersSent && !res.destroyed) trustResponse(res, e instanceof Refusal || e instanceof TrustHttpError ? e.status : 503,
        { problem: e instanceof Refusal || e instanceof TrustHttpError ? e.code : 'TrustUnavailable' });
    }
  };
  const server = s.cfg.tls ? createHttpsServer({ ...serverLimits, ...tlsOptions(s.cfg.tls) }, handler) : createServer(serverLimits, handler);
  return listenLocal(server, s.cfg.port);
}
