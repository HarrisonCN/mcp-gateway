/** Paired Admission V2 startup replay on a single authenticated snapshot. Build both checkouts first. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [basePath, hotPath] = process.argv.slice(2);
if (!basePath || !hotPath || process.platform === 'win32') {
  throw new Error('Usage: node bench/h1-admission-v2-replay-compare.mjs BASE_CHECKOUT CANDIDATE_CHECKOUT (POSIX)');
}
const load = (root, path) => import(pathToFileURL(resolve(root, 'dist/security', path + '.js')));
const [base, hot, v1, pq, w] = await Promise.all([load(basePath, 'execution-admission-v2'),load(hotPath,'execution-admission-v2'),
  load(basePath, 'execution-admission'),load(basePath,'pq'),load(basePath,'witness-v2')]);
const fixture = mkdtempSync(join(tmpdir(), 'xviii-paired-'));
const ready = { base, hot }, samples = [];
const median = xs => xs.slice().sort((a,b)=>a-b)[Math.floor(xs.length/2)];
try {
  const keys = pq.hybridKeygen('ml-dsa-65', 'native'), stream=randomUUID();
  const scope={stream,domain:'benchmark',tenant:'dedicated',subject:'worker',workload:'probe',operation:'inventory.test',protocol:'connect'};
  const roots={stream,witnessId:'private-reference',publicKey:keys.publicKey}, scopes=[scope];
  const claim=i=>({...scope,operationKey:w.hash({i}),requestDigest:w.hash({args:i}),executionId:randomUUID()});
  const old={db:join(fixture,'v1.sqlite'),roots,scopes};
  v1.initializeExecutionAdmission(old);
  const legacy=v1.executionAdmissionTransaction(old,claim(0),undefined,keys.privateKey).receipt;
  const migrationFloor={sequence:legacy.payload.sequence,digest:v1.executionAdmissionReceiptDigest(legacy)};
  const cfg={db:join(fixture,'v2.sqlite'),roots,scopes,migrationFloor};
  const mig=base.migrateExecutionAdmissionV2(cfg,old.db,keys.privateKey);
  const pin={...cfg,expectedMigrationDigest:mig.migrationDigest};
  const initial=base.openExecutionAdmissionV2(pin,keys.privateKey);
  let oldest;
  for(let i=1;i<=2048;i++) {const result=initial.decide(claim(i),undefined,true); if (i===1) oldest=result.receipt;}
  initial.close();
  const query = { ...scope,operationKey:oldest.payload.operationKey};delete query.protocol;
  for(const name of ['base','hot']) {const db=ready[name].openExecutionAdmissionV2(pin,keys.privateKey);db.close();}
  for(let i=0;i<7;i++){
    const order=i%2?['hot','base']:['base','hot'];const sample={order};
    for(const name of order){
      const cpu=process.cpuUsage(),t=performance.now();
      const db=ready[name].openExecutionAdmissionV2(pin,keys.privateKey);
      const ms=performance.now()-t, used=process.cpuUsage(cpu);
      try {
        if(db.status().sequence!==2049||db.status().sealedSegments!==4||db.decide(query).receipt.payload.executionId!==oldest.payload.executionId)throw Error('Replay mismatch');
      } finally {db.close();}
      sample[name]={ms,cpuMs:(used.user+used.system)/1000,rss:process.memoryUsage().rss};
    }
    samples.push(sample);
  }
  const metrics={};
  for(const metric of ['ms','cpuMs','rss']){
    const b=median(samples.map(x=>x.base[metric])),h=median(samples.map(x=>x.hot[metric]));metrics[metric]={base:b,hot:h,ratio:b/h};
  }
  console.log(JSON.stringify({ cpu: (await import('node:os')).cpus()[0]?.model, platform: process.platform, arch: process.arch, profile:'paired verified startup replay on exact same signed SQLite snapshot; one V1 plus 2048 V2, four seals', node:process.version,openssl:process.versions.openssl,bytes:statSync(pin.db).size,samples,metrics},null,2));
} finally {rmSync(fixture,{recursive:true,force:true});}
