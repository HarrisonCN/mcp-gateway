import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { loadSqlite } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { signCheckpointV2 } from './audit-checkpoints.js';
import { parseHybridPrivateKey } from './pq-documents.js';
import { ed25519PublicKey, type HybridPublicKey } from './pq.js';
import { freshnessLifetimeMs, verifyFreshness } from './trust-freshness.js';
import { localEndpoint, protectedText, trustPath, trustRequest } from './trust-service-io.js';
import { trustId, trustTime, trustVersion, type TrustSnapshot } from './trust-store.js';
import { executionUuid } from './workload-execution-ledger.js';
import { MAX_PUBLICATION } from './witness-log.js';
import { checkWitnessTransition, digestHex, hash, terminalPin, verifyPublication, witnessRoots, type Publication } from './witness-v2.js';

type Reference = TrustSnapshot['keys'][number];
type SignerSelector = { domain: string; tenant: string | null; subject: string; keyId: string; keyVersion: number };
const binding = z.object({ client: trustId.refine(x => x.startsWith('key:')), tenant: trustId.nullable(),
  subject: trustId, keyId: trustId, keyVersion: trustVersion }).strict();
const operationPart = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const workloadFields = {
  id: trustId, tenant: trustId, subject: trustId, keyId: trustId, keyVersion: trustVersion,
  upstream: operationPart, operation: operationPart, target: z.url().max(512),
};
const connectFields = {
  service: z.string().regex(/^[A-Za-z_][\w.]{0,127}$/), method: z.string().regex(/^[A-Za-z_]\w{0,63}$/),
};
const capabilityFields = {
  ...workloadFields, format: z.literal(2), capabilityVersion: trustVersion,
  // Exact canonical object scope; every value, type, and field is inside the authorization boundary.
  resource: z.object({ exactArgumentsDigest: digestHex }).strict(),
};
const workload = z.union([
  z.object({ ...workloadFields, ...connectFields, format: z.undefined().optional(),
    resource: z.object({ argument: operationPart, value: z.string().min(1).max(128) }).strict() }).strict(),
  z.object({ ...capabilityFields, ...connectFields, protocol: z.literal('connect') }).strict(),
  z.object({ ...capabilityFields, protocol: z.literal('graphql'), documentDigest: digestHex }).strict(),
]);
export type WorkloadBinding = Readonly<z.infer<typeof workload>>;
const auditSigner = z.object({ subject: trustId, keyId: trustId, keyVersion: trustVersion, keyFile: trustPath }).strict();
const continuousAudit = z.object({
  writerFile: trustPath, refreshMs: z.number().int().min(500).max(4000), leaseMs: z.number().int().min(2000).max(5000),
  maxUnanchoredEvents: z.number().int().min(3).max(512), maxUnsignedEvents: z.number().int().min(3).max(256),
  maxUnanchoredAgeMs: z.number().int().min(3000).max(120_000),
  maxUnsignedAgeMs: z.number().int().min(2000).max(90_000),
  signAfterMs: z.number().int().min(500).max(60_000),
}).strict().refine(c => c.leaseMs > c.refreshMs && c.maxUnsignedEvents <= c.maxUnanchoredEvents &&
  c.signAfterMs < c.maxUnsignedAgeMs && c.maxUnsignedAgeMs < c.maxUnanchoredAgeMs);
const independentAdmission = z.object({ writerFile: trustPath, readerFile: trustPath }).strict()
  .refine(c => c.writerFile !== c.readerFile);
const auditContinuity = z.object({ readerFile: trustPath, retainedReceiptFile: trustPath.optional(),
  continuous: continuousAudit.optional() }).strict();
