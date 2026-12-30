import { useQueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import * as clipboard from '../../app/clipboard';
import i18n from '../../i18n';
import { ConfirmHost } from '../../components/confirm';
import { useToasts } from '../../components/toast';
import { job as runningJob } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { JobDetail } from './JobDetail';
import { ResendReview } from './ResendReview';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
});

it('requeues only failed requests and reflects the paused queue without a socket', async () => {
  const paused = {
    ...runningJob,
    state: 'paused',
    paused: true,
    blocked: false,
    error: '连续失败 1 项，已暂停。',
    items: [
      {
        idx: 0,
        state: 'failed',
        label: '远景',
        error: { kind: 'cloud_error', message: 'HTTP 503' },
      },
      { idx: 1, state: 'pending', label: '近景' },
    ],
  };
  let latest = paused;
  const calls = mockFetch({
    'GET /api/jobs/job_1': () => latest,
    'POST /api/jobs/job_1/retry': () =>
      (latest = {
        ...paused,
        items: paused.items.map(({ idx, label }) => ({ idx, label, state: 'pending' })),
      }),
  });
  renderWithProviders(<JobDetail id="job_1" />);
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('队列里的 1 项'));
  expect(screen.getByText('近景').closest('tr')).toHaveTextContent('已暂停');
  fireEvent.click(screen.getByRole('button', { name: '失败项重新排队（1）' }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('队列里的 2 项'));
  expect(screen.getByRole('button', { name: '继续派发' })).toBeEnabled();
  expect(calls.filter((c) => c.method === 'POST')).toEqual([
    { method: 'POST', url: '/api/jobs/job_1/retry', body: { indexes: [0] } },
  ]);
});

const pendingSave = {
  ...runningJob,
  state: 'failed',
  failed: 1,
  pending_saves: 1,
  items: [
    { idx: 0, state: 'complete', label: '远景', attempts: 1, epoch: 0 },
    {
      idx: 1,
      state: 'failed',
      label: '近景',
      attempts: 1,
      epoch: 0,
      save_status: 'ready',
      error: { kind: 'apply_failed', message: '空间不足' },
    },
  ],
};

it('saves the returned result for the exact attempt and refreshes without a socket', async () => {
  let saved = false;
  const complete = {
    ...pendingSave,
    state: 'completed',
    failed: 0,
    pending_saves: 0,
    items: pendingSave.items.map((item) => ({
      ...item,
      state: 'complete',
      error: null,
      save_status: undefined,
    })),
  };
  const calls = mockFetch({
    'GET /api/jobs/job_1': () => (saved ? complete : pendingSave),
    'POST /api/jobs/job_1/items/1/replay-result': () => {
      saved = true;
      return complete;
    },
  });
  renderWithProviders(<JobDetail id="job_1" />);
  fireEvent.click(await screen.findByRole('button', { name: '重新保存第 2 项' }));
  await screen.findByText('成功 2/2');
  expect(useToasts.getState().items.at(-1)?.text).toBe('第 2 项已保存。');
  expect(screen.queryByText('空间不足')).toBeNull();
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([
    '/api/jobs/job_1/items/1/replay-result?expected_epoch=0',
  ]);
});

it('reports a failed local save even after HTTP success, without reissuing generation', async () => {
  const calls = mockFetch({
    'GET /api/jobs/job_1': pendingSave,
    'POST /api/jobs/job_1/items/1/replay-result': pendingSave,
  });
  renderWithProviders(<JobDetail id="job_1" />);
  const button = await screen.findByRole('button', { name: '重新保存第 2 项' });
  fireEvent.click(button);
  await waitFor(() => expect(useToasts.getState().items.at(-1)?.text).toMatch(/第 2 项仍未保存/));
  expect(button).toBeEnabled();
  expect(screen.getByText('空间不足')).toBeVisible();
  expect(screen.queryByRole('button', { name: /重跑失败项/ })).toBeNull();
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
});

