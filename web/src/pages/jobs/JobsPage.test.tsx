import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { Shell } from '../../app/Shell';
import { ConfirmHost } from '../../components/confirm';
import { useToasts } from '../../components/toast';
import i18n from '../../i18n';
import { job } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import JobsPage from './JobsPage';

afterEach(() => {
  vi.unstubAllGlobals();
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
});

// Browser back/forward leaves the current control focused during navigation.
function renderJobHistory(route: string) {
  let navigate!: ReturnType<typeof useNavigate>;
  function Page() {
    navigate = useNavigate();
    return <JobsPage />;
  }
  renderWithProviders(<Page />, route);
  return (delta: number) => act(async () => navigate(delta));
}

it('separates skipped and canceled work from results in the list and the detail', async () => {
  const complete = { ...job.items![0], state: 'complete', label: '海面' };
  const skipped = {
    ...complete,
    idx: 1,
    label: '楼顶',
    state: 'skipped',
    sent: false,
    error: { kind: 'panel_locked', message: '此幕已锁定，已跳过。' },
  };
  const partial = {
    ...job,
    items: undefined,
    state: 'completed',
    done: 1,
    total: 3,
    skipped: 1,
    sent_canceled: 1,
    canceled_count: 1,
  };
  const skippedOnly = {
    ...job,
    items: undefined,
    id: 'job_2',
    title: '夜航',
    state: 'completed',
    done: 0,
    total: 1,
    skipped: 1,
  };
  const calls = mockFetch({
    'GET /api/jobs': [partial, skippedOnly],
    'GET /api/jobs/job_1': {
      ...partial,
      items: [complete, skipped, { ...complete, idx: 2, label: '小船', state: 'canceled' }],
    },
    'GET /api/jobs/job_2': { ...skippedOnly, items: [skipped] },
  });
  renderWithProviders(<JobsPage />, '/jobs');
  const rail = within(await screen.findByRole('navigation'));
  const recent = rail.getByRole('button', { name: /第一话/ });
  expect(recent).toHaveTextContent('部分完成');
  expect(recent).toHaveTextContent('1 项发出后已取消');
  expect(recent).toHaveTextContent('1 项已跳过');
  expect(rail.getByRole('button', { name: /夜航/ })).toHaveTextContent('全部跳过');
  expect(await screen.findByText('成功 1/3')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '已跳过 1' }));
  expect(screen.getByText('楼顶')).toBeVisible();
  expect(screen.queryByText('海面')).not.toBeInTheDocument();
  expect(screen.queryByText('小船')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '发出后取消 1' }));
  expect(screen.getByText('小船')).toBeVisible();
  fireEvent.click(rail.getByRole('button', { name: /夜航/ }));
  expect(await screen.findByText('成功 0/1')).toBeVisible();
  expect(screen.queryByRole('group', { name: '按条目状态筛选' })).toBeNull();
  expect(screen.getByText('楼顶')).toBeVisible();
  expect(calls.some((c) => c.method !== 'GET')).toBe(false);
});

it('locates the unfinished prerequisite even from a filtered or previously linked row', async () => {
  const blocked = {
    ...job,
    state: 'failed',
    failed: 1,
    skipped: 1,
    done: 1,
    total: 3,
    items: [
      { ...job.items![0], idx: 0, label: '山顶', state: 'complete' },
      { ...job.items![0], idx: 1, label: '海滩', state: 'failed' },
      {
        ...job.items![0],
        idx: 2,
        label: '灯塔',
        state: 'skipped',
        sent: false,
        error: { kind: 'dependency_blocked', depends_on: [0, 1], message: '前置项失败' },
      },
    ],
  };
  mockFetch({ 'GET /api/jobs': [blocked], 'GET /api/jobs/job_1': blocked });
  renderWithProviders(<JobsPage />, '/jobs?job=job_1&item=1');
  fireEvent.click(await screen.findByRole('button', { name: '已跳过 1' }));
  expect(screen.queryByText('海滩')).toBeNull();
  await userEvent.click(screen.getByRole('link', { name: '查看前置项 2' }));
  expect((await screen.findByText('海滩')).closest('tr')).toHaveAttribute('aria-current', 'true');
  expect(screen.getByText('海滩').closest('tr')).toHaveFocus();
  expect(screen.getByRole('button', { name: '全部 3' })).toHaveAttribute('aria-pressed', 'true');
});

