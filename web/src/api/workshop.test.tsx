import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAssemblyPreview, type AssembleVars, type AssemblyPreview } from './workshop';

const body: AssembleVars = {
  storyboard_id: 'story',
  preset_ids: ['preset'],
  title: 'Work',
  variables: { weather: '' },
};
const clients: QueryClient[] = [];

function report(title: string): AssemblyPreview {
  return {
    title,
    storyboard_id: 'story',
    preset_ids: ['preset'],
    profile_id: '',
    panels: [],
  };
}

function previewServer() {
  const requests: { request: Request; finish: (value: AssemblyPreview) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      // Deliberately accept late responses even when transport cancellation is ignored.
      return new Promise<Response>((resolve) => {
        requests.push({
          request,
          finish: (value) =>
            resolve(
              new Response(JSON.stringify(value), {
                headers: { 'Content-Type': 'application/json' },
              }),
            ),
        });
      });
    }),
  );
  return requests;
}

interface Props {
  body: AssembleVars;
  enabled?: boolean;
  kitId?: string;
}

function mount(initialProps: Props, staleTime = 0) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime, refetchOnWindowFocus: false },
    },
  });
  clients.push(client);
  return renderHook(
    ({ body, enabled = true, kitId }: Props) => useAssemblyPreview(body, enabled, kitId),
    {
      initialProps,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
}

async function advance(time: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(time);
  });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('refreshes a visible preview on save and ignores an older pending result', async () => {
  const requests = previewServer();
  const close = vi.fn();
  const channels: { name: string; onmessage?: (event: { data: string }) => void }[] = [];
  vi.stubGlobal(
    'BroadcastChannel',
    class {
      close = close;
      constructor(public name: string) {
        channels.push(this);
      }
    },
  );
  const view = mount({ body, kitId: 'kit-1' }, 10_000);
  await advance(250);
  expect(channels.map((c) => c.name)).toEqual(['mio.storyboard.story']);
  act(() => channels[0].onmessage?.({ data: 'saved' }));
  await advance(260);
  expect(requests[0].request.signal.aborted).toBe(true);
  expect(requests).toHaveLength(2);
  requests[1].finish(report('Updated'));
  await advance(5);
  requests[0].finish(report('Older'));
  await advance(5);
  expect(view.result.current.data?.title).toBe('Updated');
  view.unmount();
  expect(close).toHaveBeenCalledOnce();
});

it('checks the same request again when returning from another tab, even with a fresh preview', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  const requests = previewServer();
  const view = mount({ body, kitId: 'kit-1' }, 10_000);
  await advance(250);
  requests[0].finish(report('First'));
  await advance(5);
  expect(view.result.current.data?.title).toBe('First');
  try {
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await advance(260);
    expect(requests).toHaveLength(2);
    expect(await requests[1].request.json()).toEqual(await requests[0].request.json());
    requests[1].finish(report('Updated'));
    await advance(5);
    expect(view.result.current.data?.title).toBe('Updated');
  } finally {
    focusManager.setFocused(undefined);
  }
});

it.each([undefined, 'kit-1'])(
  'sends only the latest variables and title after a quiet 250ms window (kit=%s)',
  async (kitId) => {
    const requests = previewServer();
    const view = mount({ body, kitId });
    await advance(75);
    view.rerender({ body: { ...body, variables: { weather: 'r' } }, kitId });
    await advance(75);
    view.rerender({
      body: { ...body, title: 'Draft', variables: { weather: 'ra' } },
      kitId,
    });
    await advance(75);
    const latest = { ...body, title: 'Latest', variables: { weather: 'rain' } };
    view.rerender({ body: latest, kitId });
    expect(view.result.current.isPending).toBe(true);
    expect(view.result.current.isFetching).toBe(true);
    await advance(249);
    expect(requests).toHaveLength(0);
    await advance(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].request.method).toBe('POST');
    expect(new URL(requests[0].request.url).pathname).toBe(
      kitId ? '/api/creation-kits/kit-1/preview' : '/api/workshop/assemble/preview',
    );
    expect(await requests[0].request.json()).toEqual(
      kitId
        ? {
            episode_id: 'story',
            preset_ids: ['preset'],
            title: 'Latest',
            variables: { weather: 'rain' },
            idempotency_key: 'preview',
          }
        : latest,
    );
    requests[0].finish(report('Latest'));
    await advance(1);
    expect(view.result.current.data?.title).toBe('Latest');
    expect(view.result.current.isFetching).toBe(false);
    await advance(1_000);
    expect(requests).toHaveLength(1);
  },
);

it('cancels a waiting preview on unmount without sending a POST', async () => {
  const requests = previewServer();
  const view = mount({ body });
  await advance(249);
  view.unmount();
  await advance(1_000);
  expect(requests).toHaveLength(0);
});

it('aborts an in-flight preview and ignores its response after the newest result', async () => {
  const requests = previewServer();
  const view = mount({ body });
  await advance(250);
  expect(requests).toHaveLength(1);
  expect(requests[0].request.signal.aborted).toBe(false);
  view.rerender({ body: { ...body, title: 'Latest' } });
  expect(requests[0].request.signal.aborted).toBe(true);
  expect(view.result.current.isPending).toBe(true);
  expect(view.result.current.isFetching).toBe(true);
  await advance(250);
  expect(requests).toHaveLength(2);
  requests[1].finish(report('Latest'));
  await advance(1);
  expect(view.result.current.data?.title).toBe('Latest');
  requests[0].finish(report('Outdated'));
  await advance(1);
  expect(view.result.current.data?.title).toBe('Latest');
});

it('marks a changed body pending immediately while an older report is cached', async () => {
  const requests = previewServer();
  const view = mount({ body });
  await advance(250);
  requests[0].finish(report('Work'));
  await advance(1);
  expect(view.result.current.data?.title).toBe('Work');
  view.rerender({ body: { ...body, variables: { weather: 'rain' } } });
  expect(view.result.current.isPending).toBe(true);
  expect(view.result.current.isFetching).toBe(true);
  expect(view.result.current.data).toBeUndefined();
  await advance(249);
  expect(requests).toHaveLength(1);
});

it.each([{ body, enabled: false }, { body: { ...body, storyboard_id: '' } }])(
  'does not request a disabled or incomplete preview (%j)',
  async (props) => {
    const requests = previewServer();
    const view = mount(props);
    await advance(1_000);
    expect(requests).toHaveLength(0);
    expect(view.result.current.isFetching).toBe(false);
  },
);