it('refreshes an outdated save and leaves unavailable results out of individual and batch retries', async () => {
  let changed = false;
  const latest = {
    ...pendingSave,
    failed: 3,
    items: [
      { ...pendingSave.items[1], epoch: 1, save_status: 'unavailable' },
      ...[2, 3].map((idx) => ({ idx, label: '灯塔', epoch: 3, attempts: 1, state: 'failed' })),
    ],
  };
  const calls = mockFetch({
    'GET /api/jobs/job_1': () => (changed ? latest : pendingSave),
    'POST /api/jobs/job_1/items/1/replay-result': () => {
      changed = true;
      return Response.json({ detail: 'stale', kind: 'job_item_changed' }, { status: 409 });
    },
    'POST /api/jobs/job_1/retry': latest,
  });
  renderWithProviders(<JobDetail id="job_1" />);
  fireEvent.click(await screen.findByRole('button', { name: '重新保存第 2 项' }));
  expect(await screen.findByText(/请检查原执行器/)).toBeVisible();
  expect(useToasts.getState().items.at(-1)?.text).toBe(i18n.t('jobs.requestChanged'));
  expect(screen.queryByRole('button', { name: /重新保存第|重试第 2 项/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重跑失败项（2）' }));
  await waitFor(() =>
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      undefined,
      { indexes: [2, 3], expected_epochs: { 2: 3, 3: 3 }, expected_state: 'failed' },
    ]),
  );
});

it('separates the failure decision from the upstream reason, including historical items', async () => {
  mockFetch({
    'GET /api/jobs/job_failed': {
      id: 'job_failed',
      kind: 'cloud.render',
      title: 'Harbour',
      state: 'failed',
      items: [
        {
          idx: 0,
          state: 'failed',
          attempts: 1,
          label: 'Harbour',
          error: { kind: 'resolved_failed', message: '已人工标记为失败' },
        },
        {
          idx: 1,
          state: 'failed',
          attempts: 1,
          label: 'Lighthouse',
          error: {
            kind: 'cloud_error',
            message: 'HTTP 502',
            detail: { provider_code: 'busy' },
            resolution: { action: 'failed', source: 'api_v2' },
          },
        },
      ],
    },
  });
  renderWithProviders(<JobDetail id="job_failed" />);
  expect(await screen.findByText('由开放 API 确认为失败')).toBeVisible();
  expect(screen.getByText('busy').parentElement).toHaveTextContent('HTTP 502');
  expect(screen.getByText(/未记录原始错误/)).toBeVisible();
  expect(screen.queryByText(/已人工/)).toBeNull();
});

it('shows the upcoming retry, provider code and local time without offering another submission', async () => {
  const retryAfter = Math.floor(Date.now() / 1000) + 60;
  mockFetch({
    'GET /api/jobs/job_wait': {
      id: 'job_wait',
      kind: 'cloud.render',
      title: 'Harbour',
      state: 'queued',
      items: [
        {
          idx: 0,
          label: 'Lighthouse',
          state: 'pending',
          attempts: 2,
          auto_retries: 2,
          max_retries: 3,
          retry_after: retryAfter,
          error: {
            message: 'HTTP 429',
            kind: 'rate_limited',
            detail: { provider_code: 'busy_now' },
          },
        },
      ],
    },
  });
  renderWithProviders(<JobDetail id="job_wait" />);
  expect(await screen.findByText('等待重试')).toBeInTheDocument();
  expect(screen.getByText('busy_now')).toBeInTheDocument();
  expect(screen.getByText(/待自动重试 2\/3/).querySelector('time')).toHaveAttribute(
    'datetime',
    new Date(retryAfter * 1000).toISOString(),
  );
  expect(screen.queryByRole('button', { name: /重跑失败项/ })).toBeNull();
});

it('hides an identical HTTP code and the retry deadline while paused', async () => {
  mockFetch({
    'GET /api/jobs/job_paused': {
      id: 'job_paused',
      kind: 'cloud.render',
      title: 'Harbour',
      state: 'paused',
      paused: true,
      items: [
        {
          idx: 0,
          label: 'Lighthouse',
          state: 'pending',
          attempts: 1,
          auto_retries: 1,
          max_retries: 3,
          retry_after: Date.now() / 1000 + 600,
          error: {
            message: 'HTTP 429 · 限流',
            kind: 'rate_limited',
            detail: { provider_code: '429' },
          },
        },
      ],
    },
  });
  renderWithProviders(<JobDetail id="job_paused" />);
  expect(await screen.findByText('HTTP 429 · 限流')).toBeInTheDocument();
  expect(screen.queryByText('429')).toBeNull();
  expect(document.querySelector('.item-pending time')).toBeNull();
});

it('asks before retrying a canceled item whose upstream result is unknown', async () => {
  const job = {
    id: 'job_1',
    kind: 'fixture',
    title: 'Fixture',
    state: 'canceled',
    items: [{ idx: 0, label: 'Fixture', state: 'canceled', sent: true, attempts: 1 }],
  };
  const calls = mockFetch({
    'GET /api/jobs/job_1': job,
    'POST /api/jobs/job_1/retry': job,
  });
  renderWithProviders(<JobDetail id="job_1" />);
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('jobs.reviewSent') }));
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  expect(
    screen.getByRole('button', { name: i18n.t('jobs.resendSelected', { count: 0 }) }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: /Fixture/ }));
  fireEvent.click(
    screen.getByRole('button', { name: i18n.t('jobs.resendSelected', { count: 1 }) }),
  );
  await waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1));
  expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
    indexes: [0],
    confirm_uncertain: true,
  });
});

