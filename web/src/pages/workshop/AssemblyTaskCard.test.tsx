import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryError } from '../../app/errors';
import { productionEpisode, renderItem, renderJob } from './productionFixtures.testdata';
import { useContextMenu } from '../../components/ContextMenu';
import { useSelection } from '../../app/selection';
import type { DesktopContext } from '../../app/useDesktopSelection';
import { job, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { AssemblyTaskCard } from './AssemblyTaskCard';
import type { AssemblyActions } from './assemblyActions';
import {
  access,
  assemblyQueueState,
  missingPanels,
  useAssemblyTasks,
  type Task,
} from './assemblyTasks';
import { useAssemblyInteraction } from './assemblyInteraction';
import { useTaskStarts } from './useTaskStarts';

const episode = productionEpisode();
const task: Task = {
  album: {
    ...series,
    status: 'draft',
    episode_count: 1,
    imported_episode_count: 0,
    panel_count: episode.panels.length,
    adopted_count: 0,
    cover_auto: true,
    generating: false,
    synopsis: '',
  },
  episode,
  jobs: [],
  recent: [],
  adopted: new Set(),
  state: 'standby',
  ready: true,
  position: 0,
  stopped: false,
};

afterEach(() => vi.unstubAllGlobals());

function Location() {
  const location = useLocation();
  return <output>{location.pathname + location.search}</output>;
}

function mountCard(current: Task) {
  const onStart = vi.fn();
  renderWithProviders(
    <>
      <Location />
      <AssemblyTaskCard
        task={current}
        overrides={[]}
        globalConcurrency={1}
        starting={false}
        dragging={false}
        drop={null}
        removing={false}
        onGripDown={vi.fn()}
        onStart={onStart}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStop={vi.fn()}
        onDequeue={vi.fn()}
        onRemove={vi.fn()}
      />
    </>,
  );
  return onStart;
}

it('routes an entire blank tail through the guarded fill and displays the actual selection size', () => {
  const onStart = mountCard({ ...task, episode: productionEpisode([], false) });
  const button = screen.getByRole('button', { name: '从此幕往后生成' });
  expect(button).toHaveAccessibleDescription('2 幕');
  fireEvent.click(button);
  expect(onStart).toHaveBeenCalledExactlyOnceWith(['p0', 'p1']);
});

it('treats an undecided candidate as a rerun and stops a stale mixed tail without fallback', async () => {
  const doc = productionEpisode([], false);
  doc.panels[1].has_candidate = true;
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render': Response.json(
      { kind: 'job_item_changed', detail: 'changed' },
      { status: 409 },
    ),
  });
  const onStart = mountCard({ ...task, episode: doc });
  expect(screen.getByRole('button', { name: '单幕重跑' })).toBeEnabled();
  const tail = screen.getByRole('button', { name: '从此幕往后重跑' });
  fireEvent.click(tail);
  await waitFor(() => expect(calls).toHaveLength(1));
  await waitFor(() => expect(tail).toBeEnabled());
  expect(calls).toEqual([
    {
      method: 'POST',
      url: '/api/episodes/ep_1/render',
      body: {
        panel_ids: ['p0', 'p1'],
        expected_blank_ids: ['p0'],
        adopt_first: true,
        qa: false,
        idempotency_key: expect.any(String),
      },
    },
  ]);
  expect(onStart).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps single and multi-frame actions idle while an album is waiting in the lane', () => {
  const onStart = mountCard({ ...task, adopted: new Set(['p0']), position: 2 });
  expect(screen.getByText(/要单独生成或重跑分幕/)).toBeInTheDocument();
  for (const name of ['单幕生成', '单幕重跑', '从此幕往后重跑']) {
    const button = screen.getByRole('button', { name });
    expect(button).toBeDisabled();
    fireEvent.click(button);
  }
  expect(onStart).not.toHaveBeenCalled();
});