const settings = z.object({ roots: witnessRoots, authority: localEndpoint, witness: localEndpoint,
  floorDb: trustPath, initialPin: terminalPin, maxAgeMs: z.number().int().min(3000).max(freshnessLifetimeMs),
  auditWitnessOnly: z.literal(true).optional(), auditSigner: auditSigner.optional(), workloadEvidenceStream: executionUuid.optional(),
  workloadAuditContinuity: auditContinuity.optional(), workloadIndependentAdmission: independentAdmission.optional(), bindings: z.array(binding).max(256).default([]), workloadIdentity: z.object({ audience: trustId, bindings: z.array(workload).min(1).max(32) }).strict().optional() }).strict().superRefine((s, ctx) => {
  const workloads = s.workloadIdentity?.bindings ?? [];
  const tenantByTarget = new Map<string, string>();
  let conflictingTarget = false;
  for (const w of workloads) {
    const tenant = tenantByTarget.get(w.target);
    if (tenant !== undefined && tenant !== w.tenant) conflictingTarget = true;
    tenantByTarget.set(w.target, w.tenant);
  }
  const invalidRole = s.auditWitnessOnly
    ? Boolean(s.bindings.length || workloads.length || s.auditSigner || s.workloadEvidenceStream || s.workloadIdentity || s.workloadAuditContinuity || s.workloadIndependentAdmission)
    : Boolean(!s.bindings.length && !workloads.length);
  if (invalidRole || (s.workloadIndependentAdmission && !s.workloadAuditContinuity?.continuous) || (s.workloadAuditContinuity?.continuous && (!s.auditSigner ||
    s.workloadAuditContinuity.continuous.writerFile === s.workloadAuditContinuity.readerFile)) ||
    (s.workloadAuditContinuity && !s.workloadEvidenceStream) ||
    ((s.auditSigner || s.workloadEvidenceStream) && !s.workloadIdentity) ||
    conflictingTarget || new Set(workloads.map(w => w.id)).size !== workloads.length ||
      s.initialPin.revision < s.roots.terminal.revision || s.authority.port === s.witness.port ||
      new Set(s.bindings.map(b => JSON.stringify([b.client, b.tenant]))).size !== s.bindings.length) {
    ctx.addIssue({ code: 'custom', message: 'Invalid replica endpoints, bootstrap revision, or duplicate bindings' });
  }
});
type Settings = z.infer<typeof settings>;
const checkpoint = terminalPin.extend({ observed: trustTime });
const ddl = 'CREATE TABLE trust_floor (id INTEGER PRIMARY KEY CHECK(id=1), roots TEXT NOT NULL, revision INTEGER NOT NULL, receiptDigest TEXT NOT NULL, observed INTEGER NOT NULL) STRICT';
const skewMs = 1000;
const maxHistoryTransitions = 4;
const readSettings = (file: string): Settings => settings.parse(JSON.parse(protectedText(file, 65536, true)));
const runtimeRootPin = (cfg: Settings) => hash({ roots: cfg.roots, initial: cfg.initialPin,
  ...(cfg.auditWitnessOnly ? { role: 'audit-witness' } : {}),
});