it('links a waiting row to its unfinished prerequisite and skips resolved or missing items', async () => {
  const pending = { ...job.items![0], state: 'pending', attempts: 0, sent: false };
  const queued = {
    ...job,
    state: 'queued',
    items: [
      { ...pending, idx: 0, state: 'complete', label: '开场' },
      { ...pending, idx: 1, label: '窗外' },
      { ...pending, idx: 2, label: '街道', depends_on: [0, 2, 9, 1] },
      { ...pending, idx: 3, label: '花园', depends_on: [0] },
    ],
  };
  const calls = mockFetch({ 'GET /api/jobs': [queued], 'GET /api/jobs/job_1': queued });
  const go = renderJobHistory('/jobs?job=job_1&item=2');
  const row = (await screen.findByText('街道')).closest('tr')!;
  expect(row).toHaveAttribute('aria-current', 'true');
  expect(screen.getAllByRole('link', { name: /等待第 .* 项完成/ })).toHaveLength(1);
  expect(row).not.toHaveFocus();
  const user = userEvent.setup();
  within(row).getByRole('link', { name: '等待第 2 项完成' }).focus();
  await user.keyboard('{Enter}');
  await waitFor(() =>
    expect(screen.getByText('窗外').closest('tr')).toHaveAttribute('aria-current', 'true'),
  );
  expect(screen.getByText('窗外').closest('tr')).toHaveFocus();
  expect(screen.getByText('窗外').closest('tr')).toHaveAttribute('tabindex', '-1');
  await go(-1);
  expect(screen.getByText('街道').closest('tr')).toHaveFocus();
  await go(1);
  expect(screen.getByText('窗外').closest('tr')).toHaveFocus();
  const filter = screen.getByRole('switch', { name: '只看未结束' });
  await user.click(filter);
  expect(filter).toBeChecked();
  expect(filter).toHaveFocus();
  await go(-1);
  expect(filter).not.toBeChecked();
  expect(screen.getByText('街道').closest('tr')).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('link', { name: '等待第 2 项完成' })).toHaveFocus();
  expect(calls.some((call) => call.method !== 'GET')).toBe(false);
});

it.each(['unchanged', 'moved', 'dialog'])(
  'respects focus when a history item arrives late (%s)',
  async (focus) => {
    const user = userEvent.setup();
    const linked = {
      ...job,
      items: [
        {
          ...job.items![0],
          error: { kind: 'failed', message: '重复请求', review_job_id: 'older', review_index: 0 },
        },
      ],
    };
    let finish!: () => void;
    const details = new Promise((resolve) => {
      finish = () => resolve({ ...job, id: 'older', title: '原任务' });
    });
    mockFetch({
      'GET /api/jobs': [linked],
      'GET /api/jobs/job_1': linked,
      'GET /api/jobs/older': () => details,
      'GET /api/workshop/queue': { concurrency: 4, auto_concurrency: 2, lane: [] },
      'GET /api/settings': { retry_count: 2, image_channels: [] },
    });
    const go = renderJobHistory('/jobs');
    await user.click(await screen.findByRole('link', { name: i18n.t('jobs.openRelated') }));
    await go(-1);
    const filter = screen.getByRole('switch', { name: '只看未结束' });
    const settings = screen.getByRole('button', { name: '生成设置' });
    filter.focus();
    let expected = filter;
    if (focus === 'dialog') {
      await user.click(settings);
      expected = await screen.findByRole('spinbutton', { name: '全局默认分幕并发' });
      await waitFor(() => expect(expected).toBeEnabled());
      expected.focus();
    }
    await go(1);
    if (focus === 'moved') {
      settings.focus();
      expected = settings;
    }
    expect(expected).toHaveFocus();
    finish();
    await screen.findByText('原任务');
    const row = screen.getByText(job.items![0].label).closest('tr');
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(focus === 'unchanged' ? row : expected).toHaveFocus();
  },
);