it('requeues failures while paused and shows the new dispatch count without resuming', async () => {
  const paused = renderJob(
    'job_wait',
    'paused',
    [renderItem(0, 'p0', 'failed', 'HTTP 503'), renderItem(1, 'p1', 'pending')],
    { error: '连续失败 1 项，已暂停。' },
  );
  let current = productionEpisode([paused], false);
  const calls = mockFetch({
    'GET /api/series': [task.album],
    'GET /api/workshop/production': () => [current],
    'POST /api/jobs/job_wait/retry': () => {
      current = productionEpisode(
        [{ ...paused, items: [renderItem(0, 'p0', 'pending'), paused.items[1]] }],
        false,
      );
      return current.jobs[0];
    },
  });
  renderWithProviders(<Overview />);
  expect(await screen.findByText(/队列里的 1 项/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '失败分幕重新排队' }));
  expect(await screen.findByText(/队列里的 2 项/)).toBeVisible();
  expect(screen.getByRole('button', { name: '继续生成' })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: /重新排队|重试失败/ })).toBeNull();
  expect(calls.filter((c) => c.method === 'POST')).toEqual([
    {
      method: 'POST',
      url: '/api/jobs/job_wait/retry',
      body: { indexes: [0], expected_epochs: { 0: 1 }, expected_state: 'failed' },
    },
  ]);
});

it('does not offer a retry that would resume an unrelated paused request for a locked frame', () => {
  const paused = renderJob(
    'job_wait',
    'paused',
    [renderItem(0, 'p0', 'failed', 'HTTP 503'), renderItem(1, 'p1', 'pending')],
    { error: '连续失败 1 项，已暂停。' },
  );
  const current = productionEpisode([paused], false);
  current.panels[0].locked = true;
  mountCard({ ...task, state: 'paused', episode: current, jobs: [paused], recent: [paused] });
  expect(screen.getByRole('button', { name: '继续生成' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /重新排队|重试失败/ })).toBeNull();
});

it('explains queued retries and opens the original job instead of submitting the panel again', () => {
  const queued = renderJob('job_wait', 'queued', [renderItem(0, 'p0', 'pending', 'HTTP 429')]);
  const onStart = mountCard({
    ...task,
    state: 'running',
    episode: productionEpisode([queued], false),
    jobs: [queued],
    recent: [queued],
  });
  const notice = screen.getByText(/1 幕等待自动重试/);
  expect(notice).toHaveTextContent('HTTP 429');
  expect(screen.queryByRole('button', { name: '重试失败分幕' })).toBeNull();
  fireEvent.click(notice.querySelector('button')!);
  expect(screen.getByText('/jobs?job=job_wait&item=0')).toBeInTheDocument();
  expect(onStart).not.toHaveBeenCalled();
});

it('opens the rejected panel for editing without reusing its frozen prompt', () => {
  const rejected = renderJob('job_filter', 'failed', [
    {
      ...renderItem(0, 'p0', 'failed'),
      error: { kind: 'content_filter', message: '请修改提示词' },
    },
  ]);
  const calls = mockFetch({});
  mountCard({
    ...task,
    state: 'failed',
    episode: productionEpisode([rejected], false),
    recent: [rejected],
  });
  fireEvent.click(screen.getByRole('button', { name: '编辑本次提示词' }));
  expect(screen.getByText(`/workshop/assembly/${episode.id}/script?panel=p0`)).toBeInTheDocument();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
});

it.each([true, false])(
  'sends unresolved results to their original job without a render (adopted: %s)',
  async (adopted) => {
    const blocked = renderJob('job_1', 'blocked', [
      renderItem(0, 'p0', 'failed'),
      renderItem(1, 'p0', 'uncertain'),
    ]);
    const history = Array.from({ length: 3 }, (_, index) =>
      renderJob(`new-${index}`, 'completed', []),
    );
    const calls = mockFetch({});
    const onStart = mountCard({
      ...task,
      state: 'running',
      episode: productionEpisode([blocked], adopted),
      adopted: new Set(adopted ? ['p0'] : []),
      jobs: [blocked],
      recent: [...history, blocked],
    });
    const review = await screen.findByRole('button', { name: '到任务详情核对结果' });
    expect(screen.queryByRole('button', { name: '重试失败分幕' })).toBeNull();
    expect(screen.queryByRole('button', { name: '开始生成' })).toBeNull();
    if (adopted) expect(screen.getByRole('button', { name: '查看第 1 幕图片' })).toBeEnabled();
    const rerun = screen.getAllByRole('button', { name: adopted ? '单幕重跑' : '单幕生成' })[0];
    expect(rerun).toBeDisabled();
    fireEvent.click(rerun);
    fireEvent.click(review);
    expect(screen.getByText('/jobs?job=job_1&item=1')).toBeInTheDocument();
    expect(onStart).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.method === 'POST')).toEqual([]);
  },
);

