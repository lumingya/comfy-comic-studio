import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePatchPanel, useSeries, usePatchSeries } from './series';
import { keys } from './keys';

const clients: QueryClient[] = [];
function client() {
  const q = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
  });
  clients.push(q);
  return q;
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
afterEach(() => {
  cleanup();
  clients.forEach((q) => q.clear());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('preserves the newest episode revision when mutation responses arrive out of order', async () => {
  const old = { id: 'ep', series_id: 'series', revision: 1, panels: [] };
  const writes: ReturnType<typeof deferred<Response>>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      const d = deferred<Response>();
      writes.push(d);
      return d.promise;
    }),
  );
  const q = client();
  q.setQueryData(keys.episode('ep'), old);
  const { result } = renderHook(() => usePatchPanel('ep'), {
    wrapper: ({ children }) => <QueryClientProvider client={q}>{children}</QueryClientProvider>,
  });
  let a!: Promise<unknown>, b!: Promise<unknown>;
  act(() => {
    a = result.current.mutateAsync({ panelId: 'p1', changes: { description: 'a' } });
    b = result.current.mutateAsync({ panelId: 'p2', changes: { description: 'b' } });
  });
  await waitFor(() => expect(writes).toHaveLength(2));
  await act(async () => {
    writes[1].resolve(Response.json({ ...old, revision: 3 }));
    await b;
  });
  expect(q.getQueryData<any>(keys.episode('ep')).revision).toBe(3);
  await act(async () => {
    writes[0].resolve(Response.json({ ...old, revision: 2 }));
    await a;
  });
  expect(q.getQueryData<any>(keys.episode('ep')).revision).toBe(3);
});

it('preserves a successful series PATCH when an older GET arrives late', async () => {
  const old = { id: 's', title: 'old', updated_at: '1', bible: { characters: [] }, variables: {} };
  const saved = { ...old, title: 'new', updated_at: '2' };
  const get = deferred<Response>();
  let signal!: AbortSignal;
  vi.stubGlobal(
    'fetch',
    vi.fn((request: Request) => {
      if (request.method === 'PATCH') return Promise.resolve(Response.json(saved));
      signal = request.signal;
      return get.promise;
    }),
  );
  const q = client();
  q.setQueryData(keys.series('s'), old);
  const { result } = renderHook(() => ({ read: useSeries('s'), write: usePatchSeries('s') }), {
    wrapper: ({ children }) => <QueryClientProvider client={q}>{children}</QueryClientProvider>,
  });
  await waitFor(() => expect(signal).toBeDefined());
  await act(async () => {
    await result.current.write.mutateAsync({ title: 'new' });
  });
  expect(q.getQueryData(keys.series('s'))).toEqual(saved);
  await act(async () => {
    get.resolve(Response.json(old));
  });
  await waitFor(() => expect(q.isFetching({ queryKey: keys.series('s') })).toBe(0));
  expect(q.getQueryData(keys.series('s'))).toEqual(saved);
  expect(result.current.read.data).toEqual(saved);
});
