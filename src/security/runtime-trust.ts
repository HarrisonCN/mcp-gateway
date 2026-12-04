import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { loadSqlite } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { freshnessLifetimeMs, verifyFreshness } from './trust-freshness.js';
import { localEndpoint, protectedText, trustPath, trustRequest } from './trust-service-io.js';
import { trustId, trustTime, trustVersion, type TrustSnapshot } from './trust-store.js';
import { MAX_PUBLICATION } from './witness-log.js';
import { checkWitnessTransition, digestHex, hash, terminalPin, verifyPublication, witnessRoots, type Publication } from './witness-v2.js';

type Reference = TrustSnapshot['keys'][number];
const binding = z.object({ client: trustId.refine(x => x.startsWith('key:')), tenant: trustId.nullable(),
  subject: trustId, keyId: trustId, keyVersion: trustVersion }).strict();
const settings = z.object({ roots: witnessRoots, authority: localEndpoint, witness: localEndpoint,
  floorDb: trustPath, initialPin: terminalPin, maxAgeMs: z.number().int().min(3000).max(freshnessLifetimeMs),
  bindings: z.array(binding).min(1).max(256) }).strict().superRefine((s, ctx) => {
  if (s.initialPin.revision < s.roots.terminal.revision || s.authority.port === s.witness.port ||
      new Set(s.bindings.map(b => JSON.stringify([b.client, b.tenant]))).size !== s.bindings.length) {
    ctx.addIssue({ code: 'custom', message: 'Invalid replica endpoints, bootstrap revision, or duplicate bindings' });
  }
});
type Settings = z.infer<typeof settings>;
const checkpoint = terminalPin.extend({ observed: trustTime });
const ddl = 'CREATE TABLE trust_floor (id INTEGER PRIMARY KEY CHECK(id=1), roots TEXT NOT NULL, revision INTEGER NOT NULL, receiptDigest TEXT NOT NULL, observed INTEGER NOT NULL) STRICT';
const skewMs = 1000;
const readSettings = (file: string): Settings => settings.parse(JSON.parse(protectedText(file, 65536, true)));

function withFloor<T>(cfg: Settings, create: boolean, op: (row: z.infer<typeof checkpoint>, save: (pin: z.infer<typeof checkpoint>) => void) => T): T {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('Runtime trust requires SQLite');
  const path = databasePath(cfg.floorDb, create);
  if (lstatSync(path).size > 1024 * 1024) throw new Error('Replica floor database out of bounds');
  const db = new sqlite.DatabaseSync(path);
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA max_page_count = 256; PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; BEGIN IMMEDIATE');
    const rootPin = hash({ roots: cfg.roots, initial: cfg.initialPin });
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
  #lease?: { revision: number; end: number; keys: Map<string, Reference> };
  #loop?: NodeJS.Timeout;
  #stopped = true;
  #running?: Promise<void>;
  #delay = 1000;
  #lastRefreshFailed = false;
  constructor(file: string) {
    this.#cfg = readSettings(file);
    withFloor(this.#cfg, false, () => undefined);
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
  refuse(client: string | undefined, tenant: string | undefined, direct: boolean): Refusal | undefined {
    const b = direct && client ? this.#bindings.get(JSON.stringify([client, tenant ?? null])) : undefined;
    if (!b) return 'runtime-trust-binding-required';
    const now = Date.now();
    const l = this.#fresh(now, performance.now());
    if (!l) return this.#lease ? 'runtime-trust-expired' : 'runtime-trust-unavailable';
    const key = l.keys.get(JSON.stringify([b.tenant, b.subject, b.keyId, b.keyVersion]));
    if (!key || key.status !== 'active' || now - skewMs < Math.max(key.validFrom, key.statusChangedAt) || now + skewMs >= key.validUntil) {
      return 'runtime-trust-key-ineligible';
    }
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
        publication.revision < floor.revision || publication.revision - floor.revision > 4) throw new Error('Unavailable or conflicting replica head');
    if (publication.revision === floor.revision) {
      if (digest !== floor.receiptDigest) throw new Error('Replica head changed');
    } else {
      let prior: Publication | undefined;
      for (let revision = floor.revision; revision < publication.revision; revision++) {
        const historical = historyReply.parse(await trustRequest(cfg.witness, '/v2/history/' + revision, MAX_PUBLICATION + 512));
        const current = verifyPublication(historical.publication, cfg.roots);
        if (current.candidate.snapshot.revision !== revision || (!prior && hash(current.receipt) !== floor.receiptDigest)) {
          throw new Error('Replica history does not match local floor');
        }
        if (prior) checkWitnessTransition(prior, current.candidate, cfg.roots);
        prior = current;
      }
      checkWitnessTransition(prior, head.candidate, cfg.roots);
    }
    const now = Date.now(), mono = performance.now();
    const observed = verifyFreshness(raw.freshness, head, nonce, cfg.roots, now, skewMs);
    const end = Math.min(began + cfg.maxAgeMs, mono + observed.expires - now - skewMs);
    if (observed.observed < floor.observed || !this.#clockOk(now, mono) || end <= mono || this.#stopped) {
      throw new Error('Stale or regressed trust observation');
    }
    const keys = new Map<string, Reference>();
    for (const k of head.candidate.snapshot.keys) {
      if (k.domain === cfg.roots.domain && k.purpose === 'agent-identity') keys.set(JSON.stringify([k.tenant, k.subject, k.keyId, k.keyVersion]), k);
    }
    withFloor(cfg, false, (latest, save) => {
      if (hash(latest) !== hash(floor)) throw new Error('Concurrent replica floor update');
      save({ ...publication, observed: observed.observed });
    });
    this.#lease = { revision: publication.revision, end, keys };
  }
}