it('retries independent failures without resubmitting an unresolved sibling or its dependency', async () => {
  const mixed = renderJob('job_1', 'blocked', [
    renderItem(0, 'p0', 'uncertain'),
    renderItem(1, 'p0', 'failed'),
    renderItem(2, 'p1', 'failed'),
    {
      ...renderItem(3, 'p2', 'skipped'),
      error: { kind: 'dependency_blocked', message: '前置分幕尚未完成' },
    },
  ]);
  const current = productionEpisode([mixed], false);
  current.panels.push({ ...current.panels[1], id: 'p2', order: 2 });
  const calls = mockFetch({ 'POST /api/jobs/job_1/retry': job });
  mountCard({ ...task, state: 'running', episode: current, recent: [mixed], jobs: [mixed] });
  expect(screen.getByRole('button', { name: '到任务详情核对结果' })).toBeVisible();
  expect(screen.getByText('前置分幕尚未完成')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '重试失败分幕' }));
  await waitFor(() =>
    expect(calls).toEqual([
      {
        method: 'POST',
        url: '/api/jobs/job_1/retry',
        body: { indexes: [2], expected_epochs: { 2: 1 }, expected_state: 'failed' },
      },
    ]),
  );
});

it('retries confirmed failures in place without starting another render', async () => {
  const failed = renderJob('job_1', 'failed', [renderItem(1, 'p1', 'failed')]);
  const calls = mockFetch({
    'POST /api/jobs/job_1/retry': job,
  });
  const onStart = mountCard({ ...task, state: 'failed', recent: [failed] });
  fireEvent.click(await screen.findByRole('button', { name: '重试失败分幕' }));
  await waitFor(() =>
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      {
        method: 'POST',
        url: '/api/jobs/job_1/retry',
        body: { indexes: [1], expected_epochs: { 1: 1 }, expected_state: 'failed' },
      },
    ]),
  );
  expect(onStart).not.toHaveBeenCalled();
});

it('links an unavailable executor to its job details instead of reporting active generation', () => {
  const blocked = renderJob('blocked', 'blocked', [renderItem(1, 'p1', 'pending')]);
  mountCard({
    ...task,
    state: 'running',
    episode: productionEpisode([blocked]),
    jobs: [blocked],
    recent: [blocked],
  });
  expect(screen.getByText('派发受阻')).toBeVisible();
  expect(screen.getByText('暂缓派发')).toBeVisible();
  expect(screen.queryByText('已暂停')).toBeNull();
  expect(screen.queryByText('生成中')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '技术详情' }));
  expect(screen.getByText('/jobs?job=blocked')).toBeVisible();
});

it('opens retained results at the exact item while protecting both single and tail reruns', () => {
  const saved = renderJob('staged', 'failed', [
    { ...renderItem(4, 'p1', 'failed', '磁盘已满'), save_pending: true },
    { ...renderItem(9, 'p2', 'failed', '写入中断'), save_pending: true },
  ]);
  const ep = productionEpisode([saved], false);
  ep.panels.push({ ...ep.panels[0], id: 'p2', order: 2, asset_id: 'old-picture' });
  const current: Task = {
    ...task,
    episode: ep,
    adopted: new Set(['p2']),
    recent: ep.jobs,
    state: 'savePending',
  };
  const calls = mockFetch({});
  mountCard(current);
  expect(missingPanels(current)).toEqual(['p0']);
  expect(screen.getByRole('button', { name: '生成其余 1 幕' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '查看第 3 幕图片' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '单幕生成' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '从此幕往后重跑' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: /单幕重跑|重试失败分幕/ })).toBeNull();
  expect(screen.getByText(/第 2、3 幕已出图/)).toBeVisible();
  expect(screen.getByText('磁盘已满')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '到任务详情保存' }));
  expect(screen.getByText('/jobs?job=staged&item=4')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /第 3 幕 · 查看并保存/ }));
  expect(screen.getByText('/jobs?job=staged&item=9')).toBeVisible();
  expect(calls).toHaveLength(0);
});

