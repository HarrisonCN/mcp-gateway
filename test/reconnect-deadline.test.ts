import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyFailure, RESEND_WAIT_MS, ToolInvoker } from '../src/gateway/invoker.js';
import { MetricsCollector } from '../src/monitor/index.js';
import { ERR_CANCELLED, ERR_NOT_CONNECTED, ERR_TIMEOUT, markTransportFailure, McpProxy } from '../src/proxy/index.js';

const disconnected = (unsent: boolean) => markTransportFailure({
  success: false, durationMs: 0, error: { code: ERR_NOT_CONNECTED, message: 'Session lost' },
}, 'not-connected', unsent ? 'session-expired' : 'unknown');

function setup(timeout = 1000) {
  const proxy = new McpProxy();
  const send = vi.spyOn(proxy, 'callTool').mockResolvedValueOnce(disconnected(true))
    .mockResolvedValue({ success: true, result: 'done', durationMs: 0 });
  const wait = vi.spyOn(proxy, 'waitReconnected');
  const invoker = new ToolInvoker({
    proxy,
    metrics: new MetricsCollector(),
    requestLog: () => false,
    serverConfig: () => ({ id: 'svc', name: 'Svc', transport: 'streamable-http', timeout }),
  });
  const call = (timeoutMs?: number, signal?: AbortSignal) => invoker.invoke({
    serverId: 'svc', name: 'write', kind: 'tool', method: 'tools/call', params: {}, via: 'rest',
    principal: { kind: 'system', id: 'system:test' }, timeoutMs, signal,
  });
  return { proxy, send, wait, call };
}

describe('expired upstream session', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each([undefined, 100])('spends only the remaining timeout on a resend (override %s)', async (override) => {
    const { send, wait, call } = setup();
    const timeout = override ?? 1000;
    send.mockReset().mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 20);
      return disconnected(true);
    }).mockResolvedValue({ success: true, result: 'done', durationMs: 0 });
    wait.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 40);
      return true;
    });
    expect((await call(override)).success).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls[0]![2]).toBe(timeout - 20);
    expect(send.mock.calls[1]![3]).toBe(timeout - 60);
  });

  it('does not resend when a reconnect arrives at the deadline', async () => {
    const { send, wait, call } = setup();
    wait.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 100);
      return true;
    });
    const result = await call(100);
    expect(result.error?.code).toBe(ERR_TIMEOUT);
    expect(classifyFailure(result)).toBe('timeout');
    expect(result.durationMs).toBe(100);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('releases the reconnect listener as soon as the caller cancels', async () => {
    const { proxy, send, call } = setup();
    const controller = new AbortController();
    const result = call(1000, controller.signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(proxy.listenerCount('connected')).toBe(1);
    controller.abort();
    expect(proxy.listenerCount('connected')).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect((await result).error?.code).toBe(ERR_CANCELLED);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([[100, ERR_TIMEOUT], [RESEND_WAIT_MS + 1000, ERR_NOT_CONNECTED]])(
    'distinguishes the request deadline from the reconnect wait cap (%i ms)', async (timeout, code) => {
      const { proxy, send, call } = setup();
      const controller = new AbortController();
      const pending = call(timeout, controller.signal);
      const elapsed = Math.min(timeout, RESEND_WAIT_MS);
      await vi.advanceTimersByTimeAsync(elapsed);
      const result = await pending;
      expect(result.error?.code).toBe(code);
      expect(result.durationMs).toBe(elapsed);
      expect(proxy.listenerCount('connected')).toBe(0);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('never waits or resends when delivery was uncertain', async () => {
    const { send, wait, call } = setup();
    send.mockReset().mockResolvedValue(disconnected(false));
    expect((await call()).error?.code).toBe(ERR_NOT_CONNECTED);
    expect(send).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});
