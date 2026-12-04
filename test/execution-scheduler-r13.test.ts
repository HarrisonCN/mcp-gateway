import { expect, it } from 'vitest';
import { ExecutionScheduler } from '../src/runtime/execution-scheduler.js';
import { parseSignedJson } from '../src/transport/bounded-json.js';

it('bounds accepted work in one tenant without preventing another tenant from running', async () => {
  const scheduler = new ExecutionScheduler();
  const controller = new AbortController();
  const deadline = performance.now() + 2000;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let active = 0;
  const admitted = Array.from({ length: 6 }, () => scheduler.run('tenant-a', deadline, controller.signal, async () => {
    active++;
    await barrier;
    return 'done';
  }));
  expect(await scheduler.run('tenant-a', deadline, controller.signal, async () => 'never')).toEqual({ admitted: false, reason: 'busy' });
  expect(await scheduler.run('tenant-b', deadline, controller.signal, async () => 'independent')).toEqual({ admitted: true, value: 'independent' });
  expect(active).toBe(4);
  controller.abort();
  expect(await admitted[4]).toEqual({ admitted: false, reason: 'expired' });
  expect(await admitted[5]).toEqual({ admitted: false, reason: 'expired' });
  // Cancelling the caller cannot make four still-running operations give up their slots.
  const next = new AbortController();
  let resumed = false;
  const queued = scheduler.run('tenant-a', deadline, next.signal, async () => { resumed = true; });
  await Promise.resolve();
  expect(resumed).toBe(false);
  release();
  expect(await queued).toMatchObject({ admitted: true });
  await Promise.all(admitted);
});

it('does not execute expired work', async () => {
  const scheduler = new ExecutionScheduler();
  expect(await scheduler.run('tenant', performance.now(), new AbortController().signal, async () => {
    throw new Error('must not dispatch');
  })).toEqual({ admitted: false, reason: 'expired' });
});

it('rejects ambiguous signed JSON fields while allowing identical names in separate scopes', () => {
  const bytes = (value: string) => Buffer.from(value);
  expect(parseSignedJson(bytes('{"first":{"id":"a"},"second":[{"id":"b"}]}')))
    .toEqual({ first: { id: 'a' }, second: [{ id: 'b' }] });
  expect(() => parseSignedJson(bytes('{"nested":{"id":"a","\\u0069d":"b"}}'))).toThrow('Duplicate');
  expect(() => parseSignedJson(bytes('{"nested":' + '['.repeat(21) + '0' + ']'.repeat(21) + '}'))).toThrow('nesting');
});
