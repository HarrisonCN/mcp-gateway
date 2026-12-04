import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executionAdmissionReceiptDigest, verifyExecutionAdmissionResponse } from '../src/security/execution-admission.js';
import { bindExecutionAdmissionClients, claimExecutionAdmission, executionAdmissionClientRoots, initExecutionAdmissionService, inspectExecutionAdmissionFiles, lookupExecutionAdmission, startExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { hybridKeygen } from '../src/security/pq.js';
import { trustRequest } from '../src/security/trust-service-io.js';
import { hash } from '../src/security/witness-v2.js';
import { cli, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

describe.skipIf(process.platform === 'win32')('Phase XV one-shot execution admission witness', () => {
  it.each(['subprocess', 'in-process'] as const)('only activates one request and retains signed history across %s restart', async mode => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-witness-'));
    const recoveryRoot = mkdtempSync(join(realpathSync(tmpdir()), 'admission-recovery-'));
    let child: ChildProcess | undefined;
    let service: Awaited<ReturnType<typeof startExecutionAdmissionService>> | undefined;
    async function shutdown() {
      if (child) { await stop(child); child = undefined; }
      if (service) {
        const closing = service;
        service = undefined;
        closing.closeAllConnections();
        await new Promise<void>(resolve => closing.close(() => resolve()));
      }
    }
    try {
      const tls = localCert(dir), servicePort = await port(), key = hybridKeygen('ml-dsa-65', 'native');
      const stream = randomUUID(), root = { stream, witnessId: 'independent-dispatch', publicKey: key.publicKey };
      const signFile = join(dir, 'key'), serviceFile = join(dir, 'config'), db = join(dir, 'admissions.db');
      const readConfig = join(dir, 'read'), claimConfig = join(dir, 'claim');
      const readToken = randomBytes(32).toString('base64url'), claimToken = randomBytes(32).toString('base64url');
      const endpoint = { port: servicePort, caFile: tls.certFile, tokenFile: join(dir, 'read-token') };
      const claimEndpoint = { ...endpoint, tokenFile: join(dir, 'claim-token') };
      writeFileSync(endpoint.tokenFile, readToken, { mode: 0o600 }); writeFileSync(claimEndpoint.tokenFile, claimToken, { mode: 0o600 });
      seal(signFile, key.privateKey);
      seal(readConfig, { endpoint, ...root }); seal(claimConfig, { endpoint: claimEndpoint, ...root });
      const base = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
        operation: 'inventory.lookup' };
      const scope = { ...base, protocol: 'connect' as const };
      const provisioning = { port: servicePort, tls, db, signingKeyFile: signFile, witnessId: root.witnessId, stream,
        witnessKeyDigest: hash(key.publicKey), scopes: [scope],
        claimTokenSha256: sha(claimToken), readTokenSha256: sha(readToken) };
      seal(serviceFile, provisioning);
      if (mode === 'subprocess') expect(cli('pq', 'execution-admission', 'init', serviceFile, '--json')).toEqual({ ok: true });
      else initExecutionAdmissionService(serviceFile);

      async function start() {
        if (mode === 'in-process') { service = await startExecutionAdmissionService(serviceFile); return; }
        const p = child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', 'start', serviceFile, '--json']);
        await new Promise<void>((ready, reject) => {
          let out = '', stderr = '';
          p.stdout.on('data', data => {
            out += data;
            if (out.includes('\n')) { if (JSON.parse(out.split('\n')[0]!).ok) ready(); else reject(new Error('Admission startup refused')); }
          });
          p.stderr.on('data', data => { stderr += data; });
          p.once('error', reject); p.once('exit', () => reject(new Error('Admission process stopped: ' + stderr)));
        });
      }
      await start();
      const owner = { ...base, operationKey: hash('logical request') };
      const body = { ...owner, protocol: scope.protocol, requestDigest: hash('stable committed request'), executionId: randomUUID() };
      const nonce = randomBytes(32).toString('base64url');
      expect(await lookupExecutionAdmission(readConfig, owner)).toBeUndefined();
      await trustRequest(endpoint, '/v1/claim', 16384, { nonce, input: body }, 401);
      await trustRequest(claimEndpoint, '/v1/status', 16384, { nonce, input: owner }, 401);

      const other = { ...body, executionId: randomUUID() };
      const results = await Promise.all([body, other].map(claim => claimExecutionAdmission(claimConfig, claim)));
      expect(results.map(x => x.disposition).sort()).toEqual(['historical', 'new']);
      const first = results.find(x => x.disposition === 'new')!.receipt;
      expect(results[0]!.receipt).toEqual(results[1]!.receipt);
      const floor = { sequence: first.payload.sequence, digest: executionAdmissionReceiptDigest(first) };
      expect(await lookupExecutionAdmission(readConfig, owner, floor)).toEqual(first);
      await expect(claimExecutionAdmission(claimConfig, { ...body, requestDigest: hash('a different request') }, floor)).rejects.toThrow();
      await expect(lookupExecutionAdmission(readConfig, { ...owner, tenant: 'someone-else' }, floor)).rejects.toThrow();

      const scopesFile = join(dir, 'scope-list.json');
      seal(scopesFile, [scope]);
      if (mode === 'subprocess') {
        expect(cli('pq', 'execution-admission', 'inspect', db, readConfig, scopesFile, '--json'))
          .toMatchObject({ ok: true, sequence: 1, receiptDigest: floor.digest });
      } else {
        expect(inspectExecutionAdmissionFiles(db, readConfig, scopesFile))
          .toMatchObject({ stream, sequence: 1, receiptDigest: floor.digest, independentFloor: 'not-provided' });
        const writer = executionAdmissionClientRoots(claimConfig), reader = executionAdmissionClientRoots(readConfig);
        const pinned = bindExecutionAdmissionClients(writer, reader);
        writer.roots.witnessId = reader.roots.witnessId = 'different-root';
        expect(await pinned.lookup(owner, floor)).toEqual(first);
        await expect(pinned.claim({ ...body, requestDigest: hash('other live request') }, floor)).rejects.toThrow();
        await expect(pinned.lookup({ ...owner, stream: randomUUID() }, floor)).rejects.toThrow('stream mismatch');
        await expect(pinned.claim({ ...body, stream: randomUUID() }, floor)).rejects.toThrow('stream mismatch');
        await trustRequest(claimEndpoint, '/v1/claim', 16384, { nonce, input: {} }, 400);
        await trustRequest(endpoint, '/invalid', 16384, undefined, 404);
        expect(await trustRequest(endpoint, '/healthz', 16384)).toEqual({ ok: true });
      }

      await shutdown();
      const snapshot = join(dir, 'old.db'); copyFileSync(db, snapshot);
      await start();
      // This gateway retained no local floor and generated another journal execution ID after restart.
      const retried = await claimExecutionAdmission(claimConfig, { ...body, executionId: randomUUID() });
      expect(retried).toEqual({ receipt: first, disposition: 'historical' });

      const lost = { ...body, operationKey: hash('another operation'), executionId: randomUUID() };
      const raw = await trustRequest(claimEndpoint, '/v1/claim', 16384, { nonce, input: lost, floor });
      expect(() => verifyExecutionAdmissionResponse(raw, root, randomBytes(32).toString('base64url'), 'claim', lost, floor)).toThrow();
      const committed = verifyExecutionAdmissionResponse(raw, root, nonce, 'claim', lost, floor);
      expect(committed.disposition).toBe('new');
      const second = committed.receipt!;
      const latest = { sequence: second.payload.sequence, digest: executionAdmissionReceiptDigest(second) };
      expect(second.payload.previousReceiptDigest).toBe(floor.digest);
      expect(await claimExecutionAdmission(claimConfig, { ...lost, executionId: randomUUID() }, latest)).toEqual({
        receipt: second, disposition: 'historical',
      });

      // The independent witness's database itself was rolled back to the first signed receipt. A caller
      // retaining the newer floor may not claim again or receive a false authenticated "unknown".
      await shutdown();
      const current = join(dir, 'current.db'); copyFileSync(db, current);
      copyFileSync(snapshot, db);
      await start();
      await expect(claimExecutionAdmission(claimConfig, lost, latest)).rejects.toThrow();
      await expect(lookupExecutionAdmission(readConfig, owner, latest)).rejects.toThrow();
      if (mode === 'in-process') {
        // Retain the receipt under a separate recovery path. Even a fresh client with no floor
        // cannot use the older database after the operator qualifies this service generation.
        const retainedReceiptFile = join(recoveryRoot, 'retained-receipt.json');
        seal(retainedReceiptFile, second);
        await shutdown();
        seal(serviceFile, { ...provisioning, retainedReceiptFile });
        expect(() => inspectExecutionAdmissionFiles(db, readConfig, scopesFile, retainedReceiptFile))
          .toThrow('below retained floor');
        await expect(startExecutionAdmissionService(serviceFile)).rejects.toThrow('below retained floor');
        expect(() => initExecutionAdmissionService(serviceFile)).toThrow('Cannot initialize a store with retained admission history');

        copyFileSync(current, db);
        const firstReceiptFile = join(recoveryRoot, 'first-receipt.json');
        seal(firstReceiptFile, first);
        expect(cli('pq', 'execution-admission', 'inspect-archive', current, readConfig, scopesFile,
          '--retained-receipt', retainedReceiptFile, '--expected-sequence', '2', '--json'))
          .toMatchObject({ ok: true, status: 'VerifiedExactFloor', sequence: 2, completeness: 'unknown',
            liveWritableStateCompared: false, receiptDigest: latest.digest });
        expect(inspectExecutionAdmissionFiles(db, readConfig, scopesFile, firstReceiptFile))
          .toMatchObject({ sequence: 2, independentFloor: 'matched' });
        await start();
        expect(await lookupExecutionAdmission(readConfig, owner)).toEqual(first);
        expect(await claimExecutionAdmission(claimConfig, lost)).toEqual({ receipt: second, disposition: 'historical' });

        // An offline replacement after commissioning must also fail the signed floor check for
        // both reads and writes, rather than returning absence or activation.
        copyFileSync(snapshot, db);
        await expect(lookupExecutionAdmission(readConfig, owner)).rejects.toThrow();
        await expect(claimExecutionAdmission(claimConfig, lost)).rejects.toThrow();
      }
    } finally {
      try { await shutdown(); } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(recoveryRoot, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
