import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Gateway } from '../src/gateway/index.js';
import { Generations } from '../src/gateway/generation.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';
import { ToolCache } from '../src/gateway/cache.js';
import { ToolInvoker } from '../src/gateway/invoker.js';
import { MetricsCollector } from '../src/monitor/index.js';
import { ERR_CANCELLED, McpProxy, requestCancelled } from '../src/proxy/index.js';
import type { ProxyResponse } from '../src/utils/types.js';

const key = { serverId: 'svc', tool: 'slow', args: {} };
const ok = (result: string): ProxyResponse => ({ success: true, durationMs: 1, result });
const cancelled = { result: { success: false, error: { code: ERR_CANCELLED } } };

describe('cancellation of de-duplicated tool calls', () => {
  it.each(['first', 'second'])('lets the %s caller leave while the other receives the upstream result', async (leaving) => {
    const cache = new ToolCache(() => ({ rules: [{ dedupeOnly: true }] }));
    const proxy = new McpProxy();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<ProxyResponse>();
    const send = vi.spyOn(proxy, 'callTool').mockImplementation(async (_server, _name, _args, _timeout, options) => {
      options?.signal?.addEventListener('abort', () => gate.resolve(requestCancelled(0)), { once: true });
      started.resolve();
      return gate.promise;
    });
    const invoker = new ToolInvoker({ cache, proxy, metrics: new MetricsCollector(), requestLog: () => false });
    const invoke = (signal: AbortSignal) => invoker.invoke({ serverId: 'svc', name: 'slow', kind: 'tool', method: 'tools/call',
      params: {}, via: 'rest', principal: { kind: 'system', id: 'test' }, signal });
    const first = new AbortController();
    const second = new AbortController();
    const a = invoke(first.signal);
    await started.promise;
    const b = invoke(second.signal);
    await vi.waitFor(() => expect(cache.snapshot().deduped).toBe(1));
    try {
      (leaving === 'first' ? first : second).abort();
      const left = await Promise.race([leaving === 'first' ? a : b, new Promise(resolve => setImmediate(() => resolve('pending')))]);
      expect(left).toMatchObject(cancelled.result);
      gate.resolve(ok('done'));
      expect(await (leaving === 'first' ? b : a)).toMatchObject(ok('done'));
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve(ok('done'));
      await Promise.all([a, b]);
    }
  });

  it.each(['resolve', 'reject'] as const)('discards an abandoned request that later %ss, even when replaced', async outcome => {
    const cache = new ToolCache(() => ({ rules: [{}] }));
    const abandoned = Promise.withResolvers<ProxyResponse>();
    const replacement = Promise.withResolvers<ProxyResponse>();
    const caller = new AbortController();
    const follower = new AbortController();
    const start = vi.fn((_signal?: AbortSignal) => abandoned.promise);
    const retry = vi.fn(() => replacement.promise);
    const a = cache.run(key, start, caller.signal);
    const b = cache.run(key, start, follower.signal);
    const upstream = start.mock.calls[0]?.[0];
    caller.abort();
    expect(upstream?.aborted).toBe(false);
    follower.abort();
    expect(upstream?.aborted).toBe(true);
    expect(await Promise.all([a, b])).toMatchObject([cancelled, cancelled]);
    const c = cache.run(key, retry);
    if (outcome === 'reject') abandoned.reject(new Error('abandoned'));
    else abandoned.resolve(ok('old'));
    await new Promise(resolve => setImmediate(resolve));
    expect(cache.snapshot().entries).toBe(0);
    const d = cache.run(key, retry);
    replacement.resolve(ok('new'));
    expect(await c).toMatchObject({ status: 'miss', result: ok('new') });
    expect(await d).toMatchObject({ status: 'shared', result: ok('new') });
    expect(await cache.run(key, retry)).toMatchObject({ status: 'hit', result: ok('new') });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('rejects all active callers on upstream failure and releases their listeners', async () => {
    const cache = new ToolCache(() => ({ rules: [{}] }));
    const caller = new AbortController();
    const failure = Promise.withResolvers<ProxyResponse>();
    const results = Promise.allSettled([cache.run(key, () => failure.promise, caller.signal), cache.run(key, () => failure.promise)]);
    failure.reject(new Error('unavailable'));
    expect(await results).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    expect((await cache.run(key, async () => ok('next'))).status).toBe('miss');
  });

  it.each([true, false])('forwards the caller signal directly when sharing is disabled (cache enabled %s)', async enabled => {
    const cache = new ToolCache(() => ({ enabled, rules: [{ dedupe: false }] }));
    const caller = new AbortController();
    const gate = Promise.withResolvers<ProxyResponse>();
    const fetch = vi.fn((_signal?: AbortSignal) => gate.promise);
    const call = cache.run(key, fetch, caller.signal);
    expect(fetch).toHaveBeenCalledWith(caller.signal);
    caller.abort();
    gate.resolve(ok('late'));
    await call;
    expect(cache.snapshot().entries).toBe(0);
  });

  it('honors an already-cancelled call before cache hits and dispatch', async () => {
    const cache = new ToolCache(() => ({ rules: [{}] }));
    const start = vi.fn(async () => ok('value'));
    await cache.run(key, start);
    expect(await cache.run(key, start, AbortSignal.abort())).toMatchObject(cancelled);
    expect(await cache.run({ ...key, tool: 'other' }, start, AbortSignal.abort())).toMatchObject(cancelled);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('shared upstream lifetime', () => {
  it('pins unfinished work across a reload and serves new calls from the new generation', async () => {
    const config = { config: { servers: [] }, servers: new Map(), plugins: [] };
    const generations = new Generations(config);
    const cache = new ToolCache(() => ({ rules: [{}] }));
    const proxy = new McpProxy();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<ProxyResponse>();
    vi.spyOn(proxy, 'callTool')
      .mockImplementationOnce(() => { started.resolve(); return gate.promise; })
      .mockResolvedValue(ok('new'));
    const invoker = new ToolInvoker({ cache, generations, proxy, metrics: new MetricsCollector(), requestLog: () => false });
    const invoke = (signal?: AbortSignal) => invoker.invoke({ serverId: 'svc', name: 'slow', kind: 'tool', method: 'tools/call',
      params: {}, via: 'rest', principal: { kind: 'system', id: 'test' }, signal });
    const first = new AbortController();
    const active = invoke(first.signal);
    await started.promise;
    generations.publish(config);
    try {
      expect(await invoke()).toMatchObject(ok('new'));
      first.abort();
      expect(await active).toMatchObject(cancelled.result);
      expect(generations.stats().alive).toBe(2);
    } finally {
      gate.resolve(ok('old'));
    }
    await vi.waitFor(() => expect(generations.stats().alive).toBe(1));
    expect((await invoke()).result).toBe('new');
    expect(proxy.callTool).toHaveBeenCalledTimes(2);
  });

  it('cancels a routed MCP request after the last HTTP stream disconnects', async () => {
    const remote = await startStreamableHttpServer();
    const gw = new Gateway({ host: '127.0.0.1', port: 0, logLevel: 'error',
      servers: ['svc', 'routed'].map(id => ({ id, name: id, transport: 'streamable-http', url: remote.url, timeout: 5000 })),
      routing: { splits: [{ name: 'split', server: 'svc', variants: [{ server: 'routed', weight: 1 }] }] },
      cache: { rules: [{ tools: ['slow'], dedupeOnly: true }] } });
    const release = Promise.withResolvers<void>();
    try {
      await gw.start();
      let calls = 0;
      let cancellations = 0;
      for (const server of remote.servers) {
        server.server.setRequestHandler(CallToolRequestSchema, async (_, extra) => {
          calls++;
          extra.signal.addEventListener('abort', () => { cancellations++; release.resolve(); }, { once: true });
          await release.promise;
          return { content: [] };
        });
      }
      const api = `http://127.0.0.1:${gw.address()!.port}/api/v1`;
      const stream = () => fetch(api + '/tools/stream', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ server: 'svc', tool: 'slow', arguments: {} }) });
      const first = await stream();
      await vi.waitFor(() => expect(calls).toBe(1));
      const second = await stream();
      await vi.waitFor(async () => expect(await (await fetch(api + '/cache')).json()).toMatchObject({ deduped: 1 }));
      await first.body!.cancel();
      await vi.waitFor(() => expect(gw.generations().pinned['1']).toBe(2));
      expect(cancellations).toBe(0);
      await second.body!.cancel();
      await vi.waitFor(() => expect(cancellations).toBe(1));
      expect(calls).toBe(1);
    } finally {
      release.resolve();
      await gw.stop();
      await remote.close();
    }
  });
});
