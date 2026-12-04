import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { checkpointDigest, signCheckpointV2, type CheckpointV2 } from '../src/security/audit-checkpoints.js';
import { ExecutionWitnessSignerTrust } from '../src/security/execution-witness-signer-trust.js';
import {
  initializeExecutionWitness, readExecutionWitnessHead, verifyExecutionWitnessHead,
  witnessExecutionCheckpoint, type ExecutionWitnessStore,
} from '../src/security/execution-witness.js';
import { hybridKeygen, type HybridPrivateKey } from '../src/security/pq.js';
import { RuntimeTrust, initializeRuntimeTrust } from '../src/security/runtime-trust.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { cli, deployment, seal, stop } from './helpers/witness-deployment.js';

let fixture: Awaited<ReturnType<typeof deployment>> | undefined;
const providers: ExecutionWitnessSignerTrust[] = [];
afterEach(async () => {
  for (const p of providers.splice(0)) p.stop();
  await fixture?.close(); fixture = undefined;
});

async function until<T>(fn: () => T | undefined, timeout = 12000): Promise<T> {
  const end = performance.now() + timeout;
  do {
    const value = fn();
    if (value !== undefined) return value;
    await sleep(50);
  } while (performance.now() < end);
  throw new Error('Did not observe expected audit signer trust state');
}