it('keeps unsent items separate and only resubmits the sent item the user reviewed', async () => {
  const job = {
    ...runningJob,
    state: 'canceled',
    canceled: true,
    items: ['海岸', '灯塔', '礁石', '渔船'].map((label, idx) => ({
      ...runningJob.items![0],
      idx,
      epoch: idx + 2,
      label,
      state: 'canceled',
      sent: idx < 2,
      upstream: idx === 0 ? 'upstream_823' : null,
      error: idx === 1 ? { kind: 'cloud_error', message: 'HTTP 502' } : null,
    })),
  };
  const calls = mockFetch({
    'GET /api/jobs/job_1': job,
    'POST /api/jobs/job_1/retry': job,
  });
  renderWithProviders(<JobDetail id="job_1" />);
  fireEvent.click(await screen.findByRole('button', { name: '仅运行未发出项（2）' }));
  await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
  const review = screen.getByRole('button', { name: /核对并选择重发/ });
  await waitFor(() => expect(review).toBeEnabled());
  fireEvent.click(review);
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getAllByRole('checkbox')).toHaveLength(2);
  expect(dialog.getByText('upstream_823')).toBeVisible();
  expect(dialog.getByText('HTTP 502')).toBeVisible();
  fireEvent.click(dialog.getByRole('checkbox', { name: /灯塔/ }));
  fireEvent.click(dialog.getByRole('button', { name: '确认重发（1）' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
    { indexes: [2, 3], expected_epochs: { 2: 4, 3: 5 }, expected_state: 'canceled' },
    {
      indexes: [1],
      expected_epochs: { 1: 3 },
      expected_state: 'canceled',
      confirm_uncertain: true,
    },
  ]);
});

it('drops the check mark if a new attempt at the same index was canceled', () => {
  const item = { ...runningJob.items![0], state: 'canceled' as const, sent: true };
  const review = (epoch: number) => (
    <ResendReview items={[{ ...item, epoch }]} busy={false} onSubmit={vi.fn()} onCancel={vi.fn()} />
  );
  const { rerender } = renderWithProviders(review(4));
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.getByRole('button', { name: '确认重发（1）' })).toBeEnabled();
  rerender(review(5));
  expect(screen.getByRole('checkbox')).not.toBeChecked();
  expect(screen.getByRole('button', { name: '确认重发（0）' })).toBeDisabled();
});

function uncertainAttempt(epoch: number) {
  return {
    ...runningJob,
    state: 'blocked',
    blocked: true,
    items: [
      {
        ...runningJob.items![1],
        epoch,
        recovery: 'history' as const,
        upstream: `request-${epoch}`,
      },
    ],
  };
}

it.each([
  ['核对第 2 项', 'Escape'],
  ['核对', 'close button'],
])('returns to %s after dismissing review with %s', async (label, dismiss) => {
  const user = userEvent.setup();
  const calls = mockFetch({ 'GET /api/jobs/job_1': uncertainAttempt(1) });
  renderWithProviders(<JobDetail id="job_1" />);
  const opener = await screen.findByRole('button', { name: label });
  opener.focus();
  await user.keyboard('{Enter}');
  const dialog = within(await screen.findByRole('dialog'));
  const close = dialog.getByRole('button', { name: '关闭' });
  expect(close).toHaveFocus();
  await user.click(dialog.getByRole('checkbox'));
  const resend = dialog.getByRole('button', { name: '确认重发' });
  expect(resend).toBeEnabled();
  resend.focus();
  if (dismiss === 'Escape') await user.keyboard('{Escape}');
  else await user.click(close);
  await waitFor(() => expect(opener).toHaveFocus());
  await user.keyboard('{Enter}');
  const reopened = within(await screen.findByRole('dialog'));
  expect(reopened.getByRole('checkbox')).not.toBeChecked();
  expect(reopened.getByRole('button', { name: '确认重发' })).toBeDisabled();
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
});

