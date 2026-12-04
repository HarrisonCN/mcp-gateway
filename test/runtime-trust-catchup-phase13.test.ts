import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { hybridKeygen } from '../src/security/pq.js';
import { RuntimeTrust, initializeRuntimeTrust } from '../src/security/runtime-trust.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, seal, stop } from './helpers/witness-deployment.js';

let fixture: Awaited<ReturnType<typeof deployment>> | undefined;
let runtime: RuntimeTrust | undefined;
afterEach(async () => {
  runtime?.stop(); runtime = undefined;
  await fixture?.close(); fixture = undefined;
});

async function until(want: () => boolean, timeout = 12000) {
  const end = performance.now() + timeout;
  do {
    if (want()) return;
    await sleep(20);
  } while (performance.now() < end);
  throw new Error('Did not observe expected catch-up state');
}

describe.skipIf(process.platform === 'win32')('Phase XIII runtime trust bounded catch-up', () => {
  it('persists continuity through restart without granting authority, then revalidates the live head', async () => {
    const f = fixture = await deployment();
    const scope = { ...f.scope, purpose: 'agent-identity' };
    const target = { ...f.target, ...scope };
    seal(f.ac, { ...f.acfg, operators: f.acfg.operators.map(o => o.scope ? { ...o, scope } : o),
      independentWitness: { roots: f.roots, endpoint: f.endpoints.wsubmit } });
    cli('pq', 'authority', 'migrate', f.ac, '--commit', '--json');
    cli('pq', 'witness', 'init', f.wc, '--json');
    const witness = await f.start('witness');
    await f.start('authority');
    const terminal = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    const initialPin = { revision: 1, receiptDigest: hash(terminal.receipt) };
    // Exercise production endpoints without exceeding fixed per-service request budgets.
    const mutate = async (operator: string, operation: Record<string, unknown>) => {
      await sleep(350);
      const result = await f.call(operator, '/v1/transition', operation);
      expect(result.state).toBe('Published');
      return result;
    };
    let latest = await mutate('register', { ...f.register(terminal.receipt.payload.snapshotDigest), target });
    const transition = async (operator: string, operationId: string, action: string, key: typeof target) => {
      latest = await mutate(operator, { action, operationId, expectedRevision: latest.revision,
        expectedSnapshotDigest: latest.snapshotDigest, target: key });
    };
    await transition('lifecycle', 'activate-original', 'activate', target);
    let next = { ...target };
    for (let n = 2; n <= 4; n++) {
      next = { ...target, keyId: 'key-' + n, keyVersion: n };
      latest = await mutate('register', { ...f.register(latest.snapshotDigest), expectedRevision: latest.revision,
        operationId: 'register-' + n, target: next, publicKey: hybridKeygen('ml-dsa-65', 'native').publicKey });
    }
    await transition('revoke', 'revoke-original', 'revoke', target);
    await transition('lifecycle', 'activate-next', 'activate', next);
    expect(latest.revision).toBe(8);

    const dir = f.directory('runtime'), file = join(dir, 'settings.json'), floorDb = join(dir, 'floor.sqlite');
    seal(file, { roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread, floorDb, initialPin, maxAgeMs: 8000,
      bindings: [
        { client: 'key:original', tenant: 'team', subject: target.subject, keyId: target.keyId, keyVersion: target.keyVersion },
        { client: 'key:next', tenant: 'team', subject: next.subject, keyId: next.keyId, keyVersion: next.keyVersion },
      ] });
    initializeRuntimeTrust(file);
    const floor = () => {
      const db = new (loadSqlite()!.DatabaseSync)(floorDb);
      try {
        return db.prepare('SELECT revision, observed FROM trust_floor WHERE id=1').all()[0] as unknown as {
          revision: number; observed: number;
        };
      } finally { db.close(); }
    };
    const refuse = (id: string) => runtime!.refuse(id, 'team', true);
    runtime = new RuntimeTrust(file);
    runtime.start();
    await until(() => floor().revision > 1);
    expect(floor()).toEqual({ revision: 5, observed: 0 });
    expect(refuse('key:original')).toBe('runtime-trust-unavailable'); // active at the cursor, revoked at the head
    expect(runtime.status().fresh).toBe(false);
    runtime.stop();

    await stop(witness);
    runtime = new RuntimeTrust(file);
    runtime.start();
    await until(() => runtime!.status().refreshFailed);
    expect(floor()).toEqual({ revision: 5, observed: 0 });
    expect(refuse('key:original')).toBe('runtime-trust-unavailable');
    expect(refuse('key:next')).toBe('runtime-trust-unavailable');

    await f.start('witness');
    await until(() => floor().revision === 8);
    expect(floor().observed).toBe(0);
    expect(refuse('key:next')).toBe('runtime-trust-unavailable'); // cursor equals head, but this pass did not mint a lease
    await until(() => runtime!.status().fresh);
    expect(runtime.status().revision).toBe(8);
    expect(floor().observed).toBeGreaterThan(0);
    expect(refuse('key:original')).toBe('runtime-trust-key-ineligible');
    expect(refuse('key:next')).toBeUndefined();
  }, 45000);
});
