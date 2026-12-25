import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ConfirmHost } from '../../components/confirm';
import { job as runningJob } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { JobDetail } from './JobDetail';
import { ResendReview } from './ResendReview';

afterEach(() => vi.unstubAllGlobals());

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
    { indexes: [2, 3] },
    { indexes: [1], confirm_uncertain: true },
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

it('offers review instead of pause or resume when blocked and keeps a reconciliation miss visible', async () => {
  const job = {
    ...runningJob,
    state: 'blocked',
    blocked: true,
    paused: true,
    items: [{ ...runningJob.items![1], upstream: 'upstream_825' }],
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
  fireEvent.click(dialog.getByRole('button', { name: '去上游对账' }));
  expect(await dialog.findByRole('status')).toHaveTextContent('没有取回结果');
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
    { action: 'reconcile' },
  ]);
});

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