it.each(['active', 'draft'])(
  'keeps a save pending chapter visible on a %s album even when every panel has a previous image',
  async (status) => {
    const pending = renderJob(
      'late',
      'failed',
      [{ ...renderItem(2, 'p0', 'failed'), save_pending: true }],
      { owner: 'ep_2' },
    );
    const ep = { ...productionEpisode([pending]), id: 'ep_2', order: 1 };
    ep.panels[1].asset_id = 'asset_1';
    mockFetch({
      'GET /api/series': [{ ...task.album, status, episode_count: 2 }],
      'GET /api/workshop/production': [episode, ep],
    });
    renderWithProviders(<Overview />);
    expect(await screen.findByText('1 tasks, 0 ready')).toBeVisible();
    expect(screen.getByRole('combobox', { name: '话 / 分镜' })).toHaveValue('ep_2');
    expect(screen.getByRole('option', { name: /待保存/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看画册' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '开始生成' })).toBeNull();
    expect(screen.getByRole('button', { name: '到任务详情保存' })).toBeEnabled();
  },
);

it('retries both original jobs once and keeps the button busy for the entire batch', async () => {
  const first = renderJob('job_1', 'failed', [renderItem(0, 'p0', 'failed')]);
  const second = renderJob('job_2', 'failed', [renderItem(1, 'p1', 'failed')]);
  let finish!: (result: typeof job) => void;
  const pending = new Promise<typeof job>((resolve) => {
    finish = resolve;
  });
  const calls = mockFetch({
    'POST /api/jobs/job_1/retry': job,
    'POST /api/jobs/job_2/retry': () => pending,
  });
  const onStart = mountCard({
    ...task,
    state: 'failed',
    episode: productionEpisode([first, second], false),
    recent: [first, second],
  });
  await screen.findByText('2 幕失败');
  const button = screen.getByRole('button', { name: '重试失败分幕' });
  fireEvent.click(button);
  await waitFor(() =>
    expect(calls.some((call) => call.url === '/api/jobs/job_2/retry')).toBe(true),
  );
  expect(button).toBeDisabled();
  fireEvent.click(button);
  finish(job);
  await waitFor(() => expect(button).toBeEnabled());
  expect(calls.filter((call) => call.method === 'POST')).toEqual([
    {
      method: 'POST',
      url: '/api/jobs/job_1/retry',
      body: { indexes: [0], expected_epochs: { 0: 1 }, expected_state: 'failed' },
    },
    {
      method: 'POST',
      url: '/api/jobs/job_2/retry',
      body: { indexes: [1], expected_epochs: { 1: 1 }, expected_state: 'failed' },
    },
  ]);
  expect(onStart).not.toHaveBeenCalled();
});

function Overview() {
  const { tasks, error, retry } = useAssemblyTasks(undefined);
  const { startTask } = useTaskStarts(false);
  const current = tasks[0];
  if (error) return <QueryError error={error} onRetry={retry} />;
  if (!current?.ready) return <output>…</output>;
  return (
    <>
      <output>
        {tasks.length} tasks, {assemblyQueueState(tasks, undefined).sequenceable.length} ready
      </output>
      <AssemblyTaskCard
        task={current}
        overrides={[]}
        globalConcurrency={1}
        starting={false}
        dragging={false}
        drop={null}
        removing={false}
        onGripDown={vi.fn()}
        onStart={(only) => void startTask(current, only)}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStop={vi.fn()}
        onDequeue={vi.fn()}
        onRemove={vi.fn()}
      />
    </>
  );
}

it.each([
  ['pending', '排队中'],
  ['running', '生成中'],
] as const)('shows the actual dispatch state for a %s panel', async (state, label) => {
  const active = renderJob('active', 'running', [
    renderItem(0, 'p0', state),
    renderItem(1, 'p1', 'pending'),
  ]);
  mockFetch({
    'GET /api/series': [task.album],
    'GET /api/workshop/production': [productionEpisode([active], false)],
  });
  renderWithProviders(<Overview />);
  expect(await screen.findByText(label, { selector: '.production-state' })).toBeVisible();
  expect(screen.getByRole('button', { name: '暂停派发' })).toBeEnabled();
});

it('blocks submissions on a failed snapshot and recovers at the batch boundary', async () => {
  let up = false;
  const calls = mockFetch({
    'GET /api/series': [task.album],
    'GET /api/workshop/production': () =>
      up ? [episode] : new Response(JSON.stringify({ detail: '任务暂不可读' }), { status: 503 }),
  });
  renderWithProviders(<Overview />);
  expect(await screen.findByRole('alert')).toHaveTextContent('任务暂不可读');
  expect(screen.queryByRole('button', { name: /开始生成|生成其余/ })).toBeNull();
  up = true;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('button', { name: '生成其余 1 幕' })).toBeEnabled();
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
});

it('refreshes a just-cached summary on return and prevents starting while adoption and locks load', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 10000, retry: false } },
  });
  const stale = productionEpisode([], false);
  client.setQueryData(['series', { deleted: false }], [task.album]);
  client.setQueryData(['jobs', 'workshop-production', [task.album.id]], [stale]);
  let release!: (result: (typeof stale)[]) => void;
  const response = new Promise<(typeof stale)[]>((resolve) => {
    release = resolve;
  });
  const calls = mockFetch({ 'GET /api/workshop/production': () => response });
  function Snapshot() {
    const { tasks } = useAssemblyTasks(undefined);
    const current = tasks[0];
    return (
      <output>
        {current?.ready
          ? `${missingPanels(current).length} missing`
          : access(current).canStart
            ? 'unsafe'
            : 'checking'}
      </output>
    );
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Snapshot />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText('checking')).toBeVisible();
  await waitFor(() => expect(calls).toHaveLength(1));
  const fresh = productionEpisode();
  fresh.panels[1].locked = true;
  release([fresh]);
  expect(await screen.findByText('0 missing')).toBeVisible();
  expect(calls.map((call) => call.method)).toEqual(['GET']);
});

