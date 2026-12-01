import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { startHttpUpstream } from '../bench/lib/upstreams.mjs';
import { Federation } from '../src/gateway/federation.js';
import { Gateway } from '../src/gateway/index.js';
import { ToolInvoker } from '../src/gateway/invoker.js';
import { MetricsCollector } from '../src/monitor/index.js';
import { ERR_NOT_CONNECTED, McpProxy } from '../src/proxy/index.js';
import type { McpServerConfig } from '../src/utils/types.js';
import { startSseServer, startWebSocketServer } from './fixtures/remote-servers.js';

const fixture = fileURLToPath(new URL('./fixtures/ledger-mcp-server.mjs', import.meta.url));
const ledgerServer = { transport: 'stdio' as const, command: process.execPath, args: [fixture] };
const entries = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line).args) : [];
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function start(primary: Partial<McpServerConfig>, backupLedger: string) {
  const gateway = new Gateway({
    port: 0, host: '127.0.0.1', logLevel: 'error', monitor: { requestLog: false },
    servers: [{ id: 'svc', name: 'Svc', ...ledgerServer, ...primary, timeout: 5000,
      reconnect: { enabled: false }, loadBalancing: { strategy: 'failover' },
      replicas: [{ ...ledgerServer, env: { LEDGER: backupLedger } }] }],
  });
  cleanup.push(() => gateway.stop());
  await gateway.start();
  return (ms: number) => fetch(`http://127.0.0.1:${gateway.address()!.port}/api/v1/tools/call`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ server: 'svc', tool: 'slow', arguments: { ms } }),
  });
}

function ledgers() {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-failover-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { primary: join(dir, 'primary'), backup: join(dir, 'backup') };
}

function invokeSlow(inv: ToolInvoker) {
  return inv.invoke({ serverId: 'svc', name: 'slow', kind: 'tool', method: 'tools/call', params: {}, via: 'rest', principal: { kind: 'system', id: 'system:test' } });
}

describe('tool delivery during failover', () => {
  it.each(['stdio', 'sse', 'websocket', 'streamable-http'] as const)('does not repeat a tool recorded before a %s reply is lost', async (transport) => {
    const files = ledgers();
    let config: Partial<McpServerConfig>;
    let arm = () => {};
    let count: () => number;
    if (transport === 'stdio') {
      config = { env: { LEDGER: files.primary, EXIT_AFTER_RECORD: 'slow' } };
      count = () => entries(files.primary).length;
    } else if (transport === 'streamable-http') {
      const http = await startHttpUpstream();
      cleanup.push(() => http.close());
      config = { transport, url: http.url };
      arm = () => http.setMode('drop-reply');
      count = () => http.stats().calls;
    } else {
      const remote = await (transport === 'sse' ? startSseServer() : startWebSocketServer());
      cleanup.push(() => remote.close());
      config = { transport, url: remote.url };
      let executions = 0;
      count = () => executions;
      arm = () => remote.servers[0]!.server.setRequestHandler(CallToolRequestSchema, async () => {
        executions++;
        await remote.dropSessions();
        return { content: [] };
      });
    }
    const call = await start(config, files.backup);
    arm();
    const first = await call(1);
    expect({ primary: count(), backup: entries(files.backup) }).toEqual({ primary: 1, backup: [] });
    expect(first.ok).toBe(false);
    expect((await call(2)).ok).toBe(true);
    expect(entries(files.backup)).toEqual([{ ms: 2 }]);
  });

  it('uses the replica once when the primary explicitly rejects an expired HTTP session', async () => {
    const files = ledgers();
    const http = await startHttpUpstream();
    cleanup.push(() => http.close());
    const call = await start({ transport: 'streamable-http', url: http.url }, files.backup);
    http.forgetSessions();
    expect((await call(1)).ok).toBe(true);
    expect(http.stats().calls).toBe(0);
    expect(entries(files.backup)).toEqual([{ ms: 1 }]);
  });

  it('keeps a local tool on the executing node when a healthy federation peer is available', async () => {
    const files = ledgers();
    const proxy = new McpProxy();
    cleanup.push(() => proxy.disconnectAll());
    await proxy.connect({ id: 'svc', name: 'Svc', ...ledgerServer, env: { LEDGER: files.primary, EXIT_AFTER_RECORD: 'slow' } });
    const federation = new Federation({
      version: 'test', localServers: () => [],
      config: () => ({ gatewayId: 'local', sharedSecret: 'test-only-federation-secret', failover: {}, peers: [{ id: 'remote', url: 'https://remote.invalid' }] }),
      fetch: async (_url, opts) => opts?.method === 'GET'
        ? Response.json({ servers: [{ id: 'svc', status: 'online', tools: ['slow'] }] })
        : Response.json({ result: 'remote' }),
    });
    await federation.sync();
    const inv = new ToolInvoker({ proxy, metrics: new MetricsCollector(), federation, requestLog: () => false });
    expect((await invokeSlow(inv)).success).toBe(false);
    expect(entries(files.primary)).toHaveLength(1);
    expect(federation.peer('remote')?.forwarded).toBe(0);
    expect((await invokeSlow(inv)).result).toBe('remote');
  });

  it.each(['lost response', 'truncated body', 'connection refused'])('routes forwarded tools according to delivery after a %s', async (mode) => {
    const calls: string[] = [];
    const peers = ['first', 'second'].map((id, priority) => ({ id, priority, url: `https://${id}.invalid` }));
    const federation = new Federation({
      version: 'test', localServers: () => [],
      config: () => ({ gatewayId: 'local', sharedSecret: 'test-only-federation-secret', failover: { servers: ['svc'] }, peers }),
      fetch: async (url, opts) => {
        const id = new URL(String(url)).hostname.split('.')[0]!;
        if (opts?.method === 'GET') return Response.json({ servers: [{ id: 'svc', status: 'online', tools: ['slow'] }] });
        expect(opts?.redirect).toBe('error');
        if (id === 'first' && mode === 'connection refused') {
          const cause = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED', syscall: 'connect' });
          throw new TypeError('fetch failed', { cause });
        }
        calls.push(id);
        if (id === 'second') return Response.json({ result: 'ok' });
        if (mode === 'truncated body') return new Response('{"result":');
        throw new Error('reply lost');
      },
    });
    await federation.sync();
    const inv = new ToolInvoker({ proxy: new McpProxy(), metrics: new MetricsCollector(), federation, requestLog: () => false });
    if (mode === 'connection refused') {
      expect((await invokeSlow(inv)).result).toBe('ok');
      expect(calls).toEqual(['second']);
      return;
    }
    expect(await invokeSlow(inv)).toMatchObject({ success: false, error: { code: ERR_NOT_CONNECTED } });
    expect(calls).toEqual(['first']);
    expect((await invokeSlow(inv)).result).toBe('ok');
    expect(calls).toEqual(['first', 'second']);
  });
});