function withFloor<T>(cfg: Settings, create: boolean, op: (row: z.infer<typeof checkpoint>, save: (pin: z.infer<typeof checkpoint>) => void) => T): T {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('Runtime trust requires SQLite');
  const path = databasePath(cfg.floorDb, create);
  if (lstatSync(path).size > 1024 * 1024) throw new Error('Replica floor database out of bounds');
  const db = new sqlite.DatabaseSync(path);
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA max_page_count = 256; PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; BEGIN IMMEDIATE');
    const rootPin = runtimeRootPin(cfg);
    if (create) {
      db.exec(ddl);
      db.prepare('INSERT INTO trust_floor VALUES (1, ?, ?, ?, 0)').run(rootPin, cfg.initialPin.revision, cfg.initialPin.receiptDigest);
    }
    const schema = db.prepare('SELECT type, CASE WHEN length(sql) <= 512 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if (schema.length !== 1 || schema[0]?.type !== 'table' || schema[0]?.sql !== ddl) throw new Error('Unexpected replica schema');
    const [raw] = db.prepare('SELECT CASE WHEN length(roots)=64 THEN roots END AS roots, revision, CASE WHEN length(receiptDigest)=64 THEN receiptDigest END AS receiptDigest, observed FROM trust_floor WHERE id=1').all();
    if (raw?.roots !== rootPin) throw new Error('Replica trust roots or bootstrap pin changed');
    const row = checkpoint.parse({ revision: raw.revision, receiptDigest: raw.receiptDigest, observed: raw.observed });
    if (row.revision < cfg.initialPin.revision || (row.revision === cfg.initialPin.revision && row.receiptDigest !== cfg.initialPin.receiptDigest)) {
      throw new Error('Replica store below independent pin');
    }
    const result = op(row, pin => {
      db.prepare('UPDATE trust_floor SET revision=?, receiptDigest=?, observed=? WHERE id=1').run(pin.revision, pin.receiptDigest, pin.observed);
    });
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function initializeRuntimeTrust(file: string) {
  const cfg = readSettings(file);
  return withFloor(cfg, true, row => ({ ok: true, revision: row.revision }));
}

type Refusal = 'runtime-trust-unavailable' | 'runtime-trust-binding-required' | 'runtime-trust-key-ineligible' | 'runtime-trust-expired';
const reply = z.object({ publication: z.unknown(), freshness: z.unknown() }).strict();
const historyReply = z.object({ publication: z.unknown() }).strict();

export class RuntimeTrust {
  readonly #cfg: Settings;
  readonly #bindings = new Map<string, z.infer<typeof binding>>();
  readonly #clockWall = Date.now();
  readonly #clockMono = performance.now();
  readonly #auditKey?: ReturnType<typeof parseHybridPrivateKey>;
  readonly #workloads = new Map<string, WorkloadBinding>();
  #lease?: { revision: number; receiptDigest: string; end: number; keys: Map<string, Reference> };
  #loop?: NodeJS.Timeout;
  #stopped = true;
  #running?: Promise<void>;
  #delay = 1000;
  #lastRefreshFailed = false;
  constructor(file: string, options: { auditWitnessOnly?: true } = {}) {
    this.#cfg = readSettings(file);
    if (this.#cfg.auditWitnessOnly !== options.auditWitnessOnly) throw new Error('Runtime trust role mismatch');
    if (this.#cfg.auditSigner) {
      try {
        this.#auditKey = parseHybridPrivateKey(JSON.parse(protectedText(this.#cfg.auditSigner.keyFile, 16_384, true)), 'native');
        if (this.#auditKey.publicKey.mldsa.alg !== 'ml-dsa-65') throw new Error('Unexpected ML-DSA level');
      } catch {
        throw new Error('Invalid protected workload audit signing key');
      }
    }
    withFloor(this.#cfg, false, () => undefined);
    for (const w of this.#cfg.workloadIdentity?.bindings ?? []) this.#workloads.set(w.id, Object.freeze({ ...w, resource: Object.freeze(w.resource) } as WorkloadBinding));
    for (const b of this.#cfg.bindings) this.#bindings.set(JSON.stringify([b.client, b.tenant]), b);
  }

  start() {
    this.#stopped = false;
    this.#schedule(0);
  }
  stop() {
    this.#stopped = true;
    clearTimeout(this.#loop);
    this.#lease = undefined;
  }
  #schedule(ms: number) {
    if (this.#stopped) return;
    this.#loop = setTimeout(() => {
      // Only the background loop may spend resources on validation. Requests never queue broker reads.
      if (this.#running) return;
      this.#running = this.#refresh().then(() => { this.#delay = 1000; this.#lastRefreshFailed = false; }, () => {
        this.#lease = undefined; this.#lastRefreshFailed = true; this.#delay = Math.min(8000, this.#delay * 2);
      }).finally(() => { this.#running = undefined; this.#schedule(this.#delay); });
    }, ms);
    this.#loop.unref();
  }

  #clockOk(now: number, mono: number) {
    return Math.abs(now - this.#clockWall - (mono - this.#clockMono)) <= skewMs;
  }
  #fresh(now: number, mono: number) {
    const l = this.#lease;
    return l && mono < l.end && this.#clockOk(now, mono) ? l : undefined;
  }
  status() {
    const lease = this.#fresh(Date.now(), performance.now());
    return { fresh: Boolean(lease), revision: lease?.revision ?? 0, refreshFailed: this.#lastRefreshFailed };
  }
  get workloadAudience() { return this.#cfg.workloadIdentity?.audience; }
  get workloadDomain() { return this.#cfg.roots.domain; }
  workload(id: string) { return this.#workloads.get(id); }
  workloadKey(binding: WorkloadBinding) {
    if (this.#workloads.get(binding.id) !== binding) return undefined;
    const k = this.#eligible('workload-identity', binding);
    return k?.publicKey.mldsa.alg === 'ml-dsa-65' ? structuredClone(k.publicKey) : undefined;
  }
  /** Independently provisioned audit-witness read-only trust roots; never exposes a private key. */
  auditWitnessTrustRoot(domain: string, independentWitness: HybridPublicKey): string {
    if (!this.#cfg.auditWitnessOnly || domain !== this.#cfg.roots.domain || independentWitness.mldsa.alg !== 'ml-dsa-65') {
      throw new Error('Invalid audit witness trust binding');
    }
    const witness = ed25519PublicKey(independentWitness.ed25519);
    const roots = this.#cfg.roots;
    if (witness.equals(ed25519PublicKey(roots.publicKey.ed25519)) ||
        witness.equals(ed25519PublicKey(roots.authorityPublicKey)) || independentWitness.mldsa.pub === roots.publicKey.mldsa.pub) {
      throw new Error('Audit witness key must be independent of runtime trust custodians');
    }
    return runtimeRootPin(this.#cfg);
  }

  /** Lookup a scoped, active audit signer only from a freshly witnessed head, not a continuity cursor. */
  auditWitnessCurrentSigner(binding: SignerSelector) {
    if (!this.#cfg.auditWitnessOnly || binding.domain !== this.#cfg.roots.domain) return undefined;
    const lease = this.#fresh(Date.now(), performance.now());
    const key = this.#eligible('audit-signer', binding);
    return lease && key?.publicKey.mldsa.alg === 'ml-dsa-65' ? {
      key: structuredClone(key), revision: lease.revision, receiptDigest: lease.receiptDigest,
    } : undefined;
  }

  signWorkloadCheckpoint(head: { stream: string; sequence: number; digest: string; previous: string | null }) {
    const signer = this.#cfg.auditSigner, keys = this.#auditKey;
    if (!signer || !keys) return undefined;
    const binding = { ...signer, tenant: null };
    const active = () => this.#eligible('audit-signer', binding);
    const trusted = active();
    if (!trusted || hash(trusted.publicKey) !== hash(keys.publicKey)) return undefined;
    const checkpoint = signCheckpointV2({ format: 2, stream: head.stream, instance: head.stream, tenant: null,
      domain: this.workloadDomain, subject: signer.subject, sequence: head.sequence, head: head.digest, previous: head.previous,
      keyId: signer.keyId, keyVersion: signer.keyVersion, algorithm: 'ml-dsa-65', issuedAt: Date.now() }, keys.privateKey, 'native');
    return active() === trusted ? checkpoint : undefined;
  }
  get workloadEvidenceStream() { return this.#cfg.workloadEvidenceStream; }
  workloadAuditContinuity() { return this.#cfg.workloadAuditContinuity ? { ...this.#cfg.workloadAuditContinuity } : undefined; }
  assertIndependentAdmissionKey(key: HybridPublicKey) {
    const roots = this.#cfg.roots, signer = this.#auditKey?.publicKey;
    const ed = ed25519PublicKey(key.ed25519);
    if (!this.#cfg.workloadIndependentAdmission || key.mldsa.alg !== 'ml-dsa-65' ||
        ed.equals(ed25519PublicKey(roots.publicKey.ed25519)) || ed.equals(ed25519PublicKey(roots.authorityPublicKey)) ||
        key.mldsa.pub === roots.publicKey.mldsa.pub ||
        (signer && (ed.equals(ed25519PublicKey(signer.ed25519)) || key.mldsa.pub === signer.mldsa.pub))) {
      throw new Error('Independent admission key cannot be shared with a trust or audit signer');
    }
  }

  workloadIndependentAdmission() { return this.#cfg.workloadIndependentAdmission ? { ...this.#cfg.workloadIndependentAdmission } : undefined; }
  get workloadAuditConfigured() { return this.#cfg.auditSigner !== undefined; }
  #eligible(purpose: 'agent-identity' | 'workload-identity' | 'audit-signer', binding: { tenant: string | null; subject: string; keyId: string; keyVersion: number }) {
    const now = Date.now();
    const l = this.#fresh(now, performance.now());
    const key = l?.keys.get(JSON.stringify([purpose, binding.tenant, binding.subject, binding.keyId, binding.keyVersion]));
    return key?.status === 'active' && now - skewMs >= Math.max(key.validFrom, key.statusChangedAt) && now + skewMs < key.validUntil
      ? key : undefined;
  }
  refuse(client: string | undefined, tenant: string | undefined, direct: boolean): Refusal | undefined {
    const b = direct && client ? this.#bindings.get(JSON.stringify([client, tenant ?? null])) : undefined;
    if (!b) return 'runtime-trust-binding-required';
    const now = Date.now();
    const l = this.#fresh(now, performance.now());
    if (!l) return this.#lease ? 'runtime-trust-expired' : 'runtime-trust-unavailable';
    if (!this.#eligible('agent-identity', b)) return 'runtime-trust-key-ineligible';
    return undefined;
  }

  async #refresh() {
    const cfg = this.#cfg;
    const began = performance.now();
    if (!this.#clockOk(Date.now(), began)) throw new Error('Replica clock diverged');
    const floor = withFloor(cfg, false, row => row);
    const nonce = randomBytes(32).toString('base64url');
    const raw = reply.parse(await trustRequest(cfg.witness, '/v2/freshness', MAX_PUBLICATION + 16384, { nonce }));
    const head = verifyPublication(raw.publication, cfg.roots);
    const publication = terminalPin.parse(await trustRequest(cfg.authority, '/v2/published', 512));
    const digest = hash(head.receipt);
    if (publication.revision !== head.candidate.snapshot.revision || publication.receiptDigest !== digest ||
        publication.revision < floor.revision) throw new Error('Unavailable or conflicting replica head');

    const now = Date.now(), mono = performance.now();
    const observed = verifyFreshness(raw.freshness, head, nonce, cfg.roots, now, skewMs);
    const end = Math.min(began + cfg.maxAgeMs, mono + observed.expires - now - skewMs);
    const currentObservation = () => {
      const wall = Date.now(), monotonic = performance.now();
      if (observed.observed < floor.observed || !this.#clockOk(wall, monotonic) ||
          observed.expires <= wall + skewMs || end <= monotonic || this.#stopped) {
        throw new Error('Stale or regressed trust observation');
      }
    };
    currentObservation();

    const persist = (pin: z.infer<typeof checkpoint>) => withFloor(cfg, false, (latest, save) => {
      if (hash(latest) !== hash(floor)) throw new Error('Concurrent replica floor update');
      save(pin);
    });

    if (publication.revision > floor.revision) {
      // A newer head is known. Nothing previously authorized stays authorized during catch-up.
      this.#lease = undefined;
      const historical = async (revision: number): Promise<Publication> => {
        const response = historyReply.parse(await trustRequest(cfg.witness, '/v2/history/' + revision, MAX_PUBLICATION + 512));
        const entry = verifyPublication(response.publication, cfg.roots);
        if (entry.candidate.snapshot.revision !== revision) throw new Error('Unexpected replica history revision');
        return entry;
      };
      let prior = await historical(floor.revision);
      if (hash(prior.receipt) !== floor.receiptDigest) throw new Error('Replica history does not match local floor');
      const limit = Math.min(floor.revision + maxHistoryTransitions, publication.revision);
      for (let revision = floor.revision + 1; revision <= limit; revision++) {
        const current = revision === publication.revision ? head : await historical(revision);
        checkWitnessTransition(prior, current.candidate, cfg.roots);
        prior = current;
      }
      currentObservation();
      // This is a continuity cursor, NOT an authorization lease or a newer freshness observation.
      // Even if it reached the head, authorize only in a later pass with a fresh nonce and current publication.
      persist({ revision: limit, receiptDigest: hash(prior.receipt), observed: floor.observed });
      return;
    }
    if (digest !== floor.receiptDigest) throw new Error('Replica head changed');
    const keys = new Map<string, Reference>();
    for (const k of head.candidate.snapshot.keys) {
      if (k.domain === cfg.roots.domain && (k.purpose === 'agent-identity' || k.purpose === 'workload-identity' || k.purpose === 'audit-signer')) {
        keys.set(JSON.stringify([k.purpose, k.tenant, k.subject, k.keyId, k.keyVersion]), k);
      }
    }
    persist({ ...publication, observed: observed.observed });
    this.#lease = { revision: publication.revision, receiptDigest: publication.receiptDigest, end, keys };
  }
}
