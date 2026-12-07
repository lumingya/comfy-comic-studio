import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch } from '../test/utils';
import { api, raw } from './client';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function busy(retryable = true) {
  return new Response(
    JSON.stringify({
      detail: 'extension catalog is changing; retry after activation finishes',
      kind: 'conflict',
    }),
    { status: 409, headers: retryable ? { 'Retry-After': '1' } : {} },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('extension lifecycle reads', () => {
  it.each([
    ['POST', '/api/extensions/demo/enable'],
    ['POST', '/api/extensions/demo/disable'],
    ['DELETE', '/api/extensions/demo'],
    ['POST', '/api/extensions'],
    ['POST', '/api/extensions/folder'],
    ['POST', '/api/extension-market/demo/install'],
  ])('queues catalog reads during %s %s while ordinary reads continue', async (method, path) => {
    const activation = deferred<Response>();
    let changing = true;
    const read = () => (changing ? busy() : { items: [] });
    const calls = mockFetch({
      [`${method} ${path}`]: () => activation.promise,
      'GET /api/extension-market': read,
      'GET /api/extensions': read,
      'GET /api/settings': {},
      'GET /api/instances': {},
    });
    const action = raw(path, { method });
    const reads = Promise.allSettled([
      raw('/api/extension-market'),
      raw('/api/extensions'),
      api.GET('/api/settings'),
      api.GET('/api/instances'),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const prematureReads = calls.filter((call) => call.method === 'GET');
    changing = false;
    activation.resolve(new Response('{}'));
    await action;
    const results = await reads;
    expect(prematureReads).toHaveLength(2);
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(1);
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(4);
  });

  it('releases queued reads even if activation fails at the network boundary', async () => {
    const activation = deferred<Response>();
    const calls = mockFetch({
      'POST /api/extensions/demo/enable': () => activation.promise,
      'GET /api/extensions': {},
    });
    const action = raw('/api/extensions/demo/enable', { method: 'POST' }).catch((e) => e);
    const read = raw('/api/extensions');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const prematureReads = calls.filter((call) => call.method === 'GET');
    activation.reject(new TypeError('connection lost'));
    expect(await action).toBeInstanceOf(TypeError);
    expect((await read).status).toBe(200);
    expect(prematureReads).toEqual([]);
  });

  it('waits for every concurrent lifecycle request before releasing reads', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const calls = mockFetch({
      'POST /api/extensions/first/enable': () => first.promise,
      'POST /api/extensions/second/enable': () => second.promise,
      'GET /api/extensions': {},
    });
    const a = raw('/api/extensions/first/enable', { method: 'POST' });
    const b = raw('/api/extensions/second/enable', { method: 'POST' });
    const read = raw('/api/extensions');
    first.resolve(new Response('{}'));
    await a;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const prematureReads = calls.filter((call) => call.method === 'GET');
    second.resolve(new Response('{}'));
    await b;
    expect((await read).status).toBe(200);
    expect(prematureReads).toEqual([]);
  });

  it('can abort a queued read without waiting for activation to finish', async () => {
    const activation = deferred<Response>();
    const calls = mockFetch({
      'POST /api/extensions/demo/enable': () => activation.promise,
      'GET /api/extensions': {},
    });
    const action = raw('/api/extensions/demo/enable', { method: 'POST' });
    const controller = new AbortController();
    const read = raw('/api/extensions', { signal: controller.signal }).catch((e) => e);
    controller.abort();
    const error = await read;
    activation.resolve(new Response('{}'));
    await action;
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(calls.filter((call) => call.method === 'GET')).toEqual([]);
  });

  it('recovers an in-flight GET that overlaps activation', async () => {
    const response = deferred<Response>();
    const activation = deferred<Response>();
    let reads = 0;
    const calls = mockFetch({
      'GET /api/settings': () => (++reads === 1 ? response.promise : {}),
      'POST /api/extensions/demo/enable': () => activation.promise,
    });
    const read = raw('/api/settings');
    await vi.waitFor(() => expect(reads).toBe(1));
    const action = raw('/api/extensions/demo/enable', { method: 'POST' });
    response.resolve(busy());
    // Attach rejection handling immediately so this also runs safely against the broken client.
    const result = read.catch((e) => e);
    activation.resolve(new Response('{}'));
    await action;
    expect((await result).status).toBe(200);
    expect(reads).toBe(2);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  });

  it('honors a retryable read conflict from another tab with a bounded delay', async () => {
    vi.useFakeTimers();
    let reads = 0;
    mockFetch({ 'GET /api/settings': () => (++reads < 3 ? busy() : {}) });
    const result = raw('/api/settings').catch((e) => e);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await result).status).toBe(200);
    expect(reads).toBe(3);
  });

  it('stops retrying when the catalog remains busy', async () => {
    vi.useFakeTimers();
    const calls = mockFetch({ 'GET /api/settings': () => busy() });
    const result = raw('/api/settings').catch((e) => e);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ status: 409, kind: 'conflict' });
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThanOrEqual(31);
  });

  it('does not starve reads forever if a lifecycle request never finishes', async () => {
    vi.useFakeTimers();
    const activation = deferred<Response>();
    const calls = mockFetch({
      'POST /api/extensions/demo/enable': () => activation.promise,
      'GET /api/extensions': () => busy(),
    });
    const action = raw('/api/extensions/demo/enable', { method: 'POST' });
    const result = raw('/api/extensions').catch((e) => e);
    await vi.runAllTimersAsync();
    const error = await result;
    activation.resolve(new Response('{}'));
    await action;
    expect(error).toMatchObject({ status: 409 });
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
  });

  it('cancels the retry delay immediately when the caller aborts', async () => {
    vi.useFakeTimers();
    const calls = mockFetch({ 'GET /api/settings': () => busy() });
    const controller = new AbortController();
    const result = raw('/api/settings', { signal: controller.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await result).toMatchObject({ name: 'AbortError' });
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(1);
  });

  it('does not retry ordinary conflicts or any mutation', async () => {
    const calls = mockFetch({
      'GET /api/settings': () => busy(false),
      'POST /api/series': () => busy(),
    });
    await expect(raw('/api/settings')).rejects.toMatchObject({ status: 409 });
    await expect(raw('/api/series', { method: 'POST' })).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(2);
  });
});
