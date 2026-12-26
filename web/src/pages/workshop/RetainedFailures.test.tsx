import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { Toaster, useToasts } from '../../components/toast';
import { series, job } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import AssemblyTab from './AssemblyTab';
import { productionEpisode, renderItem, renderJob } from './productionFixtures.testdata';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('mio.workshop.seen-render-failures');
  for (const { id } of useToasts.getState().items) useToasts.getState().dismiss(id);
});

function Location() {
  const url = useLocation();
  return <output>{url.pathname + url.search}</output>;
}

function mount({ active = false, epoch = 1, missing = false } = {}) {
  const failed = renderJob('original', 'failed', [
    { ...renderItem(3, 'p1', 'failed', 'HTTP 400'), epoch },
    renderItem(7, 'p1', 'failed', 'HTTP 503'),
    ...(missing ? [renderItem(10, 'p3', 'failed', 'HTTP 429')] : []),
  ]);
  const episode = productionEpisode([failed]);
  episode.panels = Array.from({ length: 6 }, (_, index) => ({
    ...episode.panels[0],
    order: index,
    id: 'p' + index,
    asset_id: missing && index === 3 ? null : 'a' + index,
  }));
  const calls = mockFetch({
    'GET /api/series': [
      {
        ...series,
        status: active ? 'active' : 'draft',
        episode_count: 1,
        panel_count: 6,
        adopted_count: missing ? 5 : 6,
      },
    ],
    'GET /api/workshop/production': [episode],
    'GET /api/workshop/queue': { order: [], lane: [], notices: {} },
    'GET /api/profiles': [],
    'GET /api/settings': {},
    'POST /api/jobs/original/retry': job,
  });
  const { unmount } = renderWithProviders(
    <>
      <AssemblyTab />
      <Toaster />
      <Location />
    </>,
    '/workshop/assembly',
  );
  return { unmount, posts: () => calls.filter((c) => c.method !== 'GET') };
}

it('keeps an active album available after a failed rerun, with the adopted art and exact item', async () => {
  const { posts } = mount({ active: true });
  const alert = within(await screen.findByRole('alert'));
  expect(alert.getByText('第 2 幕 · 生成请求失败')).toBeVisible();
  expect(alert.getByText('HTTP 400')).toBeVisible();
  expect(alert.getByText('已保留采用图')).toBeVisible();
  expect(screen.getByRole('button', { name: '查看画册' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /^(重试失败分幕|开始生成)$/ })).toBeNull();
  fireEvent.click(alert.getByRole('button', { name: '查看失败请求' }));
  expect(screen.getByText('/jobs?job=original&item=3')).toBeVisible();
  expect(posts()).toEqual([]);
});

it('keeps a failed draft out of Clear finished and remembers only the dismissed attempt', async () => {
  const initial = mount();
  await screen.findByRole('alert');
  fireEvent.keyDown(screen.getByRole('button', { name: '更多队列操作' }), { key: 'Enter' });
  const clear = await screen.findByRole('menuitem', { name: '清空已完成' });
  expect(clear).toHaveAttribute('aria-disabled', 'true');
  fireEvent.keyDown(clear, { key: 'Escape' });
  const dismiss = () => fireEvent.click(screen.getByRole('button', { name: '收起本次提醒' }));
  dismiss();
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  expect(screen.getByRole('alert')).toBeVisible();
  dismiss();
  expect(initial.posts()).toEqual([]);
  initial.unmount();
  const second = mount();
  expect(await screen.findByRole('button', { name: '查看画册' })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  second.unmount();
  mount({ epoch: 2 });
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 400');
});

it('filters long chapters without changing frame numbers or including adopted images in a retry', async () => {
  const { posts } = mount({ missing: true });
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('第 2 幕已有采用图，批量重试会跳过');
  expect(screen.queryByRole('button', { name: '收起本次提醒' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: '只看需处理的分幕（2）' }));
  expect(screen.getByText('02')).toBeVisible();
  expect(screen.getByText('04')).toBeVisible();
  expect(screen.queryByText('03')).toBeNull();
  expect(screen.queryByRole('button', { name: /从此幕往后/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试失败分幕' }));
  await waitFor(() =>
    expect(posts()).toEqual([
      {
        method: 'POST',
        url: '/api/jobs/original/retry',
        body: { indexes: [10], expected_epochs: { 10: 1 }, expected_state: 'failed' },
      },
    ]),
  );
});
