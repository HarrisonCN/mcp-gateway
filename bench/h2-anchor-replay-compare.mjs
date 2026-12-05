/** Paired Recovery Anchor startup on one authenticated snapshot. Run with node --import tsx. */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const [baseline, candidate] = process.argv.slice(2);
if (!baseline || !candidate || process.platform === 'win32') {
  throw Error('Run: node --import tsx bench/h2-anchor-replay-compare.mjs BASE_CHECKOUT CANDIDATE_CHECKOUT');
}
const load = (repo, name) => import(pathToFileURL(resolve(repo, 'src/security', name + '.ts')));
const [base, hot, admission, v2, pq, w, docs] = await Promise.all([
  load(baseline, 'execution-admission-recovery-anchor'), load(candidate, 'execution-admission-recovery-anchor'),
  load(baseline, 'execution-admission'), load(baseline, 'execution-admission-v2'), load(baseline, 'pq'),
  load(baseline, 'witness-v2'), load(baseline, 'pq-documents'),
]);
const dir = mkdtempSync(join(realpathSync(tmpdir()), 'h2-anchor-replay-'));
const seal = (name, value) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return file;
};
const epoch = async () => {
  const net = createServer();
  return await new Promise((ok, no) => net.once('error', no).listen(0, '127.0.0.1', () => {
    const { port } = net.address();
    net.close(error => error ? no(error) : ok(port));
  }));
};
const stop = server => new Promise((ok, no) => server.close(error => error ? no(error) : ok()));
const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const size = 1024;
try {
  const fence = pq.hybridKeygen('ml-dsa-65', 'native'), anchor = pq.hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
  const admissionRoots = { stream, witnessId: 'private-admission', publicKey: fence.publicKey };
  const scope = { stream, domain: 'bench', tenant: 'bench', subject: 'caller', workload: 'holder', operation: 'inventory.lookup', protocol: 'connect' };
  const claim = i => ({ ...scope, operationKey: w.hash({ key: i }), requestDigest: w.hash({ i }), executionId: randomUUID() });
  const legacy = { db: join(dir, 'v1.db'), roots: admissionRoots, scopes: [scope] };
  admission.initializeExecutionAdmission(legacy);
  const old = admission.executionAdmissionTransaction(legacy, claim(0), undefined, fence.privateKey).receipt;
  const floorOf = receipt => ({ sequence: receipt.payload.sequence, digest: admission.executionAdmissionReceiptDigest(receipt) });
  const migrationFloor = floorOf(old), cfg = { ...legacy, db: join(dir, 'v2.db'), migrationFloor };
  const m = v2.migrateExecutionAdmissionV2(cfg, legacy.db, fence.privateKey);
  const writer = v2.openExecutionAdmissionV2({ ...cfg, expectedMigrationDigest: m.migrationDigest }, fence.privateKey);
  const receipts = [];
  try {
    for (let i = 1; i <= size; i++) receipts.push(writer.decide(claim(i), undefined, true).receipt);
  } finally { writer.close(); }
  const port = await epoch(), tls = { certFile: join(dir, 'server.crt'), keyFile: join(dir, 'server.key') };
  execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-noenc','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-addext','extendedKeyUsage=serverAuth',
    '-out',tls.certFile,'-keyout',tls.keyFile], { stdio: 'ignore' });
  const read = randomBytes(32).toString('base64url'), write = randomBytes(32).toString('base64url');
  const db = join(dir, 'anchor.db'), pin = { anchorId: 'independent-test', anchorPublicKey: anchor.publicKey,
    admission: admissionRoots, migrationFloor, genesis: floorOf(receipts[0]), migrationDigest: m.migrationDigest, scopes: [scope] };
  const { createHash } = await import('node:crypto'), sha = s => createHash('sha256').update(s).digest('hex');
  const file = seal('service.json', { db, tls, port, pin, signingKeyFile: seal('key.json', anchor.privateKey),
    genesisReceiptFile: seal('genesis.json', receipts[0]), readTokenSha256: sha(read), submitTokenSha256: sha(write) });
  const tokenFile = join(dir, 'reader-token');
  writeFileSync(tokenFile, read, { mode: 0o600 });
  const profile = seal('reader.json', { pin, endpoint: { port, caFile: tls.certFile, tokenFile } });
  base.initializeExecutionAdmissionRecoveryAnchor(file);
  // Fixture preload only: every receipt was produced by the real Admission writer;
  // the timed production restart still performs all of its own verification.
  const sql = new DatabaseSync(db);
  try {
    sql.exec('BEGIN EXCLUSIVE');
    const insert = sql.prepare('INSERT INTO admission_anchor_history VALUES (?, ?)');
    for (const receipt of receipts.slice(1)) insert.run(receipt.payload.sequence, docs.canonical(receipt));
    sql.exec('COMMIT');
  } finally { sql.close(); }
  const target = floorOf(receipts.at(-1)), modules = { base, hot }, samples = [];
  async function measure(name) {
    const u = process.cpuUsage(), t = performance.now();
    const server = await modules[name].startExecutionAdmissionRecoveryAnchor(file);
    const ms = performance.now() - t, c = process.cpuUsage(u), rss = process.memoryUsage().rss;
    try {
      const current = (await modules[name].fetchExecutionAdmissionRecoveryAnchor(profile)).payload.floor;
      if (current.sequence !== target.sequence || current.digest !== target.digest) throw Error('Unexpected recovered anchor floor');
    } finally { await stop(server); }
    return { ms, cpuMs: (c.user + c.system) / 1000, rss };
  }
  await measure('base'); await measure('hot');
  for (let i=0; i<9; i++) {
    const order = i % 2 ? ['hot','base'] : ['base','hot'], sample = { order };
    for (const n of order) sample[n] = await measure(n);
    samples.push(sample);
  }
  const metrics = Object.fromEntries(['ms','cpuMs','rss'].map(key => {
    const b = median(samples.map(x => x.base[key])), h = median(samples.map(x => x.hot[key]));
    return [key,{ base:b, hot:h, ratio:b/h, pairsFaster:samples.filter(x=>x.hot[key]<x.base[key]).length }];
  }));
  console.log(JSON.stringify({ cpu:cpus()[0]?.model, platform:process.platform, arch:process.arch,
    node:process.version, openssl:process.versions.openssl, decisions:size, bytes:statSync(db).size, samples, metrics },null,2));
} finally { rmSync(dir, { recursive:true, force:true }); }
