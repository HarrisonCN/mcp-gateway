import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hybridKeygen } from '../../src/security/pq.js';
import { trustRequest, type LocalEndpoint } from '../../src/security/trust-service-io.js';
import { MAX_PUBLICATION } from '../../src/security/witness-log.js';
import type { WitnessRoots } from '../../src/security/witness-v2.js';

export const seal = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { encoding: 'utf8' }));
export async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGKILL'); });
}
export async function port() {
  const net = createServer();
  return new Promise<number>((resolve, reject) => {
    net.once('error', reject);
    net.listen(0, '127.0.0.1', () => {
      const p = net.address();
      if (p && typeof p !== 'string') net.close(() => resolve(p.port));
    });
  });
}
export function localCert(dir: string) {
  const certFile = join(dir, 'tls.crt'), keyFile = join(dir, 'tls.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-days', '2',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  return { certFile, keyFile };
}
export async function deployment() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sigilrail-phase7-'));
  const child: ChildProcess[] = [];
  const directory = (name: string) => { const p = join(dir, name); mkdirSync(p, { mode: 0o700 }); return p; };
  const authority = directory('authority'), witness = directory('witness'), anchor = directory('anchor'), admin = directory('admin');
  const ac = join(authority, 'config'), wc = join(witness, 'config'), pinFile = join(admin, 'pin');
  const ats = localCert(authority), wts = localCert(witness);
  const aPort = await port(), wPort = await port();
  const signingKeyFile = join(authority, 'authority.pem');
  const ed = generateKeyPairSync('ed25519'), wk = hybridKeygen('ml-dsa-65', 'native');
  writeFileSync(signingKeyFile, ed.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const aKey = ed.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const wkf = join(witness, 'witness-key'); seal(wkf, wk.privateKey);
  const scope = { tenant: 'team', subject: 'agent', purpose: 'gateway-identity' };
  const target = { ...scope, keyId: 'key-1', keyVersion: 1 };
  const endpoints: Record<string, LocalEndpoint> = {};
  const roles = ['register', 'lifecycle', 'revoke', 'read', 'anchor', 'register2', 'wsubmit', 'wread'] as const;
  const tokens = Object.fromEntries(roles.map(role => [role, randomBytes(32).toString('base64url')]));
  for (const role of roles) {
    const file = join(admin, role);
    writeFileSync(file, tokens[role], { mode: 0o600 });
    const w = role.startsWith('w');
    endpoints[role] = { port: w ? wPort : aPort, caFile: w ? wts.certFile : ats.certFile, tokenFile: file };
  }
  const db = join(authority, 'history.sqlite'), wdb = join(witness, 'decisions.sqlite'), anchorDb = join(anchor, 'floor.sqlite');
  const acfg = { port: aPort, db, pinFile, signingKeyFile, domain: 'ops', storeId: 'store', witnessId: 'authority',
    witnessPublicKey: aKey, tls: ats, operators: roles.filter(r => !r.startsWith('w')).map(r => ({
      role: r === 'register2' ? 'register' : r, id: r, tokenSha256: sha(tokens[r]), ...(['read', 'anchor'].includes(r) ? {} : { scope }),
    })) };
  seal(ac, acfg);
  const pin = cli('pq', 'authority', 'init', ac, '--json'); seal(pinFile, pin);
  const roots: WitnessRoots = { domain: 'ops', storeId: 'store', epoch: 'example-1', authorityId: 'authority', authorityPublicKey: aKey,
    witnessId: 'witness', keyId: 'w-key', keyVersion: 1, publicKey: wk.publicKey as WitnessRoots['publicKey'], terminal: pin };
  const rootFile = join(admin, 'roots'); seal(rootFile, roots);
  const wcfg = { port: wPort, tls: wts, roots, signingKeyFile: wkf, db: wdb, anchorDb,
    readTokenSha256: sha(tokens.wread), submitTokenSha256: sha(tokens.wsubmit) };
  seal(wc, wcfg);
  seal(ac, { ...acfg, independentWitness: { roots, endpoint: endpoints.wsubmit } });
  async function start(service: 'authority' | 'witness') {
    const proc = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', service, 'start', service === 'authority' ? ac : wc, '--json']);
    child.push(proc);
    return new Promise<ChildProcess>((resolve, reject) => {
      let text = '', err = '';
      proc.stdout.on('data', b => {
        text += b;
        if (text.includes('\n')) { if (JSON.parse(text.split('\n')[0]).ok) resolve(proc); else reject(new Error('Refused startup')); }
      });
      proc.stderr.on('data', b => { err += b; });
      proc.once('error', reject);
      proc.once('exit', () => reject(new Error('Service exited ' + err)));
    });
  }
  const call = (role: string, path: string, body?: unknown) => trustRequest(endpoints[role], path, MAX_PUBLICATION + 512, body, path === '/v1/transition' ? 202 : 200) as Promise<any>;
  const regKey = hybridKeygen('ml-dsa-65', 'native');
  return { dir, roots, rootFile, db, wdb, anchorDb, acfg, ac, wcfg, wc, endpoints, tokens, start, call, directory, scope, target, regKey, authorityKey: ed.privateKey,
    register: (digest: string) => ({ action: 'register', operationId: 'reg', expectedRevision: 1, expectedSnapshotDigest: digest,
      target, publicKey: regKey.publicKey, validFrom: Date.now() - 3000, validUntil: Date.now() + 600000 }),
    async close() { await Promise.all(child.map(stop)); rmSync(dir, { recursive: true, force: true }); },
  };
}