it.each([false, true])(
  'hands off footer review focus after loading unless the user moved on (%s)',
  async (moveFocus) => {
    const user = userEvent.setup();
    const blocked = { ...job, id: 'review', state: 'blocked', uncertain: 1, blocked: true };
    let finish!: () => void;
    const details = new Promise((resolve) => {
      finish = () => resolve(blocked);
    });
    vi.stubGlobal(
      'WebSocket',
      class {
        close() {}
      },
    );
    mockFetch({
      'GET /api/settings': {},
      'GET /api/update': { current: '4.0.0' },
      'GET /api/series': [],
      'GET /api/extension-surfaces': { items: [] },
      'GET /api/jobs': [job, blocked],
      'GET /api/jobs/review': () => details,
    });
    renderWithProviders(
      <Routes>
        <Route element={<Shell />}>
          <Route path="/" element={null} />
          <Route path="/jobs" element={<JobsPage />} />
        </Route>
      </Routes>,
    );
    const link = await screen.findByRole('link', { name: '1 个任务待核对' });
    link.focus();
    await user.keyboard('{Enter}');
    const filter = await screen.findByRole('switch', { name: '只看未结束' });
    expect(filter).toBeChecked();
    if (moveFocus) filter.focus();
    finish();
    const banner = await screen.findByRole('button', { name: '核对第 2 项' });
    expect(moveFocus ? filter : banner).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
  },
);

it('shows both the earlier uncertainty and the latest rejection before resending', async () => {
  const unresolved = {
    ...job,
    state: 'blocked',
    blocked: true,
    uncertain: 1,
    items: [
      {
        ...job.items![0],
        attempts: 2,
        state: 'uncertain',
        error: {
          kind: 'previous_attempt_uncertain',
          message: '结果未知',
          detail: { last_error: { message: 'HTTP 400' } },
        },
      },
    ],
  };
  mockFetch({ 'GET /api/jobs': [unresolved], 'GET /api/jobs/job_1': unresolved });
  renderWithProviders(<JobsPage />, '/jobs');
  expect(await screen.findByText(/先前请求的结果仍未知/)).toBeVisible();
  expect(screen.getByText('最近一次重试失败 · HTTP 400')).toBeVisible();
  expect(screen.queryByRole('button', { name: /重跑失败项/ })).toBeNull();
});

