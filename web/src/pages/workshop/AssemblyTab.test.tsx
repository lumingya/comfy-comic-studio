import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/utils';
import AssemblyTab from './AssemblyTab';

const queue = { order: [], lane: [], notices: {}, auto_concurrency: 2 };

afterEach(() => vi.unstubAllGlobals());

it('places one creation button in the confirmed empty state', async () => {
  mockFetch({ 'GET /api/series': [], 'GET /api/workshop/queue': queue });
  renderWithProviders(<AssemblyTab />, '/workshop/assembly');
  const empty = await screen.findByRole('region', { name: '还没有生成任务' });
  expect(screen.getAllByRole('button', { name: '新建生成任务' })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '按顺序开始生成' })).toBeNull();
  expect(screen.queryByRole('button', { name: '更多队列操作' })).toBeNull();
  fireEvent.click(within(empty).getByRole('button', { name: '新建生成任务' }));
  const dialog = await screen.findByRole('dialog', { name: '新建生成任务' });
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(screen.getByRole('region', { name: '还没有生成任务' })).toBe(empty);
});

it('keeps a queue connection error distinct from an empty list and lets the user retry', async () => {
  let restore = false;
  mockFetch({
    'GET /api/series': [],
    'GET /api/workshop/queue': () =>
      restore ? queue : Response.json({ detail: 'queue offline' }, { status: 503 }),
  });
  renderWithProviders(<AssemblyTab />, '/workshop/assembly');
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('queue offline');
  expect(screen.queryByText(/0 个生成任务/)).toBeNull();
  expect(screen.queryByText('还没有生成任务')).toBeNull();
  restore = true;
  fireEvent.click(within(error).getByRole('button', { name: '重试' }));
  await screen.findByRole('region', { name: '还没有生成任务' });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('does not present an unreadable queue as empty', async () => {
  mockFetch({
    'GET /api/series': [],
    'GET /api/workshop/queue': { ...queue, fault: 'temporary storage failure' },
  });
  renderWithProviders(<AssemblyTab />, '/workshop/assembly');
  expect(await screen.findByText(/temporary storage failure/)).toBeInTheDocument();
  expect(screen.queryByText('还没有生成任务')).toBeNull();
});
