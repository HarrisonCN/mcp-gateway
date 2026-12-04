/** Local component baseline: real SQLite, fsync and native hybrid admission, no HTTP mocks. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executionAdmissionTransaction, initializeExecutionAdmission, inspectExecutionAdmission } from '../dist/security/execution-admission.js';
import { hybridKeygen, hybridSign, hybridVerify } from '../dist/security/pq.js';
import { hash } from '../dist/security/witness-v2.js';

const count = Number(process.argv[2] ?? 320);
if (!Number.isSafeInteger(count) || count < 10 || count > 512 || process.platform === 'win32') {
  throw new Error('Specify 10–512 real claims; protected POSIX SQLite required');
}
const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sigilrail-h1-admission-'));
const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
const scope = { stream, tenant: 'bench', domain: 'workload', subject: 'caller', workload: 'operation',
  operation: 'inventory.lookup', protocol: 'connect' };
const cfg = { db: join(dir, 'admission.sqlite'), roots: { stream, publicKey: key.publicKey, witnessId: 'benchmark' }, scopes: [scope] };
const claims = Array.from({ length: count }, (_, i) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ operation: i }), executionId: randomUUID() }));
const data = claims.map(claim => Buffer.from(claim.requestDigest, 'hex'));
const samples = { claimMs: [], lookupMs: [], signMs: [], verifyMs: [] };
const measure = (bucket, f) => {
  const start = performance.now(), result = f();
  bucket.push(performance.now() - start);
  return result;
};
const summary = Object.fromEntries(Object.keys(samples).map(key => [key, {}]));
try {
  initializeExecutionAdmission(cfg);
  for (const claim of claims) {
    if (measure(samples.claimMs, () => executionAdmissionTransaction(cfg, claim, undefined, key.privateKey)).disposition !== 'new') throw new Error('Claim not committed');
  }
  for (const claim of claims) {
    const { protocol: _protocol, executionId: _id, requestDigest: _request, ...query } = claim;
    if (measure(samples.lookupMs, () => executionAdmissionTransaction(cfg, query)).receipt?.payload.executionId !== claim.executionId) throw new Error('Historic operation not recovered');
  }
  for (const msg of data) {
    const sig = measure(samples.signMs, () => hybridSign(key.privateKey, msg, 'native'));
    if (!measure(samples.verifyMs, () => hybridVerify(key.publicKey, msg, sig, 'native')).ok) throw new Error('Hybrid verification failed');
  }
  const start = performance.now(), head = inspectExecutionAdmission(cfg), replayMs = performance.now() - start;
  if (head.sequence !== count) throw new Error('History not fully replayed');
  for (const [label, raw] of Object.entries(samples)) {
    const sorted = raw.slice().sort((a,b) => a-b);
    for (const p of [50, 90, 95, 99, 99.9, 100]) summary[label][p] = sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)];
  }
  console.log(JSON.stringify({ node: process.version, count, backend: 'native', suite: 'isolated Admission V1 component (not TLS Gateway)',
    summary, samples, replayMs, dbBytes: statSync(cfg.db).size, maxRssKiB: process.resourceUsage().maxRSS }));
} finally { rmSync(dir, { recursive: true, force: true }); }