it('closes review if a live update replaces the request at the same index', async () => {
  const calls = mockFetch({ 'GET /api/jobs/job_1': uncertainAttempt(1) });
  let publishUpdate!: () => void;
  function Detail() {
    const client = useQueryClient();
    publishUpdate = () => {
      client.setQueryData(keys.job('job_1'), uncertainAttempt(3));
    };
    return <JobDetail id="job_1" />;
  }
  renderWithProviders(<Detail />);
  fireEvent.click(await screen.findByRole('button', { name: '核对第 2 项' }));
  expect(await screen.findByRole('dialog')).toBeVisible();
  act(() => publishUpdate());
  expect(await screen.findByText('request-3')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(useToasts.getState().items.at(-1)?.text).toBe(i18n.t('jobs.requestChanged'));
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
});

it.each([
  ['标记失败', 'failed'],
  ['查询并取回结果', 'reconcile'],
  ['确认重发', 'resubmit'],
])(
  'checks the reviewed attempt when choosing %s and refreshes a stale decision',
  async (label, action) => {
    let latest = uncertainAttempt(1);
    const calls = mockFetch({
      'GET /api/jobs/job_1': () => latest,
      'POST /api/jobs/job_1/items/1/resolve': () => {
        latest = uncertainAttempt(3);
        return Response.json({ detail: 'stale', kind: 'job_item_changed' }, { status: 409 });
      },
    });
    renderWithProviders(<JobDetail id="job_1" />);
    fireEvent.click(await screen.findByRole('button', { name: '核对第 2 项' }));
    const dialog = within(await screen.findByRole('dialog'));
    const choice = dialog.getByRole('button', { name: label });
    if (action === 'resubmit') {
      expect(choice).toBeDisabled();
      fireEvent.click(dialog.getByRole('checkbox', { name: /我已核对/ }));
      expect(choice).toBeEnabled();
    }
    fireEvent.click(choice);
    expect(await screen.findByText('request-3')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useToasts.getState().items.map((item) => item.text)).toEqual([
      i18n.t('jobs.requestChanged'),
    ]);
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      { action, expected_epoch: 1 },
    ]);
  },
);

it('does not flag a successful review as a conflict when its own refresh changes state', async () => {
  let resolved = false;
  const latest = () =>
    resolved
      ? { ...runningJob, items: [{ ...runningJob.items![1], epoch: 1, state: 'failed' }] }
      : uncertainAttempt(1);
  mockFetch({
    'GET /api/jobs/job_1': latest,
    'POST /api/jobs/job_1/items/1/resolve': () => {
      resolved = true;
      return latest();
    },
  });
  renderWithProviders(<JobDetail id="job_1" />);
  fireEvent.click(await screen.findByRole('button', { name: '核对第 2 项' }));
  fireEvent.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: '标记失败' }),
  );
  expect(await screen.findByRole('button', { name: '重跑失败项（1）' })).toBeEnabled();
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveFocus());
  expect(useToasts.getState().items).toHaveLength(0);
});

it('offers review instead of pause or resume when blocked and keeps a reconciliation miss visible', async () => {
  const job = {
    ...runningJob,
    state: 'blocked',
    blocked: true,
    paused: true,
    items: [{ ...runningJob.items![1], recovery: 'history', upstream: 'upstream_825' }],
  };
  const calls = mockFetch({
    'GET /api/jobs/job_1': job,
    'POST /api/jobs/job_1/items/1/resolve': job,
  });
  renderWithProviders(<JobDetail id="job_1" />);
  expect(await screen.findByText('upstream_825')).toBeVisible();
  expect(screen.queryByRole('button', { name: /暂停派发|继续派发|重跑失败/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '核对第 2 项' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText('服务重启，结果未确认')).toBeVisible();
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: '查询并取回结果' }));
  expect(await dialog.findByRole('status')).toHaveTextContent('没有取回结果');
  expect(dialog.getByRole('checkbox')).not.toBeChecked();
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
    { action: 'reconcile' },
  ]);
});

