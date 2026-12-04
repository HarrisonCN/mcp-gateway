import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { hybridSign } from '../src/security/pq.js';
import { hash, verifyPublication } from '../src/security/witness-v2.js';
import { WorkloadExecutionJournal } from '../src/security/workload-execution-journal.js';
import { workloadArgumentsDigest, workloadProofBytes } from '../src/security/workload-proof.js';
import { cli, deployment, port, seal } from './helpers/witness-deployment.js';

let fixture: Awaited<ReturnType<typeof deployment>> | undefined;
let gateway: Gateway | undefined;
let upstream: Server | undefined;
afterEach(async () => {
  try { await gateway?.stop(); }
  finally {
    gateway = undefined;
    if (upstream) {
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream!.close(() => resolve()));
      upstream = undefined;
    }
    await fixture?.close(); fixture = undefined;
  }
});

const JSON_TYPE = 'application/json';
const GQL_TYPE = 'application/graphql-response+json; charset=UTF-8';
type Reply = { protocol: 'graphql' | 'connect'; status: number; type?: string; body: string; abortBody?: boolean; success?: unknown };
const replies: Record<string, Reply> = {
  'gql-good': { protocol: 'graphql', status: 200, type: GQL_TYPE, body: '{"data":{"value":true}}', success: { value: true } },
  'gql-null': { protocol: 'graphql', status: 200, type: JSON_TYPE, body: '{"data":null}' },
  'gql-empty-errors': { protocol: 'graphql', status: 200, type: JSON_TYPE, body: '{"data":{"value":true},"errors":[]}' },
  'gql-invalid-errors': { protocol: 'graphql', status: 200, type: JSON_TYPE, body: '{"data":{"value":true},"errors":[{"message":7}]}' },
  'gql-partial': { protocol: 'graphql', status: 200, type: GQL_TYPE, body: '{"data":{"value":null},"errors":[{"message":"field failed","path":["value"]}]}' },
  'gql-app-error': { protocol: 'graphql', status: 400, type: GQL_TYPE, body: '{"errors":[{"message":"invalid"}]}' },
  'gql-duplicate-fields': { protocol: 'graphql', status: 200, type: JSON_TYPE, body: '{"data":{"value":false},"data":{"value":true}}' },
  'gql-body-interrupted': { protocol: 'graphql', status: 200, type: JSON_TYPE, body: '{"data":', abortBody: true },
  'con-good': { protocol: 'connect', status: 200, type: JSON_TYPE, body: '{"value":true}', success: { value: true } },
  'con-valid-error': { protocol: 'connect', status: 404, type: JSON_TYPE, body: '{"code":"not_found","message":"unavailable"}' },
  'con-status-mismatch': { protocol: 'connect', status: 503, type: JSON_TYPE, body: '{"code":"not_found","message":"unavailable"}' },
  'con-malformed-error': { protocol: 'connect', status: 200, type: JSON_TYPE, body: '{"code":"not_found","message":7}' },
  'con-framed-response': { protocol: 'connect', status: 200, type: 'application/connect+json', body: '{"value":true}' },
  'con-empty-body': { protocol: 'connect', status: 204, body: '' },
};

