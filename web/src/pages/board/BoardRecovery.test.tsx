import { fireEvent, screen, waitFor } from '@testing-library/react';
import { Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmHost } from '../../components/confirm';
import { useToasts } from '../../components/toast';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import BoardTab from './BoardTab';

afterEach(() => {
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
});

function Destination() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

function openBoard(jobs: unknown, receipt: unknown, number = 2, render?: unknown) {
  const doc = {
    ...episode,
    panels: Array.from({ length: number }, (_, i) => ({
      ...episode.panels[0],
      id: 'p' + i,
      order: i,
      locked: false,
      description: '画面 ' + (i + 1),
    })),
    takes: [],
  };
  const calls = mockFetch({
    'GET /api/episodes/ep_1/render-status': jobs,
    'POST /api/episodes/ep_1/render-missing': receipt,
    'POST /api/episodes/ep_1/render': render,
  });
  renderWithProviders(
    <>
      <Routes>
        <Route element={<Outlet context={{ episode: doc, series }} />}>
          <Route path="/" element={<BoardTab />} />
        </Route>
        <Route path="/jobs" element={<Destination />} />
      </Routes>
      <ConfirmHost />
    </>,
    '/?panel=p0',
  );
  return calls;
}

describe('recovering original results from the board', () => {
  it('shows the scheduled attempt and the dependent scene, keeping both requests occupied', async () => {
    const seconds = Math.floor(Date.now() / 1000) + 660;
    const calls = openBoard(
      [
        {
          id: 'waiting',
          owner: 'ep_1',
          state: 'queued',
          items: [
            {
              idx: 0,
              panel_id: 'p0',
              state: 'pending',
              retry_after: seconds,
              error: { kind: 'rate_limited', message: 'HTTP 429' },
            },
            { idx: 1, panel_id: 'p1', state: 'pending', waiting_for: ['p0'] },
          ],
        },
      ],
      null,
    );
    const wait = await screen.findByRole('link', { name: /等待第 1 幕的参考图/ });
    expect(document.querySelector('time')).toHaveAttribute(
      'datetime',
      new Date(seconds * 1000).toISOString(),
    );
    expect(screen.getByText('HTTP 429')).toBeVisible();
    expect(document.querySelector('.take.pending')).toBeNull();
    for (const button of screen.getAllByRole('button', { name: '出图' }))
      expect(button).toBeDisabled();
    fireEvent.click(wait);
    expect(await screen.findByRole('status')).toHaveTextContent(/waiting.*1/);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('refreshes the original job on a stale blank without falling back to an explicit rerun', async () => {
    let reads = 0;
    const calls = openBoard(
      () =>
        ++reads === 1
          ? []
          : [
              {
                id: 'new',
                owner: 'ep_1',
                state: 'running',
                items: [{ idx: 3, panel_id: 'p0', state: 'running' }],
              },
            ],
      null,
      1,
      () => Response.json({ kind: 'job_item_changed' }, { status: 409 }),
    );
    await screen.findByRole('button', { name: '补齐缺图的格（1）' });
    const run = screen.getByRole('button', { name: '出图' });
    fireEvent.click(run);
    await waitFor(() => expect(document.querySelector('.take.pending')).toHaveClass('running'));
    expect(run).toBeDisabled();
    await waitFor(() => expect(useToasts.getState().items[0]?.text).toContain('请求已更新'));
    expect(calls.filter((c) => c.method === 'POST')).toEqual([
      {
        method: 'POST',
        url: '/api/episodes/ep_1/render',
        body: expect.objectContaining({ panel_ids: ['p0'], expected_blank_ids: ['p0'] }),
      },
    ]);
  });

  it('keeps actionable requests separate from empty panels and fills just the idle panel', async () => {
    const calls = openBoard(
      [
        {
          id: 'saved',
          owner: 'ep_1',
          state: 'failed',
          items: [
            {
              idx: 7,
              panel_id: 'p0',
              state: 'failed',
              save_pending: true,
              error: { kind: 'apply_failed', message: '空间不足' },
            },
            {
              idx: 8,
              panel_id: 'p1',
              state: 'failed',
              error: { kind: 'resolved_failed', message: '已人工标记为失败' },
            },
            {
              idx: 9,
              panel_id: 'p2',
              state: 'skipped',
              error: { kind: 'dependency_blocked', message: '前置分幕尚未完成' },
            },
          ],
        },
        {
          id: 'sent',
          owner: 'ep_1',
          state: 'canceled',
          items: [
            {
              idx: 1,
              panel_id: 'p3',
              state: 'canceled',
              error: { kind: 'canceled_after_send', message: '' },
            },
          ],
        },
        {
          id: 'hold',
          owner: 'ep_1',
          state: 'paused',
          items: [{ idx: 2, panel_id: 'p4', state: 'pending' }],
        },
        {
          id: 'other',
          owner: 'ep_2',
          state: 'running',
          items: [{ idx: 0, panel_id: 'p5', state: 'running' }],
        },
      ],
      { job_id: 'new', panel_ids: ['p5'] },
      6,
    );
    const attention = await screen.findByRole('button', { name: '待处理（5）' });
    expect(screen.getByText('画面 1').closest('section')).toHaveFocus();
    expect(screen.getByRole('link', { name: /待保存.*空间不足/ })).toHaveAttribute(
      'href',
      '/jobs?job=saved&item=7',
    );
    expect(screen.getByRole('link', { name: /前置分幕尚未完成/ })).toBeVisible();
    expect(screen.getByRole('link', { name: /发出后已取消/ })).toBeVisible();
    expect(screen.getByRole('link', { name: /已暂停/ })).toBeVisible();
    expect(screen.queryByText(/人工标记/)).toBeNull();
    expect(screen.getByText(/未记录原始错误/)).toBeVisible();
    expect(document.querySelector('.take.pending')).toBeNull();
    expect(screen.getAllByText('还没有候选图')).toHaveLength(1);
    fireEvent.click(attention);
    expect(screen.queryByText('画面 6')).toBeNull();
    expect(screen.queryByRole('button', { name: /补齐缺图|全部生成/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回全部分幕' }));
    fireEvent.click(screen.getByRole('button', { name: '补齐缺图的格（1）' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'POST')).toEqual([
        {
          method: 'POST',
          url: '/api/episodes/ep_1/render-missing',
          body: {
            series_id: 'ser_1',
            panel_ids: ['p5'],
            candidates: null,
            idempotency_key: expect.any(String),
          },
        },
      ]),
    );
  });

  it('opens a late save conflict instead of falling back to an unconditional render', async () => {
    const calls = openBoard([], () =>
      Response.json(
        {
          kind: 'draft_delivery_conflict',
          detail: '已有结果',
          review: { frame_number: 1, job_id: 'original', index: 8, state: 'failed' },
        },
        { status: 409 },
      ),
    );
    fireEvent.click(await screen.findByRole('button', { name: '补齐缺图的格（2）' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看关联任务' }));
    await screen.findByText('/jobs?job=original&item=8');
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([
      '/api/episodes/ep_1/render-missing',
    ]);
  });

  it('does not report an unverified count or enable generation when status cannot load', async () => {
    const calls = openBoard(() => Response.json({ detail: '查询中断' }, { status: 503 }), null);
    await screen.findByText(/查询中断/);
    expect(screen.queryByRole('button', { name: /补齐缺图/ })).toBeNull();
    for (const button of screen.getAllByRole('button', { name: /^出图$|全部生成|补图需先/ }))
      expect(button).toBeDisabled();
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });
});