it('allows an explicit new child request after adoption, keeping the original failed job untouched', async () => {
  const resumed = renderJob('original', 'failed', [
    {
      ...renderItem(1, 'p1', 'skipped'),
      error: { kind: 'dependency_ready', message: '可继续生成' },
    },
  ]);
  const current = productionEpisode([resumed]);
  const calls = mockFetch({
    'GET /api/series': [{ ...task.album, status: 'active' }],
    'GET /api/workshop/production': [current],
    'POST /api/episodes/ep_1/render-missing': { job_id: job.id, panel_ids: ['p1'] },
  });
  renderWithProviders(<Overview />);
  expect(await screen.findByText('可继续生成')).toBeVisible();
  expect(screen.getByRole('button', { name: '生成其余 1 幕' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '重试失败分幕' })).toBeNull();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '单幕生成' }));
  await waitFor(() =>
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      {
        method: 'POST',
        url: '/api/episodes/ep_1/render-missing',
        body: {
          series_id: task.album.id,
          panel_ids: ['p1'],
          candidates: null,
          idempotency_key: expect.any(String),
        },
      },
    ]),
  );
});

it('loads 100 drafts in two requests and never refetches per-job details', async () => {
  const albums = Array.from({ length: 100 }, (_, i) => ({ ...task.album, id: `s${i}` }));
  const blocked = renderJob('job_1', 'blocked', [renderItem(7, 'p1', 'uncertain')]);
  const calls = mockFetch({
    'GET /api/series': albums,
    'GET /api/workshop/production': albums.map((album, i) => ({
      ...productionEpisode(i ? [] : [blocked]),
      series_id: album.id,
    })),
  });
  renderWithProviders(<Overview />);
  expect(await screen.findByText('100 tasks, 99 ready')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: '到任务详情核对结果' })).toBeVisible();
  expect(calls).toHaveLength(2);
  expect(new URL(calls[1].url, 'http://localhost').searchParams.getAll('series_ids')).toHaveLength(
    100,
  );
});