describe.skipIf(process.platform === 'win32')('Phase XIV execution witness uses live signer trust', () => {
  it('uses only current witnessed hybrid audit signers across revocation, rotation, and witness loss', async () => {
    const f = fixture = await deployment();
    const audit = { ...f.scope, tenant: null, purpose: 'audit-signer' };
    const signer = { ...f.target, ...audit };
    seal(f.ac, { ...f.acfg, operators: f.acfg.operators.map(o => o.scope ? { ...o, scope: audit } : o),
      independentWitness: { roots: f.roots, endpoint: f.endpoints.wsubmit } });
    cli('pq', 'authority', 'migrate', f.ac, '--commit', '--json');
    cli('pq', 'witness', 'init', f.wc, '--json');
    const remoteWitness = await f.start('witness');
    await f.start('authority');
    const terminal = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    const initialPin = { revision: 1, receiptDigest: hash(terminal.receipt) };
    const dir = f.directory('audit-runtime');
    const trustFile = join(dir, 'settings.json');
    seal(trustFile, { roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread,
      floorDb: join(dir, 'floor.sqlite'), initialPin, maxAgeMs: 6000, auditWitnessOnly: true });
    initializeRuntimeTrust(trustFile);
    expect(() => new RuntimeTrust(trustFile)).toThrow('role mismatch');
    const scope = { stream: 'stream', instance: 'stream', domain: f.roots.domain, subject: signer.subject, tenant: null };
    expect(() => new ExecutionWitnessSignerTrust(trustFile, scope, f.roots.publicKey)).toThrow('independent');
    const executionKey = hybridKeygen('ml-dsa-65', 'native');
    const provider = new ExecutionWitnessSignerTrust(trustFile, scope, executionKey.publicKey);
    providers.push(provider);
    const rootPin = provider.trustRootDigest;
    expect(rootPin).toMatch(/^[a-f0-9]{64}$/);
    const checkpoint = (key = f.regKey.privateKey, overrides: Partial<CheckpointV2['payload']> = {}) =>
      signCheckpointV2({ ...scope, format: 2, sequence: 1, head: 'a'.repeat(64), previous: null, keyId: signer.keyId,
        keyVersion: signer.keyVersion, algorithm: 'ml-dsa-65', issuedAt: Date.now(), ...overrides }, key as HybridPrivateKey, 'native');
    const available = (input: CheckpointV2, prior?: { sequence: number; digest: string }) => {
      try { return provider.verify(input, prior); } catch { return undefined; }
    };
    expect(() => provider.verify(checkpoint(), undefined)).toThrow('No current witnessed audit signer');
    provider.start();

    const update = async (operator: string, operation: Record<string, unknown>) => {
      await sleep(350); // production witness and authority have fixed request budgets
      const result = await f.call(operator, '/v1/transition', operation);
      expect(result.state).toBe('Published');
      return result;
    };
    const register1 = await update('register', { ...f.register(terminal.receipt.payload.snapshotDigest), target: signer });
    const activate1 = await update('lifecycle', { action: 'activate', operationId: 'act1', expectedRevision: 2,
      expectedSnapshotDigest: register1.snapshotDigest, target: signer });
    const first = await until(() => available(checkpoint()));
    expect(first.trustRevision).toBe(3);
    const head3 = await f.call('read', '/v2/published');
    expect(first.trustReceiptDigest).toBe(head3.receiptDigest);
    expect(() => provider.verify(checkpoint(executionKey.privateKey), undefined)).toThrow('InvalidSignature');
    expect(() => provider.verify(checkpoint(f.regKey.privateKey, { subject: 'other' }), undefined)).toThrow('scope');
    expect(() => provider.verify(checkpoint(f.regKey.privateKey, { issuedAt: Date.now() - 15000 }), undefined)).toThrow('issuance policy');

    const pinned = verifyPublication((await f.call('wread', '/v2/history/3')).publication, f.roots).candidate.snapshot;
    const store: ExecutionWitnessStore = {
      db: join(dir, 'witness.sqlite'), auditSnapshot: pinned, signerTrust: provider,
      roots: { witnessId: 'execution-witness', scope, publicKey: executionKey.publicKey,
        signerTrustDigest: hash(pinned), signerAuthorityDigest: rootPin },
    };
    initializeExecutionWitness(store);
    const witnessedFirst = witnessExecutionCheckpoint(store, first.checkpoint, executionKey.privateKey);
    expect(witnessedFirst.payload).toMatchObject({ format: 2, trustRevision: 3, trustReceiptDigest: first.trustReceiptDigest });

    const signer2 = { ...signer, keyId: 'replacement', keyVersion: 2 };
    const replacement = hybridKeygen('ml-dsa-65', 'native');
    const revoked = await update('revoke', { action: 'revoke', operationId: 'rev1', expectedRevision: 3,
      expectedSnapshotDigest: activate1.snapshotDigest, target: signer });
    const register2 = await update('register', { ...f.register(revoked.snapshotDigest), expectedRevision: 4, operationId: 'reg2',
      target: signer2, publicKey: replacement.publicKey });
    await update('lifecycle', { action: 'activate', operationId: 'act2', expectedRevision: 5,
      expectedSnapshotDigest: register2.snapshotDigest, target: signer2 });
    const predecessor = { sequence: 1, digest: checkpointDigest(first.checkpoint) };
    const successor = () => checkpoint(replacement.privateKey, { sequence: 2, previous: predecessor.digest,
      keyId: signer2.keyId, keyVersion: signer2.keyVersion });
    const next = await until(() => available(successor(), predecessor));
    expect(next.trustRevision).toBe(6);
    expect(next.trustReceiptDigest).not.toBe(first.trustReceiptDigest);
    expect(provider.trustRootDigest).toBe(rootPin);
    expect(() => provider.verify(first.checkpoint, undefined)).toThrow('No current witnessed audit signer');

    const witnessedNext = witnessExecutionCheckpoint(store, next.checkpoint, executionKey.privateKey);
    expect(witnessedNext.payload).toMatchObject({ format: 2, trustRevision: 6, trustReceiptDigest: next.trustReceiptDigest,
      previousReceiptDigest: hash(witnessedFirst) });
    expect(witnessExecutionCheckpoint(store, first.checkpoint, executionKey.privateKey)).toEqual(witnessedFirst);
    const nonce = randomBytes(32).toString('base64url');
    expect(verifyExecutionWitnessHead(readExecutionWitnessHead(store, nonce, executionKey.privateKey), store.roots, nonce, witnessedFirst))
      .toEqual(witnessedNext);

    await stop(remoteWitness);
    await until(() => available(successor(), predecessor) === undefined ? true : undefined);
    expect(() => provider.verify(successor(), predecessor)).toThrow('No current witnessed audit signer');
    const subsequent = checkpoint(replacement.privateKey, { sequence: 3, previous: checkpointDigest(next.checkpoint),
      keyId: signer2.keyId, keyVersion: signer2.keyVersion });
    expect(() => witnessExecutionCheckpoint(store, subsequent, executionKey.privateKey)).toThrow();
    expect(witnessExecutionCheckpoint(store, first.checkpoint, executionKey.privateKey)).toEqual(witnessedFirst);
  }, 45000);
});
