import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { episodeQuery, useEpisode, usePatchPanel } from './series';
import { keys } from './keys';
import { api } from './client';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([false, true])('protects saved episodes from late GET (prefetch=%s)', async (prefetch) => {
  const old = { id: 'ep', series_id: 'series', revision: 1, panels: [] };
  const saved = { ...old, revision: 2 };
  const fresh = { ...old, revision: 3 };
  const reads: { signal: AbortSignal; resolve: (value: typeof old) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((request: Request) => {
      if (request.method === 'PATCH') return Promise.resolve(Response.json(saved));
      return new Promise<Response>((resolve) =>
        reads.push({ signal: request.signal, resolve: (value) => resolve(Response.json(value)) }),
      );
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(keys.episode('ep'), old);
  if (prefetch) void client.prefetchQuery(episodeQuery('ep'));
  const { result } = renderHook(() => ({ read: useEpisode('ep'), write: usePatchPanel('ep') }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => {
    await result.current.write.mutateAsync({ panelId: 'p', changes: {} });
  });
  expect(client.getQueryData(keys.episode('ep'))).toEqual(saved);
  await act(async () => {
    reads[0].resolve(old);
  });
  expect(client.getQueryData(keys.episode('ep'))).toEqual(saved);
  expect(reads[0].signal.aborted).toBe(true);
  let refresh: Promise<unknown>;
  act(() => {
    refresh = result.current.read.refetch();
  });
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => {
    reads[1].resolve(fresh);
    await refresh;
  });
  expect(client.getQueryData(keys.episode('ep'))).toEqual(fresh);
  client.clear();
});
it('preserves success ordering when two writes cancel the same in-flight GET', async () => {
  const old = { id: 'ep', series_id: 'series', revision: 1, panels: [] };
  const patches: ((value: unknown) => void)[] = [];
  let getSignal: AbortSignal | undefined;
  vi.spyOn(api, 'PATCH').mockImplementation(
    () =>
      new Promise((resolve) => {
        patches.push((value) => resolve({ data: value, response: new Response() } as never));
      }),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn((request: Request) => {
      if (request.method === 'PATCH')
        return new Promise<Response>((resolve) => {
          patches.push((value) => resolve(Response.json(value)));
        });
      getSignal = request.signal;
      return new Promise<Response>(() => {});
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(keys.episode('ep'), old);
  void client.prefetchQuery(episodeQuery('ep'));
  const { result } = renderHook(() => usePatchPanel('ep'), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  let first: Promise<unknown>;
  let second: Promise<unknown>;
  act(() => {
    first = result.current.mutateAsync({ panelId: 'p1', changes: {} });
    second = result.current.mutateAsync({ panelId: 'p2', changes: {} });
  });
  await waitFor(() => expect(patches).toHaveLength(2));
  await act(async () => {
    patches[0]({ ...old, revision: 2 });
    await Promise.resolve();
    patches[1]({ ...old, revision: 3 });
    await Promise.all([first, second]);
  });
  const revision = client.getQueryData<typeof old>(keys.episode('ep'))?.revision;
  expect(getSignal?.aborted).toBe(true);
  client.clear();
  expect(revision).toBe(3);
});

it('keeps useful cached data and an in-flight refresh after a failed mutation', async () => {
  const old = { id: 'ep', series_id: 'series', revision: 1, panels: [] };
  const fresh = { ...old, revision: 2 };
  let finish!: (response: Response) => void;
  let signal!: AbortSignal;
  vi.stubGlobal(
    'fetch',
    vi.fn((request: Request) => {
      if (request.method === 'PATCH')
        return Promise.resolve(Response.json({ detail: 'conflict' }, { status: 409 }));
      signal = request.signal;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(keys.episode('ep'), old);
  const { result } = renderHook(() => ({ read: useEpisode('ep'), write: usePatchPanel('ep') }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => {
    await expect(result.current.write.mutateAsync({ panelId: 'p', changes: {} })).rejects.toThrow();
  });
  expect(client.getQueryData(keys.episode('ep'))).toEqual(old);
  expect(signal.aborted).toBe(false);
  await act(async () => {
    finish(Response.json(fresh));
  });
  await waitFor(() => expect(result.current.read.data).toEqual(fresh));
  client.clear();
});