it('keeps active serials visible, scopes retry to a chapter, and protects the shelved work', async () => {
  const active = { ...task.album, status: 'active', episode_count: 2 };
  const failed = renderJob('second', 'failed', [renderItem(3, 'p1', 'failed', '无法连接')], {
    owner: 'ep_2',
  });
  const calls = mockFetch({
    'GET /api/series': [active, { ...active, id: 'unrelated' }],
    'GET /api/workshop/production': [
      episode,
      { ...productionEpisode([failed]), title: '第二话', id: 'ep_2', order: 1 },
      { ...episode, series_id: 'unrelated', id: 'ep_3' },
    ],
    'POST /api/jobs/second/retry': job,
  });
  renderWithProviders(<Overview />);
  expect(await screen.findByText('1 tasks, 0 ready')).toBeVisible();
  const chapters = screen.getByRole('combobox', { name: '话 / 分镜' });
  expect(chapters).toHaveValue('ep_2');
  expect(screen.queryByRole('button', { name: '移除' })).toBeNull();
  fireEvent.change(chapters, { target: { value: episode.id } });
  expect(screen.queryByRole('button', { name: '重试失败分幕' })).toBeNull();
  fireEvent.change(chapters, { target: { value: 'ep_2' } });
  fireEvent.click(screen.getByRole('button', { name: '重试失败分幕' }));
  await waitFor(() =>
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      {
        method: 'POST',
        url: '/api/jobs/second/retry',
        body: { indexes: [3], expected_epochs: { 3: 1 }, expected_state: 'failed' },
      },
    ]),
  );
});

it('leaves candidate-only, locked and failed panels out of new bulk generation', () => {
  const ep = productionEpisode(
    [renderJob('job_1', 'failed', [renderItem(0, 'p2', 'failed')])],
    false,
  );
  ep.panels = [
    { ...ep.panels[0], has_candidate: true },
    { ...ep.panels[1], locked: true },
    { ...ep.panels[1], id: 'p2' },
    { ...ep.panels[1], id: 'p3' },
  ];
  const current = { ...task, episode: ep };
  expect(missingPanels(current)).toEqual(['p3']);
  expect(access(current)).toMatchObject({ canStart: true, canQueue: false });
});

it('cancels task rename without saving and restores its trigger focus', () => {
  const calls = mockFetch({});
  renderWithProviders(
    <AssemblyTaskCard
      task={task}
      overrides={[]}
      globalConcurrency={1}
      starting={false}
      dragging={false}
      drop={null}
      removing={false}
      onGripDown={vi.fn()}
      onStart={vi.fn()}
      onPause={vi.fn()}
      onResume={vi.fn()}
      onStop={vi.fn()}
      onDequeue={vi.fn()}
      onRemove={vi.fn()}
    />,
  );
  const trigger = screen.getByRole('button', { name: `重命名「${series.title}」` });
  fireEvent.click(trigger);
  const editor = screen.getByRole('textbox', { name: '重命名任务' });
  expect(editor).toHaveFocus();
  fireEvent.change(editor, { target: { value: 'Unsaved title' } });
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(screen.queryByRole('textbox', { name: '重命名任务' })).toBeNull();
  expect(trigger).toHaveFocus();
  expect(screen.getByRole('heading', { name: series.title })).toBeVisible();
  expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
});

it('suppresses native title selection and releases capture when a drag is canceled', () => {
  const reorder = vi.fn();
  const actions = { reorder, removeTasks: vi.fn() } as unknown as AssemblyActions;
  function Harness() {
    const selection = useSelection([series.id]);
    const menu = useContextMenu<DesktopContext>();
    const { drag, onGripDown } = useAssemblyInteraction(
      [task],
      [series.id],
      selection,
      menu,
      actions,
      '',
    );
    return (
      <div>
        <div className="production-card-title" onPointerDown={(event) => onGripDown(event, task)}>
          <h2>{series.title}</h2>
        </div>
        <output>{drag ? 'dragging' : 'idle'}</output>
      </div>
    );
  }
  render(<Harness />);
  const title = screen.getByRole('heading');
  const grip = title.parentElement!;
  const capture = vi.fn();
  const release = vi.fn();
  grip.setPointerCapture = capture;
  grip.hasPointerCapture = () => true;
  grip.releasePointerCapture = release;
  const press = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperty(press, 'pointerId', { value: 7 });
  fireEvent(title, press);
  expect(press.defaultPrevented).toBe(true);
  expect(capture).toHaveBeenCalledWith(7);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(release).toHaveBeenCalledWith(7);
  expect(screen.getByText('idle')).toBeVisible();
  expect(reorder).not.toHaveBeenCalled();
});
