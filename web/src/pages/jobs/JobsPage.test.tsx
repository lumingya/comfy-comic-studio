import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { job } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import JobsPage from './JobsPage';

afterEach(() => vi.unstubAllGlobals());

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

it('checks each job again and only retries confirmed failures by index', async () => {
  const first = { ...job, state: 'blocked', blocked: true, failed: 1, uncertain: 1 };
  const second = { ...job, id: 'job_2', title: '第二话', state: 'failed', failed: 2 };
  const calls = mockFetch({
    'GET /api/jobs': [first, second],
    'GET /api/jobs/job_1': {
      ...first,
      items: ['skipped', 'uncertain', 'canceled', 'failed'].map((state, idx) => ({
        ...job.items![0],
        state,
        idx,
      })),
    },
    'GET /api/jobs/job_2': { ...second, items: [{ ...job.items![0], state: 'complete' }] },
    'POST /api/jobs/job_1/retry': first,
  });
  renderWithProviders(<JobsPage />, '/jobs');
  const rail = within(await screen.findByRole('navigation'));
  expect(rail.getByText('1 项待核对')).toBeVisible();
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
    { method: 'POST', url: '/api/jobs/job_1/retry', body: { indexes: [3] } },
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