it('reviews the linked cloud request and copies only its receipt, keeping held rows distinct', async () => {
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(undefined);
  const job = uncertainAttempt(2);
  const calls = mockFetch({
    'GET /api/jobs/job_1': {
      ...job,
      kind: 'cloud.render',
      items: [
        { idx: 0, state: 'pending', label: '后续分幕' },
        ...job.items,
        {
          ...job.items[0],
          idx: 2,
          recovery: 'manual',
          upstream: 'cloud-002',
          label: '远海',
          input: {
            request: { channel_id: 'channel_a', model: 'model_a', prompt: 'private draft' },
          },
          error: {
            kind: 'cloud_error',
            message: 'HTTP 502',
            detail: { provider_code: 'gateway_timeout' },
          },
        },
      ],
    },
  });
  renderWithProviders(<JobDetail id="job_1" />, '/jobs?job=job_1&item=2');
  expect((await screen.findByText('后续分幕')).closest('tr')).toHaveTextContent('暂缓派发');
  fireEvent.click(screen.getByRole('button', { name: '核对第 3 项' }));
  const dialog = within(await screen.findByRole('dialog', { name: /核对结果 · 远海/ }));
  expect(dialog.getByText(/无法自动查回/)).toBeVisible();
  expect(dialog.queryByRole('button', { name: '查询并取回结果' })).toBeNull();
  expect(dialog.getByRole('button', { name: '确认重发' })).toBeDisabled();
  fireEvent.click(dialog.getByRole('button', { name: '复制核对信息' }));
  await waitFor(() => expect(copy).toHaveBeenCalledOnce());
  const receipt = copy.mock.calls[0][0];
  for (const value of ['cloud-002', 'gateway_timeout', 'model_a', 'channel_a']) {
    expect(receipt).toContain(value);
  }
  expect(receipt).not.toMatch(/private draft|request-2/);
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
});

it.each(['local', 'unavailable'])(
  'avoids replacing an existing result during %s recovery',
  async (recovery) => {
    const attempt = uncertainAttempt(4);
    const job = { ...attempt, items: [{ ...attempt.items[0], recovery }] };
    const calls = mockFetch({
      'GET /api/jobs/job_1': job,
      'POST /api/jobs/job_1/items/1/resolve': job,
    });
    renderWithProviders(<JobDetail id="job_1" />);
    fireEvent.click(await screen.findByRole('button', { name: '核对第 2 项' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.queryByRole('button', { name: /标记失败|确认重发|查询并取回结果/ })).toBeNull();
    if (recovery === 'unavailable') {
      expect(dialog.getByText(/检查原执行器/)).toBeVisible();
      expect(dialog.queryByRole('button', { name: '尝试恢复' })).toBeNull();
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
      return;
    }
    fireEvent.click(dialog.getByRole('button', { name: '尝试恢复' }));
    expect(await dialog.findByRole('status')).toHaveTextContent('没有重发请求');
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      { action: 'reconcile', expected_epoch: 4 },
    ]);
  },
);

it('refreshes detail without a socket and confirms cancellation through More', async () => {
  let latest = runningJob;
  const calls = mockFetch({
    'GET /api/jobs/job_1': () => latest,
    'POST /api/jobs/job_1/pause': () => (latest = { ...latest, paused: true }),
    'POST /api/jobs/job_1/cancel': () =>
      (latest = { ...latest, state: 'canceled', canceled: true, items: [] }),
  });
  renderWithProviders(
    <>
      <JobDetail id="job_1" />
      <ConfirmHost />
    </>,
  );
  fireEvent.click(await screen.findByRole('button', { name: '暂停派发' }));
  expect(await screen.findByRole('button', { name: '继续派发' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '取消任务…' })).toBeNull();
  fireEvent.keyDown(screen.getByRole('button', { name: '更多任务操作' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '取消任务…' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/未返回的结果会被丢弃/)).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  fireEvent.click(dialog.getByRole('button', { name: '确认取消任务' }));
  expect(await screen.findByText('已取消')).toBeVisible();
  expect(screen.queryByRole('button', { name: '继续派发' })).toBeNull();
});
