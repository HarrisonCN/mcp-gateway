import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Federation, signFederation } from '../src/gateway/federation.js';
import { Gateway } from '../src/gateway/index.js';
import { ToolInvoker } from '../src/gateway/invoker.js';
import { MetricsCollector } from '../src/monitor/index.js';
import { ERR_CANCELLED, ERR_NOT_CONNECTED, ERR_TIMEOUT, McpProxy, markTransportFailure } from '../src/proxy/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

const secret = 'local-federation-deadline-secret-12345';
const tool = { server: 'svc', tool: 'slow', arguments: {} };
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

function peers(fetchImpl: typeof fetch) {
  const members = ['first', 'second'].map((id, priority) => ({ id, priority, url: `https://${id}.invalid` }));
  const federation = new Federation({ config: () => ({ gatewayId: 'local', sharedSecret: secret, peers: members, failover: {} }),
    localServers: () => [], version: 'test', fetch: fetchImpl });
  for (const { id } of members) Object.assign(federation.peer(id)!, { healthy: true, servers: [{ id: 'svc', status: 'online', tools: ['slow'] }] });
  return federation;
}

describe('federated call deadline', () => {
  it.each([undefined, 100])('deducts local and prior peer time from the signed request budget (override %s)', async (timeoutMs) => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const budgets: number[] = [];
    const federation = peers(async (_url, init) => {
      budgets.push(JSON.parse(String(init?.body)).timeoutMs);
      if (budgets.length === 1) {
        now += 20;
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { syscall: 'connect' }) });
      }
      return Response.json({ result: 'ok' });
    });
    const proxy = new McpProxy();
    vi.spyOn(proxy, 'callTool').mockImplementation(async () => {
      now += 30;
      return markTransportFailure({ success: false, error: { code: ERR_NOT_CONNECTED, message: 'down' }, durationMs: 30 }, 'not-connected', 'not-sent');
    });
    const inv = new ToolInvoker({ proxy, metrics: new MetricsCollector(), federation, requestLog: () => false,
      serverConfig: () => ({ id: 'svc', name: 'svc', transport: 'stdio', timeout: 200 }) });
    const r = await inv.invoke({ serverId: 'svc', name: 'slow', kind: 'tool', method: 'tools/call', params: {}, via: 'rest',
      principal: { kind: 'system', id: 'system:test' }, timeoutMs });
    expect(r.result).toBe('ok');
    expect(budgets).toEqual([(timeoutMs ?? 200) - 30, (timeoutMs ?? 200) - 50]);
    expect(r.durationMs).toBe(50);
  });

  it.each(['deadline', 'cancel'] as const)('ends before the first peer when local time runs out (%s)', async mode => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => Response.json({ result: 'unexpected' }));
    const federation = peers(fetchImpl);
    const proxy = new McpProxy();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    vi.spyOn(proxy, 'callTool').mockImplementation(async () => {
      clock.mockReturnValue(start + 100);
      if (mode === 'cancel') controller.abort();
      return markTransportFailure({ success: false, error: { code: ERR_NOT_CONNECTED, message: 'down' }, durationMs: 100 }, 'not-connected', 'not-sent');
    });
    const inv = new ToolInvoker({ proxy, metrics: new MetricsCollector(), federation, requestLog: () => false });
    const r = await inv.invoke({ serverId: 'svc', name: 'slow', kind: 'tool', method: 'tools/call', params: {}, via: 'rest',
      principal: { kind: 'system', id: 'system:test' }, signal: controller.signal, timeoutMs: 100 });
    expect(r.error?.code).toBe(mode === 'cancel' ? ERR_CANCELLED : ERR_TIMEOUT);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['headers', 'body'] as const)('distinguishes caller cancellation and timeout while waiting for %s', async phase => {
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      const f = peers(async (_url, init) => {
        const signal = init!.signal!;
        if (cancel) queueMicrotask(() => controller.abort());
        if (phase === 'headers') return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        return new Response(new ReadableStream({ start(stream) {
          signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
        } }));
      });
      const p = f.peer('first')!;
      const r = await f.forward(p, tool, 50, controller.signal);
      expect(r.error?.code).toBe(cancel ? ERR_CANCELLED : ERR_TIMEOUT);
      expect(p.healthy).toBe(true);
    }
  });

  it('preserves the peer path prefix and uses whole milliseconds for the signed timeout', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ result: 'ok' }));
    const f = peers(fetchImpl);
    const p = f.peer('first')!;
    p.url = 'https://first.invalid/gateways/eu///';
    expect((await f.forward(p, tool, 100.75)).success).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith('https://first.invalid/gateways/eu/api/v1/federation/call',
      expect.objectContaining({ body: expect.stringContaining('"timeoutMs":100,') }));
    expect((await f.forward(p, tool, 0.75)).error?.code).toBe(ERR_TIMEOUT);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not send an already cancelled request', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ result: 'unexpected' }));
    const f = peers(fetchImpl);
    const p = f.peer('first')!;
    const r = await f.forward(p, tool, 500, AbortSignal.abort());
    expect(r.error?.code).toBe(ERR_CANCELLED);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(p.forwarded).toBe(0);
  });

  it('caps the signed timeout at the upstream limit and accepts older peers without a timeout', async () => {
    const remote = await startStreamableHttpServer();
    cleanup.push(() => remote.close());
    const gw = new Gateway({ host: '127.0.0.1', port: 0, logLevel: 'error', servers: [
      { id: 'svc', name: 'svc', transport: 'streamable-http', url: remote.url, timeout: 500 } ],
      federation: { gatewayId: 'remote', sharedSecret: secret, peers: [{ id: 'local', url: 'http://127.0.0.1:9' }] } });
    cleanup.push(() => gw.stop());
    await gw.start();
    const path = '/api/v1/federation/call';
    const post = (body: string) => fetch(`http://127.0.0.1:${gw.address()!.port}${path}`, { method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-mcp-federation': signFederation('local', secret, 'POST', path, body) } });
    for (const [timeoutMs, expected] of [[100, 100], [1500, 500], [undefined, 500]]) {
      const r = await post(JSON.stringify({ ...tool, arguments: { ms: 2500 }, timeoutMs }));
      expect(r.status).toBe(504);
      expect(await r.json()).toMatchObject({ code: ERR_TIMEOUT, message: `Request timed out after ${expected}ms` });
    }
    const invalid = await post(JSON.stringify({ ...tool, timeoutMs: -1 }));
    expect(invalid.status).toBe(400);
  });

  it.each(['svc', 'svc@remote'])('cancels a streaming call to %s across two gateways', async server => {
    const remote = await startStreamableHttpServer();
    cleanup.push(() => remote.close());
    const gw = new Gateway({ host: '127.0.0.1', port: 0, logLevel: 'error', servers: [
      { id: 'svc', name: 'svc', transport: 'streamable-http', url: remote.url, timeout: 5000 } ],
      federation: { gatewayId: 'remote', sharedSecret: secret, peers: [{ id: 'local', url: 'http://127.0.0.1:9' }] } });
    cleanup.push(() => gw.stop());
    await gw.start();
    const started = Promise.withResolvers<void>();
    let cancelled = 0;
    remote.servers[0]!.server.setRequestHandler(CallToolRequestSchema, async (_, extra) => {
      started.resolve();
      await new Promise<void>(resolve => extra.signal.addEventListener('abort', () => { cancelled++; resolve(); }, { once: true }));
      return { content: [] };
    });
    const fixture = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url));
    const front = new Gateway({ host: '127.0.0.1', port: 0, logLevel: 'error', servers: [
      { id: 'svc', name: 'svc', transport: 'stdio', command: process.execPath, args: [fixture],
        env: { FAIL_INIT: '1' }, reconnect: { enabled: false } } ],
      federation: { gatewayId: 'local', sharedSecret: secret, failover: {},
        peers: [{ id: 'remote', url: `http://127.0.0.1:${gw.address()!.port}` }] } });
    cleanup.push(() => front.stop());
    await front.start();
    const api = `http://127.0.0.1:${front.address()!.port}/api/v1`;
    const sync = await fetch(`${api}/federation/sync`, { method: 'POST' });
    expect((await sync.json()).peers[0].healthy).toBe(true);
    const stream = await fetch(`${api}/tools/stream`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...tool, server, arguments: { ms: 5000 } }) });
    await started.promise;
    await stream.body!.cancel();
    await vi.waitFor(() => expect(cancelled).toBe(1), { timeout: 1500 });
    const status = await fetch(`${api}/federation`);
    expect((await status.json()).peers[0]).toMatchObject({ healthy: true, forwarded: 1 });
  });
});
