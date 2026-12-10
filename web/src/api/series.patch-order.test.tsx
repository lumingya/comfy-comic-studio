import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import BibleTab from '../pages/bible/BibleTab';
import { series } from '../test/fixtures';
import { mockFetch } from '../test/utils';
import { keys } from './keys';
import { usePatchSeries, useSeries, type SeriesChanges } from './series';

const clients: QueryClient[] = [];
const routers: ReturnType<typeof createMemoryRouter>[] = [];
afterEach(() => {
  cleanup();
  routers.splice(0).forEach((router) => router.dispose());
  clients.splice(0).forEach((client) => client.clear());
  vi.unstubAllGlobals();
});

it('keeps the saved Bible after an older PATCH response and never resubmits its old character name', async () => {
  // Series wire responses carry a server-assigned monotonic commit revision.
  let stored = { ...structuredClone(series), revision: 0, updated_at: '2026-12-10T00:00:00Z' };
  let release!: () => void;
  let header!: ReturnType<typeof usePatchSeries>;
  let writes = 0;
  const calls = mockFetch({
    [`GET /api/series/${stored.id}`]: () => stored,
    [`PATCH /api/series/${stored.id}`]: (body: unknown) => {
      const changes = body as SeriesChanges;
      // Apply in request order, like the API's field assignment, but delay only
      // delivery of the first committed snapshot to the real API client.
      stored = {
        ...stored,
        ...changes,
        revision: stored.revision + 1,
        updated_at: `2026-12-10T00:00:0${++writes}Z`,
      };
      const snapshot = structuredClone(stored);
      if (changes.title)
        return new Promise((resolve) => {
          release = () => resolve(snapshot);
        });
      return snapshot;
    },
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(keys.series(stored.id), stored);
  function Parent() {
    const read = useSeries(stored.id);
    header = usePatchSeries(stored.id);
    return <Outlet context={{ series: read.data }} />;
  }
  const router = createMemoryRouter([
    { path: '/', element: <Parent />, children: [{ index: true, element: <BibleTab /> }] },
  ]);
  routers.push(router);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  let pending!: Promise<unknown>;
  act(() => {
    pending = header.mutateAsync({ title: 'Renamed header' });
  });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const name = screen.getByLabelText(i18n.t('common.name'));
  fireEvent.change(name, { target: { value: 'SAVED NEW CHARACTER' } });
  fireEvent.keyDown(name, { key: 's', ctrlKey: true });
  await waitFor(() => expect(stored.bible.characters[0].name).toBe('SAVED NEW CHARACTER'));
  await waitFor(() =>
    expect(document.querySelector('.save-state')).toHaveTextContent(i18n.t('common.saved')),
  );
  await act(async () => {
    release();
    await pending;
  });
  // Wait for the mutation observer's scheduled React notification rather than
  // inspecting the DOM synchronously before QueryClient delivers the old snapshot.
  await waitFor(() => expect(header.isSuccess).toBe(true));
  expect.soft(screen.getByLabelText(i18n.t('common.name'))).toHaveValue('SAVED NEW CHARACTER');

  const age = screen.getByLabelText(i18n.t('bible.age'));
  fireEvent.change(age, { target: { value: '50' } });
  fireEvent.keyDown(age, { key: 's', ctrlKey: true });
  await waitFor(() => expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(3));
  await waitFor(() =>
    expect(document.querySelector('.save-state')).toHaveTextContent(i18n.t('common.saved')),
  );
  expect(calls.filter((call) => call.method === 'PATCH')[2].body).toMatchObject({
    bible: { characters: [{ id: 'char_a', name: 'SAVED NEW CHARACTER', age: 50 }] },
  });
});
