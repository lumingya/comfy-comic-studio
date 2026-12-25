import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { JobDetail } from './JobDetail';

afterEach(() => vi.unstubAllGlobals());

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
  fireEvent.click(
    await screen.findByRole('button', { name: i18n.t('jobs.retryFailed', { count: 1 }) }),
  );
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('jobs.resubmit') }));
  await waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1));
  expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
    indexes: [0],
    confirm_uncertain: true,
  });
});
