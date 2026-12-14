import { fireEvent, screen, within } from '@testing-library/react';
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
  expect(rail.queryByRole('button', { name: '暂停' })).toBeNull();
  fireEvent.keyDown(rail.getByRole('button', { name: '更多' }), { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: '重跑失败项（5）' })).toBeEnabled();
  expect(screen.getByRole('menuitem', { name: '暂停' })).toHaveAttribute('aria-disabled', 'true');
  expect(calls.some((call) => call.method !== 'GET')).toBe(false);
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
