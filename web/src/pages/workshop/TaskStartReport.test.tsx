import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { keys } from '../../api/keys';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { TaskStartReport } from './TaskStartReport';
import type { TaskReceipt } from './useTaskStarts';

afterEach(() => vi.unstubAllGlobals());

const receipt: TaskReceipt = {
  episodeId: 'ep1',
  title: '雨后',
  frames: new Map([
    ['first', 1],
    ['source&2', 2],
    ['target', 3],
    ['next', 4],
    ['last', 5],
  ]),
  queued: 1,
  skipped: ['target'],
};
const pending = (id: string) => ({
  owner: `panel:${id}`,
  asset_id: '',
  reason: '等待参考幕采用图片',
});

it('links a skipped frame to its unadopted source once and preserves the submission totals', async () => {
  const calls = mockFetch({
    'GET /api/episodes/ep1/panels/target/prompt': {
      references: [
        { ...pending('first'), asset_id: 'adopted' },
        pending('source&2'),
        pending('source&2'),
        { ...pending('first'), owner: 'character:first' },
        pending('removed'),
        pending('target'),
      ],
    },
  });
  const failure = { error: new ApiError('未提交', 409), batch: ['next'], remaining: 1 };
  renderWithProviders(<TaskStartReport report={[{ ...receipt, failure }]} onClose={vi.fn()} />);

  expect(await screen.findByText('第 3 幕需要第 2 幕的采用图')).toBeVisible();
  expect(screen.getByRole('link')).toHaveAccessibleName('查看第 2 幕');
  expect(screen.getByRole('link')).toHaveAttribute(
    'href',
    '/workshop/assembly/ep1/board?panel=source%262',
  );
  expect(screen.getAllByText('已排队 1 幕')).toHaveLength(2);
  expect(screen.getByText('已跳过 1 幕')).toBeVisible();
  expect(screen.getByText('已跳过第 3 幕')).toBeVisible();
  expect(screen.getByText('未提交 2 幕')).toBeVisible();
  expect(calls).toEqual([{ method: 'GET', url: '/api/episodes/ep1/panels/target/prompt' }]);
});

it('reads at most four skipped frames across the report and resolves references per episode', async () => {
  const calls = mockFetch({
    'GET /api/episodes/ep1/panels/target/prompt': { references: [] },
    'GET /api/episodes/ep1/panels/next/prompt': { references: [pending('first')] },
    'GET /api/episodes/ep2/panels/target/prompt': {
      references: [pending('first'), pending('source&2')],
    },
    'GET /api/episodes/ep2/panels/next/prompt': { references: [] },
  });
  const report = [
    { ...receipt, skipped: ['target', 'next'] },
    {
      ...receipt,
      episodeId: 'ep2',
      title: '归途',
      frames: new Map(receipt.frames).set('first', 2).set('source&2', 1),
      skipped: ['target', 'next', 'last'],
    },
  ];
  render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TaskStartReport report={report} onClose={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>
    </StrictMode>,
  );

  const first = within(screen.getByText('雨后').closest('li')!);
  const second = within(screen.getByText('归途').closest('li')!);
  expect(await first.findByText('第 4 幕需要第 1 幕的采用图')).toBeVisible();
  expect(first.getAllByRole('link')).toHaveLength(1);
  expect(await second.findByText('第 3 幕需要第 2 幕的采用图')).toBeVisible();
  expect(second.getByText('第 3 幕需要第 1 幕的采用图')).toBeVisible();
  expect(second.getByRole('link', { name: '查看第 2 幕' })).toHaveAttribute(
    'href',
    '/workshop/assembly/ep2/board?panel=first',
  );
  expect(second.getByText('已跳过第 3、4、5 幕')).toBeVisible();
  expect(screen.getByText('已跳过 5 幕')).toBeVisible();
  expect(calls.map(({ method, url }) => `${method} ${url}`).sort()).toEqual([
    'GET /api/episodes/ep1/panels/next/prompt',
    'GET /api/episodes/ep1/panels/target/prompt',
    'GET /api/episodes/ep2/panels/next/prompt',
    'GET /api/episodes/ep2/panels/target/prompt',
  ]);
});

it('groups several skipped frames behind a single source without assuming it has candidates', async () => {
  mockFetch({
    'GET /api/episodes/ep1/panels/target/prompt': { references: [pending('first')] },
    'GET /api/episodes/ep1/panels/next/prompt': { references: [pending('first')] },
  });
  renderWithProviders(
    <TaskStartReport report={[{ ...receipt, skipped: ['target', 'next'] }]} onClose={vi.fn()} />,
  );
  expect(await screen.findByText('第 3、4 幕需要第 1 幕的采用图')).toBeVisible();
  expect(screen.getByRole('link')).toHaveAccessibleName('查看第 1 幕');
  expect(screen.queryByText(/展开分幕进度/)).toBeNull();
});

it('keeps the original skip message on a failed read without retrying or showing stale links', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
  const key = keys.prompt('ep1', 'target');
  client.setQueryData(key, { references: [pending('source&2')] });
  const calls = mockFetch({
    'GET /api/episodes/ep1/panels/target/prompt': Response.json({}, { status: 503 }),
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TaskStartReport report={[receipt]} onClose={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(screen.queryByRole('link')).toBeNull();
  await waitFor(() => expect(client.getQueryState(key)?.status).toBe('error'));
  expect(screen.getByText('已跳过第 3 幕')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
  expect(calls).toHaveLength(1);
});

it('does not read prompts for an unconfirmed batch without skipped frames', () => {
  mockFetch({});
  const failure = { error: new Error('连接中断'), batch: ['target'], remaining: 0 };
  renderWithProviders(
    <TaskStartReport report={[{ ...receipt, skipped: [], failure }]} onClose={vi.fn()} />,
  );

  expect(screen.getByText('待核对 1 幕')).toBeVisible();
  expect(screen.getByRole('link', { name: '去任务列表核对' })).toHaveAttribute('href', '/jobs');
  expect(fetch).not.toHaveBeenCalled();
});
