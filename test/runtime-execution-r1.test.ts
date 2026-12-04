import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import ts from 'typescript';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { dispatchRefusal, executionContext, executionPermit } from '../src/runtime/execution.js';
import { readBoundedJson, ResponseTooLarge } from '../src/transport/bounded-json.js';
import { startStreamableHttpServer, type RemoteServer } from './fixtures/remote-servers.js';
import { startFeatureGw, op, type FeatureGw } from './helpers/feature-gw.js';
import { stop } from './helpers/witness-deployment.js';

let upstream: RemoteServer | undefined;
let gateway: FeatureGw | undefined;
let sidecar: ChildProcess | undefined;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()));
  await gateway?.stop(); gateway = undefined;
  await upstream?.close(); upstream = undefined;
  if (sidecar) await stop(sidecar);
  sidecar = undefined;
});

it('keeps the production execution boundary independent of protocols and adapters', () => {
  const root = new URL('../src/runtime/', import.meta.url);
  for (const file of readdirSync(root).filter(name => name.endsWith('.ts'))) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest, true);
    for (const item of ts.preProcessFile(source.text, true, true).importedFiles) {
      expect(item.fileName).toMatch(/^(node:|\.\/)[A-Za-z0-9._/-]+$/);
      expect(item.fileName).not.toContain('..');
    }
  }
});

it('binds the dispatch to immutable identity, authorized operation and generation', () => {
  const target = { principal: 'key:a', serverId: 'target', name: 'echo', kind: 'tool' };
  const delegation = ['worker'];
  const ctx = executionContext({ target, tenant: 'team', subject: 'key:a', delegation, generation: 1 });
  target.name = 'other';
  delegation.push('unexpected');
  expect(dispatchRefusal(ctx, ctx)).toBeUndefined();
  expect(dispatchRefusal(ctx, { ...ctx, target })).toBe('target-changed-after-authorization');
  expect(dispatchRefusal(ctx, { ...ctx, generation: 2 })).toBe('config-generation-changed');
  expect(dispatchRefusal(ctx, { ...ctx, generation: undefined })).toBe('config-generation-changed');
  expect(dispatchRefusal(ctx, { ...ctx, tenant: 'other' })).toBe('identity-changed-after-authorization');
  expect(dispatchRefusal(ctx, { ...ctx, delegation })).toBe('identity-changed-after-authorization');
  expect(dispatchRefusal(ctx, ctx, AbortSignal.abort())).toBe('execution-cancelled');
});

it('uses a dispatch permit at most once and checks current eligibility before granting it', () => {
  const ctx = executionContext({ target: { principal: 'workload:a', serverId: 'sidecar', name: 'lookup', kind: 'workload-connect' } });
  let eligible = true;
  const revoked = executionPermit(ctx, () => eligible);
  eligible = false;
  expect(revoked.consume(ctx)).toBe(false);
  eligible = true;
  expect(revoked.consume(ctx)).toBe(false);
  const once = executionPermit(ctx, () => eligible);
  expect(once.consume(ctx)).toBe(true);
  expect(once.consume(ctx)).toBe(false);
});

it('bounds body bytes even for a response without a content-length', async () => {
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(10)); controller.close(); } });
  await expect(readBoundedJson(new Response(stream), 8)).rejects.toBeInstanceOf(ResponseTooLarge);
});

it('applies the same tool authorization to MCP and REST, and dispatches to an independent non-MCP process', async () => {
  const r = upstream = await startStreamableHttpServer();
  const child = sidecar = spawn(process.execPath, ['examples/connect-runtime-adapter/adapter.mjs'], {
    env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error('sidecar exited: ' + code)));
    let output = '';
    child.stdout!.on('data', chunk => {
      output += chunk.toString();
      if (output.includes('\n')) resolve(JSON.parse(output.split('\n')[0]!).port);
    });
  });
  const g = gateway = await startFeatureGw({
    servers: [{ id: 'target', name: 'target', transport: 'streamable-http', url: r.url }],
    auth: { strategy: 'api-key', apiKeys: ['op', { key: 'limited', servers: ['target'], tools: ['slow'] }] },
    apiUpstreams: [{ id: 'local-inventory', kind: 'grpc', url: 'http://127.0.0.1:' + port, destinationPolicy: 'loopback-only',
      methods: [{ name: 'lookup', service: 'example.Inventory', method: 'Lookup' }] }],
  });
  const connect = async (key: string) => {
    const c = new Client({ name: 'r1', version: '1' }, { capabilities: {} });
    clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', g.base), { requestInit: { headers: { authorization: 'Bearer ' + key } } }));
    return c;
  };
  const a = await connect('op'), b = await connect('limited');
  const tool = (await a.listTools()).tools.find(t => t.name.endsWith('echo'))!.name;
  const rest = (token: string) => fetch(g.base + '/api/v1/tools/call', { method: 'POST',
    headers: { ...op, authorization: 'Bearer ' + token }, body: JSON.stringify({ server: 'target', tool: 'echo', arguments: { msg: 'parity' } }) });
  expect(await (await rest('op')).text()).toContain('echo:parity');
  expect(JSON.stringify(await a.callTool({ name: tool, arguments: { msg: 'parity' } }))).toContain('echo:parity');
  const before = r.seenHeaders.length;
  expect((await rest('limited')).ok).toBe(false);
  await expect(b.callTool({ name: tool, arguments: { msg: 'parity' } })).rejects.toThrow();
  expect(r.seenHeaders.length).toBe(before);
  const external = { tool: 'local-inventory.lookup', arguments: { sku: 'demo' } };
  expect(await g.admin('api-upstreams/call', external)).toMatchObject({ status: 200, body: { success: true, result: { sku: 'demo', inStock: true } } });
  expect((await g.admin('api-upstreams/call', external, 'POST', { ...op, authorization: 'Bearer limited' })).status).toBe(403);
  expect((await g.admin('api-upstreams/call', { ...external, tool: 'local-inventory.other' })).status).toBe(404);
}, 20000);
