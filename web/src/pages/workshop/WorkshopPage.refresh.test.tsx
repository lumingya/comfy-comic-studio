import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import { workshopKey } from '../../api/workshop';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import { StoryBody, StoryTab, TaskDetail } from './WorkshopPage';

const clients: QueryClient[] = [];
const routers: ReturnType<typeof createMemoryRouter>[] = [];
afterEach(() => {
  cleanup();
  routers.splice(0).forEach((router) => router.dispose());
  clients.splice(0).forEach((client) => client.clear());
  vi.unstubAllGlobals();
});

it.each(['script', 'board'])('returns to the edited chapter from task %s', async (tab) => {
  const second = { ...episode, id: 'ep_2', order: 1, title: '第二话' };
  mockFetch({});
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(keys.episode(second.id), second);
  client.setQueryData(keys.series(series.id), series);
  const router = createMemoryRouter(
    [
      { path: '/workshop/assembly/:episodeId/:tab', element: <TaskDetail /> },
      { path: '/gallery/:seriesId', element: <div>画册</div> },
    ],
    { initialEntries: [`/workshop/assembly/${second.id}/${tab}`] },
  );
  routers.push(router);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: '查看画册' }));
  expect(router.state.location).toMatchObject({ pathname: '/gallery/ser_1', search: '?ep=ep_2' });
});

it('retains a frame draft when a background read and its cleanup save fail, then recovers', async () => {
  const ws = { ...structuredClone(series), id: 'ws', kind: 'workshop' };
  const ep = { ...structuredClone(episode), series_id: ws.id };
  let offline = false;
  const unavailable = () => Response.json({ detail: 'temporary outage' }, { status: 503 });
  const calls = mockFetch({
    'GET /api/workshop': ws,
    'GET /api/creation-kits': [],
    'GET /api/series/ws/episodes': {
      items: [{ id: ep.id, title: ep.title, panel_count: ep.panels.length }],
      total: 1,
    },
    [`GET /api/episodes/${ep.id}`]: () => (offline ? unavailable() : ep),
    [`PATCH /api/episodes/${ep.id}/panels/p0`]: unavailable,
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(workshopKey, ws);
  client.setQueryData(keys.episode(ep.id), ep);
  const router = createMemoryRouter(
    [
      {
        path: '/workshop/story/:episodeId',
        element: <StoryTab />,
        children: [{ index: true, element: <StoryBody /> }],
      },
    ],
    { initialEntries: [`/workshop/story/${ep.id}`] },
  );
  routers.push(router);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const field = await screen.findByRole('textbox', { name: '分幕名称' });
  fireEvent.change(field, { target: { value: 'UNSAVED LOCAL FRAME' } });
  expect(field).toHaveValue('UNSAVED LOCAL FRAME');

  offline = true;
  await act(async () => {
    await client.refetchQueries({ queryKey: keys.episode(ep.id), exact: true });
  });
  await waitFor(() => expect(client.getQueryState(keys.episode(ep.id))?.status).toBe('error'));
  // A retained editor can attempt the same failing save on blur. The current error
  // branch instead unmounts FramePage and triggers its cleanup save automatically.
  const retained = screen.queryByRole('textbox', { name: '分幕名称' });
  if (retained) fireEvent.blur(retained);
  await waitFor(() => expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1));
  expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
    changes: { description: 'UNSAVED LOCAL FRAME' },
    revision: ep.revision,
  });
  expect(client.getQueryData(keys.episode(ep.id))).toEqual(ep);

  offline = false;
  await act(async () => {
    await client.refetchQueries({ queryKey: keys.episode(ep.id), exact: true });
  });
  expect(await screen.findByRole('textbox', { name: '分幕名称' })).toHaveValue(
    'UNSAVED LOCAL FRAME',
  );
});
