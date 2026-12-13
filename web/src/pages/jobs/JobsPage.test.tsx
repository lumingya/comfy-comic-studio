import { screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { job } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import JobsPage from './JobsPage';

afterEach(() => vi.unstubAllGlobals());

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
