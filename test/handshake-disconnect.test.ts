import { fileURLToPath } from 'node:url';
import { ErrorCode, ListPromptsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerSupervisor } from '../src/gateway/supervisor.js';
import { McpProxy, defaultChannelFactory } from '../src/proxy/index.js';
import { ServerRegistry } from '../src/registry/index.js';
import type { McpServerConfig } from '../src/utils/types.js';
import { startSseServer, startStreamableHttpServer, startWebSocketServer, type RemoteServer } from './fixtures/remote-servers.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url));
const stdio: McpServerConfig = { id: 'up', name: 'Upstream', transport: 'stdio', command: process.execPath, args: [fixture] };
let proxy: McpProxy;
let supervisor: ServerSupervisor | undefined;
let remote: RemoteServer | undefined;

afterEach(async () => {
  supervisor?.stop();
  await proxy?.disconnectAll();
  await remote?.close();
  supervisor = undefined;
  remote = undefined;
});

function beforePromptList(action: () => void | Promise<void>): McpProxy {
  return new McpProxy({
    channelFactory(config, options) {
      const channel = defaultChannelFactory(config, options);
      const send = channel.send.bind(channel);
      channel.send = async (message) => {
        if (message.method === 'prompts/list') await action();
        return send(message);
      };
      return channel;
    },
  });
}

describe('upstream availability during discovery', () => {
  it.each(['tools/list', 'prompts/list'])('retries a stdio exit during %s, then publishes the recovered session', async (method) => {
    proxy = new McpProxy();
    const registry = new ServerRegistry();
    registry.register(stdio);
    let attempts = 0;
    supervisor = new ServerSupervisor(proxy, registry, {
      reconnect: { initialDelayMs: 50, maxDelayMs: 50, maxAttempts: 1, jitter: 0 },
      prepare: async (config) => ++attempts === 1
        ? { ...config, env: { FEATURES: '1', EXIT_ON_METHOD: method } }
        : config,
    });
    const connected = vi.fn();
    proxy.on('connected', connected);

    expect(await supervisor.connect(stdio)).toBe(false);
    expect(registry.getHealth('up')?.status).toBe('reconnecting');
    expect(connected).not.toHaveBeenCalled();
    expect(registry.getTools('up')).toEqual([]);

    await vi.waitFor(() => expect(registry.getHealth('up')?.status).toBe('online'), { timeout: 5000 });
    expect(attempts).toBe(2);
    expect(connected).toHaveBeenCalledTimes(1);
    expect((await proxy.callTool('up', 'echo', {})).success).toBe(true);
  });

  it('rejects a dropped reload candidate while the installed session still serves calls', async () => {
    proxy = new McpProxy();
    await proxy.connect(stdio);
    const candidate = { ...stdio, env: { FEATURES: '1', EXIT_ON_METHOD: 'resources/list' } };
    await expect(proxy.prepare(candidate)).rejects.toThrow(/disconnected during handshake/);
    expect(proxy.sessionCount()).toBe(1);
    expect((await proxy.callTool('up', 'echo', {})).success).toBe(true);
  });

  it.each(['sse', 'websocket', 'streamable-http'] as const)('rejects %s loss during the last discovery request', async (transport) => {
    const start = { sse: startSseServer, websocket: startWebSocketServer, 'streamable-http': startStreamableHttpServer };
    const upstream = await start[transport]();
    remote = upstream;
    proxy = beforePromptList(async () => {
      if (transport === 'streamable-http') {
        // This POST receives a session-expired 404 before the deferred disconnect event.
        await upstream.dropSessions();
      } else {
        upstream.servers[0]!.server.setRequestHandler(ListPromptsRequestSchema, async () => {
          await upstream.dropSessions();
          return { prompts: [] };
        });
      }
    });
    const connected = vi.fn();
    proxy.on('connected', connected);
    const config = { id: 'up', name: 'Upstream', transport, url: upstream.url, timeout: 2000 };
    await expect(proxy.connect(config)).rejects.toThrow(transport === 'streamable-http' ? /expired|404/i : /disconnect/i);
    expect(connected).not.toHaveBeenCalled();
    expect(proxy.sessionCount()).toBe(0);
  });

  it('keeps the session usable when an optional list method is unsupported', async () => {
    const upstream = await startStreamableHttpServer();
    remote = upstream;
    proxy = beforePromptList(() => {
      upstream.servers[0]!.server.setRequestHandler(ListPromptsRequestSchema, () => {
        throw new McpError(ErrorCode.MethodNotFound, 'prompts/list unsupported');
      });
    });
    const tools = await proxy.connect({ id: 'up', name: 'HTTP', transport: 'streamable-http', url: upstream.url });
    expect(tools.map((tool) => tool.name)).toContain('echo');
    expect(proxy.getCatalog('up').prompts).toEqual([]);
    expect((await proxy.callTool('up', 'echo', { msg: 'ok' })).success).toBe(true);
  });

  it('preserves the scheduled retry when the connection drops as readiness is announced', async () => {
    proxy = new McpProxy();
    const registry = new ServerRegistry();
    registry.register(stdio);
    supervisor = new ServerSupervisor(proxy, registry, { reconnect: { initialDelayMs: 50, maxDelayMs: 50, jitter: 0 } });
    proxy.once('connected', () => { void proxy.recycle('up', 'test disconnect'); });

    expect(await supervisor.connect(stdio)).toBe(false);
    expect(registry.getHealth('up')?.status).toBe('reconnecting');
    await vi.waitFor(() => expect(registry.getHealth('up')?.status).toBe('online'), { timeout: 5000 });
    expect((await proxy.callTool('up', 'echo', {})).success).toBe(true);
  });

  it('reconnects the adopted config when the newly installed session drops before adoption', async () => {
    proxy = new McpProxy();
    const registry = new ServerRegistry();
    registry.register(stdio);
    supervisor = new ServerSupervisor(proxy, registry, { reconnect: { initialDelayMs: 50, maxDelayMs: 50, jitter: 0 } });
    const prepared = await supervisor.prepareSession(stdio);
    proxy.once('connected', () => { void proxy.recycle('up', 'test disconnect'); });
    await proxy.install(prepared);
    supervisor.adopt(stdio, prepared);

    expect(registry.getHealth('up')?.status).toBe('reconnecting');
    await vi.waitFor(() => expect(registry.getHealth('up')?.status).toBe('online'), { timeout: 5000 });
    expect((await proxy.callTool('up', 'echo', {})).success).toBe(true);
  });
});
