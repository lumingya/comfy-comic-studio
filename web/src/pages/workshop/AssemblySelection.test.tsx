import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmHost } from '../../components/confirm';
import { series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import AssemblyTab from './AssemblyTab';
import { productionEpisode, renderItem, renderJob } from './productionFixtures.testdata';
import { failureSummary, pageProgress } from './taskProgress';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('mio.unconfirmed-renders.v1');
});

function mount(extraTitles: string[] = []) {
  const albums = ['海岸来信', '雨后', '小镇日记', '春日列车', ...extraTitles].map((title, i) => ({
    ...series,
    id: 's' + i,
    title,
    status: 'draft',
    episode_count: 1,
    panel_count: 2,
    adopted_count: 0,
  }));
  const episodes = albums.map((album, i) => ({
    ...productionEpisode([], false),
    id: 'ep' + i,
    series_id: album.id,
  }));
  episodes[0].panels[0].has_candidate = true;
  const queue = { order: albums.map((a) => a.id), lane: [], notices: {}, concurrency: 3 };
  const calls = mockFetch({
    'GET /api/series': albums,
    'GET /api/workshop/production': episodes,
    'GET /api/workshop/queue': queue,
    'GET /api/profiles': [],
    'GET /api/settings': {},
    'POST /api/workshop/queue/start': queue,
    'POST /api/episodes/ep0/render-missing': { job_id: null, panel_ids: [] },
    'POST /api/episodes/ep1/render-missing': () =>
      Response.json(
        {
          kind: 'draft_delivery_conflict',
          review: { job_id: 'original', index: 6, state: 'failed', frame_number: 1 },
        },
        { status: 409 },
      ),
    'POST /api/episodes/ep2/render-missing': () => {
      throw new Error('服务中断');
    },
    'POST /api/episodes/ep3/render-missing': { job_id: 'new', panel_ids: ['p0', 'p1'] },
  });
  renderWithProviders(
    <>
      <AssemblyTab />
      <ConfirmHost />
    </>,
    '/workshop/assembly',
  );
  return () => calls.filter((c) => c.method === 'POST');
}
const button = (name: string) => screen.getByRole('button', { name });
const pick = async () => {
  await screen.findByRole('button', { name: '生成其余 1 幕' });
  fireEvent.click(button('多选'));
  expect(screen.queryByRole('button', { name: '按顺序开始生成' })).toBeNull();
};

it('keeps cross-page selection and moves focus to the first task after paging', async () => {
  const posts = mount(['灯塔', '远航', '归途', '重逢']);
  await screen.findByRole('heading', { name: '归途' });
  fireEvent.click(button('多选'));
  fireEvent.click(button('全选 8 本'));
  for (const [action, title] of [
    ['上一页', '海岸来信'],
    ['下一页', '归途'],
  ]) {
    fireEvent.click(button(action));
    expect(screen.getByRole('heading', { name: title }).closest('article')).toHaveFocus();
    expect(screen.getByRole('checkbox', { name: `选择《${title}》` })).toBeChecked();
    expect(button('同时开始 8 本')).toBeEnabled();
  }
  expect(posts()).toEqual([]);
});

it('routes the affected frame to its receipt, blocks the overlapping tail and keeps unrelated frames available', async () => {
  localStorage.setItem(
    'mio.unconfirmed-renders.v1',
    JSON.stringify([
      {
        episodeId: 'ep2',
        key: 'receipt-2',
        operation: 'render',
        time: Date.now(),
        ids: ['p1'],
        frames: [2],
      },
    ]),
  );
  const posts = mount();
  const article = (await screen.findByRole('heading', { name: '小镇日记' })).closest('article')!;
  const local = within(article);
  const lookup = local.getByRole('button', { name: '核对提交' });
  expect(local.getByRole('button', { name: '从此幕往后生成' })).toBeDisabled();
  expect(local.getByRole('button', { name: '单幕生成' })).toBeEnabled();
  fireEvent.click(lookup);
  expect(screen.getByRole('region', { name: '出图提交待核对' }).querySelector('li')).toHaveFocus();
  expect(posts()).toEqual([]);
});

it('keeps an earlier failure visible but omits it from batch retry while a rerun is unconfirmed', () => {
  const failed = renderJob('before', 'failed', [renderItem(0, 'p0', 'failed', 'HTTP 403')]);
  const episode = productionEpisode([failed], false);
  expect(
    failureSummary(pageProgress(episode), episode.jobs, new Map([['p0', 'receipt']])),
  ).toMatchObject({
    message: 'HTTP 403',
    count: 1,
    retries: [],
  });
});