describe.skipIf(process.platform === 'win32')('R1.4.5 real witnessed GraphQL and Connect response protocols', () => {
  it('only treats complete structurally valid replies as successful at the protected route', async () => {
    const f = fixture = await deployment();
    const scope = { tenant: 'team', subject: 'protocol-worker', purpose: 'workload-identity' as const };
    const target = { ...f.target, ...scope };
    seal(f.ac, { ...f.acfg, operators: f.acfg.operators.map(o => o.scope ? { ...o, scope } : o),
      independentWitness: { roots: f.roots, endpoint: f.endpoints.wsubmit } });
    cli('pq', 'authority', 'migrate', f.ac, '--commit');
    cli('pq', 'witness', 'init', f.wc);
    await f.start('witness'); await f.start('authority');
    const before = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    const reg = await f.call('register', '/v1/transition', { ...f.register(before.receipt.payload.snapshotDigest), target });
    const act = await f.call('lifecycle', '/v1/transition', { action: 'activate', operationId: 'act',
      expectedRevision: reg.revision, expectedSnapshotDigest: reg.snapshotDigest, target });
    expect(act.revision).toBe(3);
    const active = verifyPublication((await f.call('read', '/v2/current')).publication, f.roots);
    const calls: string[] = [];
    const u = upstream = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id: string = request.variables?.requestCase ?? request.requestCase;
      const reply = replies[id];
      if (!reply) return void res.writeHead(400).end();
      calls.push(id);
      expect(req.url).toBe(reply.protocol === 'graphql' ? '/graphql' : '/sidecar.Service/Lookup');
      if (reply.protocol === 'graphql') expect(req.headers.accept).toContain('application/graphql-response+json');
      else expect(req.headers['connect-protocol-version']).toBe('1');
      res.writeHead(reply.status, { ...(reply.type ? { 'content-type': reply.type } : {}),
        ...(reply.abortBody ? { 'content-length': 100 } : {}) });
      if (reply.abortBody) {
        res.flushHeaders();
        res.write(reply.body);
        await sleep(50);
        return void res.destroy();
      }
      res.end(reply.body);
    });
    const remotePort = await new Promise<number>((resolve, reject) => {
      u.once('error', reject);
      u.listen(0, '127.0.0.1', () => { const a = u.address(); if (a && typeof a !== 'string') resolve(a.port); });
    });
    const origin = 'http://127.0.0.1:' + remotePort;
    const gPort = await port(), base = 'http://127.0.0.1:' + gPort;
    const directory = f.directory('runtime-protocol-outcomes');
    const settings = join(directory, 'settings.json'), gConfig = join(directory, 'gateway.json');
    const journalFile = join(directory, 'execution.sqlite');
    const document = 'query Outcome($requestCase: String!) { value(requestCase: $requestCase) }';
    seal(settings, {
      roots: f.roots, authority: f.endpoints.read, witness: f.endpoints.wread, floorDb: join(directory, 'floor.sqlite'),
      initialPin: { revision: 3, receiptDigest: hash(active.receipt) }, maxAgeMs: 4000, bindings: [],
      workloadIdentity: { audience: 'protocol-test-gateway', bindings: Object.entries(replies).map(([id, reply]) => ({
        id, subject: scope.subject, tenant: scope.tenant, keyId: target.keyId, keyVersion: target.keyVersion,
        format: 2, protocol: reply.protocol, capabilityVersion: 1,
        upstream: reply.protocol === 'graphql' ? 'testgql' : 'testcon', operation: 'lookup',
        resource: { exactArgumentsDigest: workloadArgumentsDigest({ requestCase: id }) },
        ...(reply.protocol === 'graphql' ? { target: origin + '/graphql', documentDigest: hash(document) } :
          { target: origin + '/sidecar.Service/Lookup', service: 'sidecar.Service', method: 'Lookup' }),
      })) },
    });
    expect(cli('pq', 'trust', 'init-runtime', settings)).toMatchObject({ ok: true, revision: 3 });
    seal(gConfig, { version: 13, port: gPort, host: '127.0.0.1', logLevel: 'error', servers: [],
      auth: { strategy: 'api-key', apiKeys: [randomBytes(32).toString('hex')] }, runtimeTrust: { settingsFile: settings, workloadEvidenceFile: journalFile },
      features: { apiUpstreams: [
        { id: 'testgql', kind: 'graphql', url: origin + '/graphql', timeoutMs: 2000, destinationPolicy: 'loopback-only',
          operations: [{ name: 'lookup', document }] },
        { id: 'testcon', kind: 'grpc', url: origin, timeoutMs: 2000, destinationPolicy: 'loopback-only',
          methods: [{ name: 'lookup', service: 'sidecar.Service', method: 'Lookup' }] },
      ] } });
    gateway = new Gateway(await loadConfig(gConfig)); await gateway.start();
    const route = '/api/v1/workload/api-upstreams';
    const post = (path: string, value: unknown) => fetch(base + route + path, { method: 'POST',
      headers: { 'content-type': JSON_TYPE }, body: JSON.stringify(value), signal: AbortSignal.timeout(3500) });
    const readyBy = performance.now() + 10000;
    let ready = false;
    do {
      const warmup = await post('/challenge', { workload: 'gql-good', argumentsDigest: workloadArgumentsDigest({ requestCase: 'gql-good' }) });
      await warmup.body?.cancel();
      if (warmup.ok) { ready = true; break; }
      await sleep(100);
    } while (performance.now() < readyBy);
    expect(ready).toBe(true);
    const journal = new WorkloadExecutionJournal(journalFile);
    expect(journal.exportLocal().entries).toHaveLength(0);
    const finished = new Map<string, { success: boolean; application?: string }>();
    let at = 0;
    for (const [id, reply] of Object.entries(replies)) {
      if (at++ % 5 === 0) await sleep(1100); // Keep the proof and endpoint admission budgets out of classification assertions.
      const args = { requestCase: id };
      const issued = await post('/challenge', { workload: id, argumentsDigest: workloadArgumentsDigest(args) });
      expect(issued.status, id).toBe(200);
      const claim = await issued.json() as Parameters<typeof workloadProofBytes>[0];
      const returned = await post('/call', { nonce: claim.nonce, arguments: args,
        signature: hybridSign(f.regKey.privateKey, workloadProofBytes(claim), 'native') });
      const value = await returned.json();
      expect(returned.status, id).toBe(reply.success === undefined ? 502 : 200);
      const executionId = returned.headers.get('sigilrail-execution-id');
      expect(executionId, id).toBeTruthy();
      finished.set(executionId!, { success: reply.success !== undefined, application: value.applicationObservation });
      if (reply.success !== undefined) expect(value).toMatchObject({ success: true, result: reply.success });
      else {
        expect(value).toMatchObject({ retryable: false, state: 'upstream-response-observed' });
        expect(value).not.toHaveProperty('result');
      }
    }
    expect(calls).toEqual(Object.keys(replies));
    // The strictly authenticated adapter response is mapped only after the actual durable settlement.
    const { entries, checkpoints, verification } = journal.exportLocal();
    expect(entries).toHaveLength(finished.size * 3);
    expect(verification.verifiedThrough).toBe(finished.size * 3);
    expect(checkpoints).toHaveLength(0); // This fixture does not install an audit signer.
    for (let i = 0; i < entries.length; i += 3) {
      const trio = entries.slice(i, i + 3).map(e => e.payload);
      expect(trio.map(p => p.type)).toEqual(['intent', 'dispatch-boundary', 'outcome']);
      const outcome = trio[2]!;
      if (outcome.type !== 'outcome') throw new Error('Missing durable outcome');
      const observed = finished.get(outcome.executionId);
      expect(observed).toBeDefined();
      expect(trio.every(p => p.executionId === outcome.executionId)).toBe(true);
      expect(outcome).toMatchObject({ state: 'upstream-response-observed', success: observed!.success });
      expect('application' in outcome ? outcome.application : undefined).toBe(observed!.application);
    }
  }, 50_000);
});