it('links a rejected single retry to the exact sent request without submitting a second time', async () => {
  const failed = {
    ...job,
    failed: 2,
    state: 'failed',
    items: ['近景', '远景'].map((label, idx) => ({
      ...job.items![0],
      idx,
      epoch: idx + 1,
      label,
      state: 'failed',
    })),
  };
  const calls = mockFetch({
    'GET /api/jobs': [failed],
    'GET /api/jobs/job_1': failed,
    'POST /api/jobs/job_1/retry': Response.json(
      {
        detail: '重复分幕',
        kind: 'draft_retry_conflict',
        review: { job_id: 'job_sent', index: 1, state: 'canceled', retry_index: 1 },
      },
      { status: 409 },
    ),
    'GET /api/jobs/job_sent': {
      ...job,
      id: 'job_sent',
      title: '原任务',
      state: 'canceled',
      items: [{ ...job.items![0], idx: 1, label: '灯塔', state: 'canceled', sent: true }],
    },
  });
  renderWithProviders(
    <>
      <JobsPage />
      <ConfirmHost />
    </>,
    '/jobs?job=job_1',
  );
  fireEvent.click(await screen.findByRole('button', { name: '重试第 2 项' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/第 2 项与另一任务重复/)).toBeVisible();
  fireEvent.click(dialog.getByRole('button', { name: '查看关联任务' }));
  expect((await screen.findByText('灯塔')).closest('tr')).toHaveAttribute('aria-current', 'true');
  expect(calls.filter((c) => c.method === 'POST')).toEqual([
    {
      method: 'POST',
      url: '/api/jobs/job_1/retry',
      body: { indexes: [1], expected_epochs: { 1: 2 }, expected_state: 'failed' },
    },
  ]);
});

it('reports partial progress and stops a batch on a duplicate request', async () => {
  const jobs = ['第一话', '第二话', '第三话'].map((title, i) => ({
    ...job,
    id: 'job_' + (i + 1),
    title,
    state: 'failed',
    failed: 1,
    items: [{ ...job.items![0], state: 'failed' }],
  }));
  const calls = mockFetch({
    'GET /api/jobs': jobs,
    'GET /api/jobs/job_1': jobs[0],
    'GET /api/jobs/job_2': jobs[1],
    'GET /api/jobs/job_3': jobs[2],
    'POST /api/jobs/job_1/retry': jobs[0],
    'POST /api/jobs/job_2/retry': Response.json(
      {
        detail: '重复分幕',
        kind: 'draft_retry_conflict',
        review: { job_id: 'job_sent', index: 2, state: 'running', retry_index: 0 },
      },
      { status: 409 },
    ),
  });
  renderWithProviders(
    <>
      <JobsPage />
      <ConfirmHost />
    </>,
    '/jobs',
  );
  const rail = within(await screen.findByRole('navigation'));
  for (const row of rail.getAllByRole('button')) fireEvent.click(row, { ctrlKey: true });
  fireEvent.keyDown(rail.getByRole('button', { name: '更多' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '重跑失败项（3）' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('此前已有 1 个任务重新排队');
  expect(dialog).toHaveTextContent('第 3 项正在生成');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([
    '/api/jobs/job_1/retry',
    '/api/jobs/job_2/retry',
  ]);
});

it('keeps batch commands in a single menu with the selected failure count', async () => {
  const calls = mockFetch({
    'GET /api/jobs': [
      { ...job, state: 'failed', failed: 2 },
      { ...job, id: 'job_2', title: '第二话', state: 'failed', failed: 3 },
    ],
    'GET /api/jobs/job_1': job,
  });
  renderWithProviders(<JobsPage />, '/jobs');
  const rail = within(await screen.findByRole('navigation'));
  for (const row of rail.getAllByRole('button')) fireEvent.click(row, { ctrlKey: true });
  expect(rail.getByText('已选 2 个任务')).toBeInTheDocument();
  expect(rail.queryByRole('button', { name: '暂停派发' })).toBeNull();
  fireEvent.keyDown(rail.getByRole('button', { name: '更多' }), { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: '重跑失败项（5）' })).toBeEnabled();
  expect(screen.getByRole('menuitem', { name: '暂停派发' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  expect(calls.some((call) => call.method !== 'GET')).toBe(false);
});

it('separates unsaved results from failures in the rail, detail and item filters', async () => {
  const unsaved = {
    ...job,
    state: 'failed',
    failed: 1,
    pending_saves: 1,
    done: 1,
    total: 2,
    items: [
      { ...job.items![0], state: 'complete', label: '小巷' },
      { ...job.items![0], idx: 1, epoch: 3, state: 'failed', save_status: 'ready', label: '海边' },
    ],
  };
  mockFetch({ 'GET /api/jobs': [unsaved], 'GET /api/jobs/job_1': unsaved });
  renderWithProviders(<JobsPage />, '/jobs?job=job_1&item=1');
  const rail = within(await screen.findByRole('navigation'));
  expect(rail.getByText('待保存')).toBeVisible();
  expect(rail.getByText('1 项待保存')).toBeVisible();
  expect(rail.queryByText(/项失败/)).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '待保存 1' }));
  expect(screen.queryByText('小巷')).toBeNull();
  expect(screen.getByText('海边').closest('tr')).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('button', { name: '重新保存第 2 项' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /重跑失败项|重试第/ })).toBeNull();
});

it('checks each job again and only retries confirmed failures by index', async () => {
  const first = {
    ...job,
    state: 'blocked',
    blocked: true,
    failed: 2,
    pending_saves: 1,
    uncertain: 1,
  };
  const second = { ...job, id: 'job_2', title: '第二话', state: 'failed', failed: 2 };
  const calls = mockFetch({
    'GET /api/jobs': [first, second],
    'GET /api/jobs/job_1': {
      ...first,
      items: ['skipped', 'uncertain', 'canceled', 'failed', 'failed'].map((state, idx) => ({
        ...job.items![0],
        state,
        idx,
        epoch: idx + 1,
        save_status: idx === 4 ? 'ready' : undefined,
      })),
    },
    'GET /api/jobs/job_2': { ...second, items: [{ ...job.items![0], state: 'complete' }] },
    'POST /api/jobs/job_1/retry': first,
  });
  renderWithProviders(<JobsPage />, '/jobs');
  const rail = within(await screen.findByRole('navigation'));
  expect(rail.getByText('1 项待核对')).toBeVisible();
  expect(rail.getByText('1 项待保存')).toBeVisible();
  expect(rail.getByText('1 项失败')).toBeVisible();
  for (const row of rail.getAllByRole('button')) fireEvent.click(row, { ctrlKey: true });
  fireEvent.keyDown(rail.getByRole('button', { name: '更多' }), { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: '继续派发' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  fireEvent.click(screen.getByRole('menuitem', { name: '重跑失败项（3）' }));
  await waitFor(() => expect(calls.some((c) => c.url === '/api/jobs/job_2')).toBe(true));
  expect(calls.filter((c) => c.method === 'POST')).toEqual([
    {
      method: 'POST',
      url: '/api/jobs/job_1/retry',
      body: { indexes: [3], expected_epochs: { 3: 4 }, expected_state: 'failed' },
    },
  ]);
});

it('checks every selected summary before posting and refreshes the list when one changed', async () => {
  const first = {
    ...job,
    state: 'failed',
    failed: 1,
    items: [{ ...job.items![0], state: 'failed', epoch: 1 }],
  };
  const second = { ...first, id: 'job_2', title: '第二话' };
  const updated = { ...second, updated: second.updated + 1, failed: 2, title: '第二话已更新' };
  let latest = second;
  const calls = mockFetch({
    'GET /api/jobs': () => [first, latest],
    'GET /api/jobs/job_1': first,
    'GET /api/jobs/job_2': () => (latest = updated),
  });
  renderWithProviders(<JobsPage />, '/jobs');
  const rail = within(await screen.findByRole('navigation'));
  for (const row of rail.getAllByRole('button')) fireEvent.click(row, { ctrlKey: true });
  fireEvent.keyDown(rail.getByRole('button', { name: '更多' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '重跑失败项（2）' }));
  expect(await rail.findByText('第二话已更新')).toBeVisible();
  expect(useToasts.getState().items.at(-1)?.text).toBe(i18n.t('jobs.requestChanged'));
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
});

it('refreshes list and detail on a retry conflict without posting again', async () => {
  const failed = {
    ...job,
    state: 'failed',
    failed: 2,
    items: [0, 1].map((idx) => ({ ...job.items![0], idx, state: 'failed', epoch: idx })),
  };
  const updated = { ...failed, title: '最新任务', failed: 1, items: [failed.items[1]] };
  let latest = failed;
  const calls = mockFetch({
    'GET /api/jobs': () => [latest],
    'GET /api/jobs/job_1': () => latest,
    'POST /api/jobs/job_1/retry': () => {
      latest = updated;
      return Response.json({ detail: 'stale', kind: 'job_item_changed' }, { status: 409 });
    },
  });
  renderWithProviders(<JobsPage />, '/jobs');
  fireEvent.click(await screen.findByRole('button', { name: '重跑失败项（2）' }));
  expect(await screen.findByRole('heading', { name: '最新任务' })).toBeVisible();
  expect(within(screen.getByRole('navigation')).getByText('1 项失败')).toBeVisible();
  expect(useToasts.getState().items.at(-1)?.text).toBe(i18n.t('jobs.requestChanged'));
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
    { indexes: [0, 1], expected_epochs: { 0: 0, 1: 1 }, expected_state: 'failed' },
  ]);
});

it('loads generation settings from the jobs page only when opened', async () => {
  const calls = mockFetch({
    'GET /api/jobs': [],
    'GET /api/workshop/queue': { concurrency: 4, auto_concurrency: 2, lane: [] },
    'GET /api/settings': { retry_count: 2, image_channels: [] },
  });
  renderWithProviders(<JobsPage />, '/jobs');
  await screen.findByText('没有任务');
  expect(calls.some((c) => c.url.includes('/queue'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '生成设置' }));
  await waitFor(() =>
    expect(screen.getByRole('spinbutton', { name: '全局默认分幕并发' })).toHaveValue(4),
  );
});

it('opens a linked job outside the recent list instead of the newest job', async () => {
  const calls = mockFetch({
    'GET /api/jobs': [job],
    'GET /api/jobs/older': { ...job, id: 'older', title: '先前送出的请求' },
  });
  renderWithProviders(<JobsPage />, '/jobs?job=older');
  expect(await screen.findByRole('heading', { name: '先前送出的请求' })).toBeVisible();
  expect(calls.some((call) => call.url === '/api/jobs/job_1')).toBe(false);
});

it('reports a missing linked job even when there are no recent jobs', async () => {
  mockFetch({
    'GET /api/jobs': [],
    'GET /api/jobs/missing': new Response(JSON.stringify({ detail: '原任务不存在' }), {
      status: 404,
    }),
  });
  renderWithProviders(<JobsPage />, '/jobs?job=missing');
  expect(await screen.findByRole('alert')).toHaveTextContent('原任务不存在');
});