it('tabs directly between the bulk actions and tasks and keeps focus on keyboard selection', async () => {
  const posts = mount();
  await pick();
  const article = screen.getByRole('heading', { name: '雨后' }).closest('article')!;
  expect(screen.getByRole('region', { name: '项目列表' }).tabIndex).toBe(-1);
  article.focus();
  fireEvent.keyDown(article, { key: 'a', ctrlKey: true });
  expect(button('取消全选')).toBeEnabled();
  expect(article).toHaveFocus();
  fireEvent.keyDown(article, { key: 'Escape' });
  expect(article).toHaveFocus();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(posts()).toEqual([]);
});

it('returns to a task when deselecting removes the bulk bar or the last checkbox', async () => {
  const posts = mount();
  const first = (await screen.findByRole('heading', { name: '海岸来信' })).closest('article')!;
  first.focus();
  fireEvent.keyDown(first, { key: 'a', ctrlKey: true });
  const clear = button('取消全选');
  clear.focus();
  fireEvent.click(clear);
  expect(first).toHaveFocus();
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.keyDown(first, { key: ' ' });
  const check = screen.getByRole('checkbox', { name: '选择《海岸来信》' });
  check.focus();
  fireEvent.click(check);
  expect(first).toHaveFocus();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(posts()).toEqual([]);
});

it('keeps the clear button in place when multi-select was explicitly enabled', async () => {
  const posts = mount();
  await pick();
  fireEvent.click(button('全选 4 本'));
  const clear = button('取消全选');
  clear.focus();
  fireEvent.click(clear);
  expect(button('全选 4 本')).toHaveFocus();
  expect(screen.getAllByRole('checkbox')).toHaveLength(4);
  expect(posts()).toEqual([]);
});

it('selects on touch, excludes existing candidates and exits without dispatching', async () => {
  const posts = mount();
  await pick();
  const first = screen.getByRole('checkbox', { name: '选择《海岸来信》' });
  fireEvent.click(first);
  expect(first).toBeChecked();
  expect(button('生成 1 幕')).toBeEnabled();
  fireEvent.click(screen.getByRole('heading', { name: '小镇日记' }));
  expect(screen.getByRole('checkbox', { name: '选择《小镇日记》' })).toBeChecked();
  expect(screen.getByText('2 本可生成 · 当前话共 3 幕')).toBeVisible();
  expect(button('同时开始 2 本')).toBeEnabled();
  fireEvent.click(button('退出多选'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(button('按顺序开始生成')).toBeEnabled();
  expect(posts()).toEqual([]);
});

it('shows all conflicting outcomes together, including the exact job item and unconfirmed receipts', async () => {
  const posts = mount();
  await pick();
  fireEvent.click(button('全选 4 本'));
  fireEvent.click(button('同时开始 4 本'));
  const dialog = within(await screen.findByRole('dialog', { name: '生成任务提交结果' }));
  expect(dialog.getByText('已跳过第 2 幕')).toBeVisible();
  expect(dialog.getByText('未提交 2 幕')).toBeVisible();
  expect(dialog.getByText('待核对 2 幕')).toBeVisible();
  expect(dialog.getByText('服务中断')).toBeVisible();
  expect(dialog.getByRole('link', { name: '查看关联任务' })).toHaveAttribute(
    'href',
    '/jobs?job=original&item=6',
  );
  expect(dialog.getByRole('link', { name: '去任务列表核对' })).toHaveAttribute('href', '/jobs');
  expect(dialog.getByText('春日列车').closest('li')).toHaveTextContent('已排队 2 幕');
  expect(posts()).toHaveLength(4);
  expect(posts().find((c) => c.url === '/api/episodes/ep0/render-missing')?.body).toEqual({
    series_id: 's0',
    panel_ids: ['p1'],
    candidates: null,
    idempotency_key: expect.any(String),
  });
  expect(posts().every((c) => c.url.endsWith('/render-missing'))).toBe(true);
});

it('reviews excluded albums before starting the selected lane, leaving other eligible albums alone', async () => {
  const posts = mount();
  await pick();
  fireEvent.click(button('全选 4 本'));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择《春日列车》' }));
  fireEvent.click(button('顺次生成 2 本'));
  const confirm = await screen.findByRole('dialog');
  expect(confirm).toHaveTextContent('海岸来信');
  expect(posts()).toEqual([]);
  fireEvent.click(within(confirm).getByRole('button', { name: '顺次生成 2 本' }));
  await waitFor(() =>
    expect(posts()).toEqual([
      { method: 'POST', url: '/api/workshop/queue/start', body: { album_ids: ['s1', 's2'] } },
    ]),
  );
});
