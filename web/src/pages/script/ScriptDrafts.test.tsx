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

function mount(respond: (body: unknown) => unknown, extra: Record<string, unknown> = {}) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  qc.setQueryData(keys.episode(episode.id), structuredClone(episode));
  const calls = mockFetch({
    'PATCH /api/episodes/ep_1': respond,
    'PATCH /api/episodes/ep_1/panels/p0': respond,
    ...extra,
  });
  function Scene() {
    const { data: current } = useQuery<Episode>({
      queryKey: keys.episode(episode.id),
      queryFn: async () => episode,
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

function conflictingDraft() {
  const remote = structuredClone(episode);
  remote.revision = 4;
  remote.panels[0].lighting = 'remote lighting';
  remote.panels[0].description = '窗口里的倒影';
  const conflict = () => Response.json({ detail: 'episode changed' }, { status: 409 });
  return { remote, conflict };
}

it('reviews both drafts after a conflict, then accepts a single merged episode', async () => {
  const { remote, conflict } = conflictingDraft();
  const saved = structuredClone(remote);
  saved.synopsis = '周末';
  saved.panels[0].description = '脚下的倒影';
  saved.revision = 5;
  const { qc, calls } = mount(conflict, {
    'GET /api/episodes/ep_1': remote,
    'PATCH /api/episodes/ep_1/draft': saved,
  });
  edit(synopsis(), '周末');
  edit(title(), '脚下的倒影');
  fireEvent.keyDown(title(), { key: 's', ctrlKey: true });
  fireEvent.click(await screen.findByRole('button', { name: '核对草稿' }));
  const mine = await screen.findByRole('radio', { name: '画面描述 · 我的草稿' });
  const save = screen.getByRole('button', { name: '保存所选内容' });
  expect(save).toBeDisabled();
  expect(screen.getByRole('radio', { name: '梗概 · 我的草稿' })).toBeChecked();
  expect(qc.getQueryData<Episode>(keys.episode(episode.id))?.revision).toBe(3);
  fireEvent.click(mine);
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(calls.map((c) => c.url)).toEqual([
    '/api/episodes/ep_1',
    '/api/episodes/ep_1',
    '/api/episodes/ep_1/draft',
  ]);
  expect(calls[2].body).toEqual({
    revision: 4,
    synopsis: '周末',
    panel_id: 'p0',
    changes: { description: '脚下的倒影' },
  });
  await waitFor(() => expect(title()).toHaveValue('脚下的倒影'));
  expect(qc.getQueryData(keys.episode(episode.id))).toEqual(saved);
  edit(title(), '继续写');
  fireEvent.keyDown(title(), { key: 's', ctrlKey: true });
  await waitFor(() =>
    expect(calls[3]?.body).toMatchObject({
      revision: 5,
      changes: { description: '继续写', lighting: 'remote lighting' },
    }),
  );
});

it('retains the draft on cancel and asks again when the reviewed version changes', async () => {
  const { remote, conflict } = conflictingDraft();
  const { calls } = mount(conflict, {
    'GET /api/episodes/ep_1': () => remote,
    'PATCH /api/episodes/ep_1/draft': () => {
      remote.revision = 5;
      remote.panels[0].description = '新的倒影';
      return conflict();
    },
  });
  edit(title(), '本地文字');
  fireEvent.keyDown(title(), { key: 's', ctrlKey: true });
  fireEvent.click(await screen.findByRole('button', { name: '核对草稿' }));
  await screen.findByText('窗口里的倒影');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(title()).toHaveValue('本地文字');
  fireEvent.click(screen.getByRole('button', { name: '核对草稿' }));
  fireEvent.click(await screen.findByRole('radio', { name: '画面描述 · 我的草稿' }));
  fireEvent.click(screen.getByRole('button', { name: '保存所选内容' }));
  expect(await screen.findByText('新的倒影')).toBeVisible();
  expect(screen.getByRole('button', { name: '保存所选内容' })).toBeDisabled();
  fireEvent.click(screen.getByRole('radio', { name: '画面描述 · 最新稿' }));
  fireEvent.click(screen.getByRole('button', { name: '采用最新稿' }));
  await waitFor(() => expect(title()).toHaveValue('新的倒影'));
  await waitFor(() => expect(title()).toHaveFocus());
  expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
});

it('keeps a remotely deleted panel available for copying, including on browser navigation', async () => {
  const { remote, conflict } = conflictingDraft();
  remote.panels.shift();
  const { qc, calls, router } = mount(conflict, { 'GET /api/episodes/ep_1': () => remote });
  edit(title(), '这段先留着');
  await act(async () => {
    qc.setQueryData(keys.episode(episode.id), remote);
  });
  await waitFor(() =>
    expect(
      screen.getByText(i18n.t('script.panelNo', { n: 1 }), { selector: '.sr-only' }),
    ).toBeInTheDocument(),
  );
  expect(title()).toHaveValue('这段先留着');
  fireEvent.keyDown(title(), { key: 's', ctrlKey: true });
  fireEvent.click(await screen.findByRole('button', { name: '核对草稿' }));
  expect(await screen.findByText('这段先留着')).toBeVisible();
  expect(screen.getByRole('radio', { name: '画面描述 · 我的草稿' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '复制草稿中的画面描述' })).toBeEnabled();
  await act(async () => {
    await router.navigate('/done');
  });
  expect(router.state.location.pathname).toBe('/');
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toBeVisible();
  fireEvent.click(screen.getByRole('radio', { name: '画面描述 · 放弃这一项' }));
  fireEvent.click(screen.getByRole('button', { name: '采用最新稿' }));
  await waitFor(() => expect(title()).toHaveValue(remote.panels[0].description));
  expect(calls.map((call) => call.method)).toEqual(['PATCH', 'GET', 'GET']);
});

it('rechecks an all-latest decision if a new version arrives between review and acceptance', async () => {
  const { remote, conflict } = conflictingDraft();
  const { calls } = mount(conflict, { 'GET /api/episodes/ep_1': () => remote });
  edit(title(), '手里的稿');
  fireEvent.keyDown(title(), { key: 's', ctrlKey: true });
  fireEvent.click(await screen.findByRole('button', { name: '核对草稿' }));
  fireEvent.click(await screen.findByRole('radio', { name: '画面描述 · 最新稿' }));
  remote.revision++;
  remote.panels[0].description = '远处的灯';
  fireEvent.click(screen.getByRole('button', { name: '采用最新稿' }));
  expect(await screen.findByText('远处的灯')).toBeVisible();
  expect(screen.getByRole('button', { name: '保存所选内容' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(title()).toHaveValue('手里的稿');
  expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
});
