import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import type { Episode } from '../../api/types';
import { useUI } from '../../app/ui-store';
import { confirm } from '../../components/confirm';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import ScriptTab from './ScriptTab';

vi.mock('../../components/confirm', () => ({ confirm: vi.fn() }));
vi.mock('../../extensions/hostSlots', () => ({ useHostSlotMenu: () => ({ items: [] }) }));
vi.mock('./GenerateStage', () => ({ GenerateStage: () => null }));
vi.mock('./parts', () => ({
  CastEditor: () => null,
  DialogueEditor: () => null,
  PromptPreview: () => null,
}));

beforeEach(() => {
  useUI.setState({ inspectorOpen: false });
  vi.mocked(confirm).mockReset().mockResolvedValue(false);
});
afterEach(() => vi.unstubAllGlobals());

const synopsis = () => screen.getByLabelText(i18n.t('episode.synopsis'));
const title = () => screen.getByLabelText(i18n.t('classic.editor.title'));
const edit = (control: HTMLElement, value: string) =>
  fireEvent.change(control, { target: { value } });

function mount(respond: (body: unknown) => unknown) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  qc.setQueryData(keys.episode(episode.id), structuredClone(episode));
  const calls = mockFetch({
    'PATCH /api/episodes/ep_1': respond,
    'PATCH /api/episodes/ep_1/panels/p0': respond,
  });
  function Scene() {
    const { data: current } = useQuery<Episode>({
      queryKey: keys.episode(episode.id),
      enabled: false,
    });
    return (
      <>
        <Link to="/done">切换页面</Link>
        <Outlet context={{ series, episode: current }} />
      </>
    );
  }
  const router = createMemoryRouter(
    [
      { element: <Scene />, children: [{ path: '/', element: <ScriptTab /> }] },
      { path: '/done', element: <p>已离开</p> },
    ],
    { initialEntries: ['/?panel=p0'] },
  );
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText(i18n.t('episode.synopsis'), { selector: 'summary' }));
  return { qc, router, calls };
}

it('saves both drafts on navigation using the returned revision, then proceeds once', async () => {
  const { calls } = mount((body) => {
    const patch = body as { revision: number; synopsis?: string };
    return { ...episode, synopsis: patch.synopsis ?? '新梗概', revision: patch.revision + 1 };
  });
  edit(synopsis(), '新梗概');
  edit(title(), '新分镜');
  fireEvent.click(screen.getByText('切换页面'));
  expect(await screen.findByText('已离开')).toBeVisible();
  expect(calls.map((c) => c.body)).toEqual([
    { synopsis: '新梗概', revision: 3 },
    expect.objectContaining({
      changes: expect.objectContaining({ description: '新分镜' }),
      revision: 4,
    }),
  ]);
  expect(confirm).not.toHaveBeenCalled();
});

it('queues a lettering change behind an in-flight synopsis save and keeps later typing', async () => {
  let finish!: (saved: Episode) => void;
  const first = new Promise<Episode>((resolve) => {
    finish = resolve;
  });
  const { calls } = mount((body) => {
    const patch = body as { revision: number; synopsis?: string };
    return patch.revision === 3
      ? first
      : {
          ...episode,
          lettering_mode: 'local',
          synopsis: patch.synopsis ?? '第一次',
          revision: patch.revision + 1,
        };
  });
  edit(synopsis(), '第一次');
  fireEvent.keyDown(synopsis(), { key: 's', metaKey: true });
  await waitFor(() => expect(calls).toHaveLength(1));
  edit(screen.getByRole('combobox', { name: '整话排字方式' }), 'local');
  edit(synopsis(), '第二次');
  await act(async () => {});
  expect(calls).toHaveLength(1);
  await act(async () => finish({ ...episode, synopsis: '第一次', revision: 4 }));
  await waitFor(() => expect(calls).toHaveLength(3));
  expect(calls.map((c) => c.body)).toEqual([
    { synopsis: '第一次', revision: 3 },
    { lettering_mode: 'local', revision: 4 },
    { synopsis: '第二次', revision: 5 },
  ]);
  expect(synopsis()).toHaveValue('第二次');
});

it('blocks leaving after a failed save and does not adopt a conflicting remote revision', async () => {
  const { qc, router, calls } = mount(
    () => new Response(JSON.stringify({ detail: 'revision conflict' }), { status: 409 }),
  );
  edit(synopsis(), '请保留这一句');
  act(() => {
    qc.setQueryData(keys.episode(episode.id), { ...episode, synopsis: '远端梗概', revision: 4 });
  });
  fireEvent.click(screen.getByText('切换页面'));
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(router.state.location.pathname).toBe('/');
  expect(synopsis()).toHaveValue('请保留这一句');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls.map((call) => call.body)).toEqual(
    Array(2).fill({ synopsis: '请保留这一句', revision: 3 }),
  );
  expect(synopsis()).toHaveValue('请保留这一句');
  vi.mocked(confirm).mockResolvedValueOnce(true);
  fireEvent.click(screen.getByText('切换页面'));
  expect(await screen.findByText('已离开')).toBeVisible();
  expect(calls).toHaveLength(3);
});
