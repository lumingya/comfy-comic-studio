import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assetUrl } from '../../api/client';
import { useLive, type PanelRequest } from '../../api/jobs';
import type { Episode } from '../../api/types';
import { useUI } from '../../app/ui-store';
import { useToasts } from '../../components/toast';
import { episode, series, take } from '../../test/fixtures';
import { renderWithProviders } from '../../test/utils';
import BoardTab from './BoardTab';

const actions = vi.hoisted(() => ({
  mutate: vi.fn(),
  mutateAsync: vi.fn(),
  render: vi.fn(),
  fill: vi.fn(),
}));
let ep: Episode;
let pending: Record<string, PanelRequest[]>;
vi.mock('./useFillPanels', () => ({
  useFillPanels: () => ({ mutate: actions.fill, isPending: false }),
}));
let checking: boolean;
vi.mock('../episode/EpisodePage', () => ({ useEpisodeContext: () => ({ episode: ep, series }) }));
vi.mock('../../api/production', () => ({
  useRender: () => ({ mutate: actions.render, isPending: false }),
}));
vi.mock('../../api/series', () => ({
  useTakeAction: () => ({ mutate: actions.mutate, mutateAsync: actions.mutateAsync }),
}));
vi.mock('../../api/jobs', async (original) => ({
  ...(await original<typeof import('../../api/jobs')>()),
  // Like the real hook, reconstruct active records on every render.
  usePanelRequests: () => ({ byPanel: structuredClone(pending), checking }),
}));
vi.mock('../../api/client', async (original) => {
  const client = await original<typeof import('../../api/client')>();
  return { ...client, assetUrl: vi.fn(client.assetUrl) };
});

beforeEach(() => {
  vi.clearAllMocks();
  useUI.setState({ showRejected: false });
  pending = {};
  checking = false;
  ep = {
    ...structuredClone(episode),
    panels: Array.from({ length: 3 }, (_, index) => ({
      ...structuredClone(episode.panels[0]),
      id: `p${index}`,
      order: index,
      description: `Panel ${index + 1}`,
    })),
    takes: Array.from({ length: 12 }, (_, index) => ({
      ...take(`t${index}`, `p${Math.floor(index / 4)}`, 'candidate'),
      created_at: `2026-11-16T10:00:${String(index).padStart(2, '0')}`,
    })),
  };
});

const cards = () => [...document.querySelectorAll<HTMLElement>('.take[data-selection-id]')];
const selected = () => cards().filter((card) => card.getAttribute('aria-selected') === 'true');
const thumbnailsRendered = () =>
  vi.mocked(assetUrl).mock.calls.filter(([, width]) => width === 480);
const imageButton = (card: HTMLElement) => card.querySelector<HTMLButtonElement>('.take-image')!;
const loadPreviews = () => {
  for (const image of document.querySelectorAll('#board-zoom img[data-status="loading"]'))
    fireEvent.load(image);
};
const expectComparison = (reference: string, candidate: string) => {
  expect(screen.getByRole('img', { name: '固定候选' })).toHaveAttribute(
    'src',
    expect.stringContaining(`asset_${reference}`),
  );
  expect(screen.getByRole('img', { name: '浏览候选' })).toHaveAttribute(
    'src',
    expect.stringContaining(`asset_${candidate}`),
  );
};

describe('candidate board updates', () => {
  it('refreshes a queued card when only its dependencies or retry time change', () => {
    const base = { jobId: 'j', idx: 2, state: 'pending' as const };
    pending.p2 = [{ ...base, waitingFor: ['p0'] }];
    const view = renderWithProviders(<BoardTab />);
    expect(screen.getByText('等待第 1 幕的参考图')).toBeVisible();
    pending.p2 = [{ ...base, waitingFor: ['p1'] }];
    view.rerender(<BoardTab />);
    expect(screen.getByText('等待第 2 幕的参考图')).toBeVisible();
    for (const retryAfter of [Date.now() / 1000 + 180, Date.now() / 1000 + 360]) {
      pending.p2 = [{ ...base, retryAfter }];
      view.rerender(<BoardTab />);
      expect(screen.getByText(/后自动重试/)).toHaveAttribute(
        'datetime',
        new Date(retryAfter * 1000).toISOString(),
      );
    }
    pending.p2 = [base];
    view.rerender(<BoardTab />);
    expect(screen.queryByText(/后自动重试/)).toBeNull();
    expect(document.querySelector('.take.pending')).toBeInTheDocument();
  });

  it('excludes deleted panels retained for recovery from the adoption count', () => {
    ep.takes[0].status = 'adopted';
    ep.takes[4].status = 'adopted';
    ep.panels = ep.panels.slice(1);
    renderWithProviders(<BoardTab />);
    expect(screen.getByText('已采用 1/2 格')).toBeVisible();
    expect(cards()).toHaveLength(8);
  });

  it('marks previous drafts until the creator adopts them', () => {
    ep.takes[0].parameter_snapshot = { previous_draft: true };
    ep.takes[1].parameter_snapshot = { previous_draft: true };
    ep.takes[1].status = 'adopted';
    renderWithProviders(<BoardTab />);
    expect(screen.getByText('旧稿候选').closest('figure')).toHaveAttribute(
      'data-selection-id',
      't0',
    );
  });

  it('reveals hidden rejects from the keyboard and keeps focus in the initiating panel', async () => {
    const user = userEvent.setup();
    ep.takes = [
      take('chosen', 'p0', 'adopted'),
      take('other', 'p0', 'rejected'),
      take('first', 'p1', 'rejected'),
      take('second', 'p1', 'rejected'),
      { ...take('variant', 'p1', 'rejected'), variant_id: 'winter' },
    ];
    renderWithProviders(<BoardTab />);
    const toggle = screen.getByRole('switch', { name: '显示弃用的候选' });
    const reveal = screen.getByRole('button', { name: '显示弃用的候选' });
    const panel = within(reveal.closest('section')!);
    expect(reveal).toHaveAccessibleDescription('已隐藏 2 张弃用图');
    expect(panel.getByText('已隐藏 2 张弃用图')).toBeVisible();
    expect(screen.getByText('还没有候选图').closest('section')).toHaveAttribute(
      'data-board-panel',
      'p2',
    );
    panel.getByRole('button', { name: '出图' }).focus();
    await user.tab();
    expect(reveal).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(toggle).toBeChecked();
    expect(reveal).not.toBeInTheDocument();
    expect(panel.getAllByRole('button', { name: '查看大图' })[0]).toHaveFocus();
    expect(screen.getAllByRole('button', { name: '撤销弃用' })).toHaveLength(3);
    expect(screen.getByText('已采用 1/3 格')).toBeVisible();
    expect(actions.mutate).not.toHaveBeenCalled();
    expect(actions.mutateAsync).not.toHaveBeenCalled();
    await user.click(toggle);
    expect(panel.getByText('已隐藏 2 张弃用图')).toBeVisible();
    expect(cards()).toHaveLength(1);
  });

  it('gives live progress precedence over the hidden take notice', ({ onTestFinished }) => {
    ep.panels = ep.panels.slice(0, 1);
    ep.takes = [take('discarded', 'p0', 'rejected')];
    pending.p0 = [{ jobId: 'job', idx: 0, state: 'running' }];
    const { progress } = useLive.getState();
    useLive.setState({ progress: { 'job:0': 0.42 } });
    onTestFinished(() => useLive.setState({ progress }));
    const view = renderWithProviders(<BoardTab />);
    expect(screen.getByText('42%')).toBeVisible();
    expect(screen.queryByText(/已隐藏|还没有候选图/)).toBeNull();
    expect(screen.queryByRole('button', { name: '显示弃用的候选' })).toBeNull();

    pending = {};
    view.rerender(<BoardTab />);
    expect(screen.getByText('已隐藏 1 张弃用图')).toBeVisible();
    ep = { ...ep, takes: [...ep.takes, take('new', 'p0', 'candidate')] };
    view.rerender(<BoardTab />);
    expect(screen.queryByText(/已隐藏/)).toBeNull();
    expect(cards()[0]).toHaveAttribute('data-selection-id', 'new');
  });

  it('uses the selected take’s stage label in the preview and on both sides of a comparison', () => {
    ep.takes = ['final', 'shape', 'draft', 'Paper.v2'].map((stage) => ({
      ...take(stage, 'p0', 'candidate'),
      stage,
    }));
    renderWithProviders(<BoardTab />);
    expect(cards()[0]).toHaveTextContent('成品');
    expect(cards()[1]).toHaveTextContent('定形图');
    expect(cards()[3]).toHaveTextContent('Paper.v2');
    fireEvent.click(imageButton(cards()[0]));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAccessibleDescription(/^成品 ·/);
    fireEvent.keyDown(window, { key: 'c' });
    expect(dialog).toHaveAccessibleDescription(/^定形图 ·/);
    fireEvent.keyDown(window, { key: '1' });
    expect(dialog).toHaveAccessibleDescription(/^成品 ·/);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(dialog).toHaveAccessibleDescription(/^草稿 ·/);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(dialog).toHaveAccessibleDescription(/^Paper\.v2 ·/);
  });

  it.each(['pending', 'running', 'uncertain'] as const)(
    'fills only idle gaps while a base panel is %s',
    (state) => {
      ep.takes = [];
      const active = { jobId: 'job', idx: 0, state };
      pending = { p1: [active] };
      const view = renderWithProviders(<BoardTab />);
      const singles = () => screen.getAllByRole('button', { name: '出图' });
      expect(singles()[0]).toBeEnabled();
      if (state === 'uncertain') {
        expect(singles()).toHaveLength(2);
        expect(singles()[1]).toBeEnabled();
        expect(screen.getByRole('link', { name: /到任务详情核对/ })).toBeVisible();
      } else {
        expect(singles()[1]).toBeDisabled();
        expect(singles()[2]).toBeEnabled();
      }
      expect(screen.getByRole('button', { name: '全部生成' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: '补齐缺图的格（2）' }));
      expect(actions.fill).toHaveBeenCalledExactlyOnceWith(['p0', 'p2']);
      expect(actions.render).not.toHaveBeenCalled();
      pending = {};
      view.rerender(<BoardTab />);
      expect(singles()[1]).toBeEnabled();
      expect(screen.getByRole('button', { name: '全部生成' })).toBeEnabled();
    },
  );

  it('includes locked panels in the safety check for an all-panel request', () => {
    ep.takes = [];
    ep.panels[1].locked = true;
    pending.p1 = [{ jobId: 'old', idx: 0, state: 'uncertain' }];
    renderWithProviders(<BoardTab />);
    const all = screen.getByRole('button', { name: '全部生成' });
    expect(all).toBeDisabled();
    fireEvent.click(all);
    expect(actions.render).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '补齐缺图的格（2）' })).toBeEnabled();
  });

  it('freezes the visible unlocked set and only protects frames without usable base images', () => {
    ep.takes = [
      take('base', 'p0', 'candidate'),
      take('discard', 'p1', 'rejected'),
      { ...take('other', 'p1', 'adopted'), variant_id: 'winter' },
    ];
    ep.panels[2].locked = true;
    ep.panels.reverse();
    renderWithProviders(<BoardTab />);
    fireEvent.click(screen.getByRole('button', { name: '全部生成' }));
    expect(actions.render).toHaveBeenCalledExactlyOnceWith(
      {
        panel_ids: ['p0', 'p1'],
        expected_blank_ids: ['p1'],
        variant_ids: [null],
        adopt_first: true,
      },
      expect.anything(),
    );
    fireEvent.click(screen.getAllByRole('button', { name: '出图' })[1]);
    expect(actions.render.mock.calls[1][0]).toMatchObject({
      panel_ids: ['p1'],
      expected_blank_ids: ['p1'],
    });
    fireEvent.click(screen.getAllByRole('button', { name: '出图' })[0]);
    expect(actions.render.mock.calls[2][0]).not.toHaveProperty('expected_blank_ids');
  });

  it('does not expand an empty unlocked set to a whole-episode request', () => {
    ep.panels.forEach((panel) => (panel.locked = true));
    ep.takes = [];
    renderWithProviders(<BoardTab />);
    const all = screen.getByRole('button', { name: '全部生成' });
    expect(all).toBeDisabled();
    fireEvent.click(all);
    expect(actions.render).not.toHaveBeenCalled();
  });

  it('keeps explicit failure and cancellation retries separate from blank frames', () => {
    ep.takes = [];
    pending.p0 = [{ state: 'failed', jobId: 'failure', idx: 0 }];
    pending.p1 = [{ state: 'canceledSent', jobId: 'cancel', idx: 2 }];
    pending.p2 = [{ state: 'skipped', jobId: 'waiting', idx: 1 }];
    renderWithProviders(<BoardTab />);
    fireEvent.click(screen.getByRole('button', { name: '重发此幕…' }));
    fireEvent.click(screen.getAllByRole('button', { name: '出图' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: '出图' })[1]);
    expect(actions.render.mock.calls.map(([body]) => body)).toEqual([
      { panel_ids: ['p1'], variant_ids: [null], adopt_first: true },
      { panel_ids: ['p0'], variant_ids: [null], adopt_first: true },
      { panel_ids: ['p2'], variant_ids: [null], adopt_first: true, expected_blank_ids: ['p2'] },
    ]);
  });

  it('waits for active item details before allowing another submission', () => {
    checking = true;
    ep.takes = [];
    renderWithProviders(<BoardTab />);
    for (const button of screen.getAllByRole('button', {
      name: /^(出图|全部生成|补图需先确认任务状态)/,
    })) {
      expect(button).toBeDisabled();
    }
  });

  it('opens and browses across panels without rerendering the mounted thumbnail cards', () => {
    renderWithProviders(<BoardTab />);
    expect(cards()).toHaveLength(12);
    const renders = thumbnailsRendered().length;
    expect(renders).toBe(12);

    // Newest first within each panel; all panels participate in the zoom order.
    expect(cards().map((card) => card.dataset.selectionId)).toEqual([
      't3',
      't2',
      't1',
      't0',
      't7',
      't6',
      't5',
      't4',
      't11',
      't10',
      't9',
      't8',
    ]);
    fireEvent.click(imageButton(cards()[3]));
    expect(within(screen.getByRole('dialog')).getByRole('presentation')).toHaveAttribute(
      'src',
      expect.stringContaining('asset_t0'),
    );
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(within(screen.getByRole('dialog')).getByRole('presentation')).toHaveAttribute(
      'src',
      expect.stringContaining('asset_t7'),
    );
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(within(screen.getByRole('dialog')).getByRole('presentation')).toHaveAttribute(
      'src',
      expect.stringContaining('asset_t0'),
    );
    expect(thumbnailsRendered()).toHaveLength(renders);
    expect(cards()).toHaveLength(12);
  });

  it('keeps Ctrl/Shift and select-all across rows, updating only changed thumbnails', () => {
    renderWithProviders(<BoardTab />);
    const initial = thumbnailsRendered().length;
    fireEvent.click(imageButton(cards()[0]), { ctrlKey: true });
    expect(selected()).toHaveLength(1);
    expect(cards()[0]).toHaveFocus();
    expect(
      new Set(
        thumbnailsRendered()
          .slice(initial)
          .map(([id]) => id),
      ),
    ).toEqual(new Set(['asset_t3']));
    fireEvent.click(imageButton(cards()[5]), { shiftKey: true });
    expect(selected().map((card) => card.dataset.selectionId)).toEqual([
      't3',
      't2',
      't1',
      't0',
      't7',
      't6',
    ]);
    expect(
      new Set(
        thumbnailsRendered()
          .slice(initial)
          .map(([id]) => id),
      ),
    ).toEqual(new Set(['asset_t3', 'asset_t2', 'asset_t1', 'asset_t0', 'asset_t7', 'asset_t6']));
    fireEvent.keyDown(document.activeElement!, { key: 'a', ctrlKey: true });
    expect(selected()).toHaveLength(12);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(selected()).toHaveLength(0);
    expect(cards()[5]).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps explicit selection across scene jumps and returns to zoom on cancel', async () => {
    ep.panels.push(
      ...Array.from({ length: 11 }, (_, i) => ({
        ...ep.panels[0],
        id: `extra${i}`,
        order: i + 3,
      })),
    );
    const user = userEvent.setup();
    renderWithProviders(<BoardTab />);
    const pick = screen.getByRole('button', { name: '多选' });
    await user.click(pick);
    await user.click(imageButton(cards()[0]));
    expect(imageButton(cards()[0])).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('已选 1 张')).toBeVisible();
    await user.selectOptions(screen.getByRole('combobox', { name: '跳到分幕…' }), 'p2');
    expect(document.activeElement).toHaveAttribute('data-board-panel', 'p2');
    await user.click(imageButton(cards()[8]));
    expect(screen.getByText('已选 2 张')).toBeVisible();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(pick).toHaveFocus();
    expect(selected()).toHaveLength(0);
    await user.click(imageButton(cards()[8]));
    expect(screen.getByRole('dialog')).toBeVisible();
  });

  it('toggles the focused card with Enter in multi-select, including the image button', async () => {
    const user = userEvent.setup();
    renderWithProviders(<BoardTab />);
    await user.click(screen.getByRole('button', { name: '多选' }));
    await user.click(imageButton(cards()[0]));
    await user.click(imageButton(cards()[5]));
    expect(cards()[5]).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(selected()).toEqual([cards()[0]]);
    await user.tab();
    expect(imageButton(cards()[5])).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(selected()).toEqual([cards()[0], cards()[5]]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.keyboard('{Escape}{Enter}');
    expect(selected()).toHaveLength(0);
    expect(screen.getByRole('dialog')).toBeVisible();
  });

  it('returns from preview to a shortcut selection with the same range anchor', async () => {
    const user = userEvent.setup();
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[1]), { ctrlKey: true });
    fireEvent.click(imageButton(cards()[5]), { ctrlKey: true });
    await user.click(imageButton(cards()[0]));
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(selected()).toEqual([cards()[1], cards()[5]]);
    fireEvent.click(imageButton(cards()[6]), { shiftKey: true });
    expect(selected()).toEqual([cards()[5], cards()[6]]);
  });

  it('keeps an already adopted last take and submits just the final change per panel', async () => {
    ep.takes[0].status = 'adopted';
    renderWithProviders(<BoardTab />);
    for (const index of [3, 0]) fireEvent.click(imageButton(cards()[index]), { ctrlKey: true });
    const bar = within(document.querySelector<HTMLElement>('.selection-bar')!);
    expect(bar.getByRole('button', { name: '已采用' })).toBeDisabled();
    for (const index of [6, 4]) fireEvent.click(imageButton(cards()[index]), { ctrlKey: true });
    fireEvent.click(bar.getByRole('button', { name: '采用 1 张' }));
    await waitFor(() => expect(useToasts.getState().items.at(-1)?.text).toBe('已采用 1 张'));
    expect(actions.mutateAsync).toHaveBeenCalledExactlyOnceWith({ takeId: 't5', action: 'adopt' });
  });

  it('keeps only unfinished changes selected after a partial failure', async () => {
    actions.mutateAsync.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('失败'));
    renderWithProviders(<BoardTab />);
    for (const index of [0, 1, 4, 8])
      fireEvent.click(imageButton(cards()[index]), { ctrlKey: true });
    const run = screen.getByRole('button', { name: '采用 3 张' });
    fireEvent.click(run);
    fireEvent.click(run);
    await waitFor(() =>
      expect(selected().map((el) => el.dataset.selectionId)).toEqual(['t7', 't11']),
    );
    expect(actions.mutateAsync.mock.calls.map(([arg]) => arg.takeId)).toEqual(['t2', 't7']);
    fireEvent.click(screen.getByRole('button', { name: '采用 2 张' }));
    await waitFor(() => expect(useToasts.getState().items.at(-1)?.text).toBe('已采用 2 张'));
    expect(useToasts.getState().items.some((item) => item.text === '失败')).toBe(false);
    expect(actions.mutateAsync.mock.calls.map(([arg]) => arg.takeId)).toEqual([
      't2',
      't7',
      't7',
      't11',
    ]);
  });

  it('updates live takes, hidden rejects, pending rows and action targets after memoization', () => {
    const view = renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    loadPreviews();
    ep = {
      ...ep,
      takes: ep.takes.map((item) => (item.id === 't3' ? { ...item, status: 'adopted' } : item)),
    };
    view.rerender(<BoardTab />);
    expect(cards()[0]).toHaveClass('adopted');
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: '已采用' }),
    ).toBeDisabled();
    fireEvent.keyDown(window, { key: 'x' });
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't3', action: 'reject' },
      expect.anything(),
    );
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));

    ep = {
      ...ep,
      takes: [
        ...ep.takes.map((item) =>
          item.id === 't3' ? { ...item, status: 'rejected' as const } : item,
        ),
        { ...take('variant', 'p0', 'candidate'), variant_id: 'variant-1' },
      ],
    };
    pending = {
      p1: [{ jobId: 'job', idx: 0, state: 'running' }],
    };
    view.rerender(<BoardTab />);
    expect(cards()).toHaveLength(11);
    expect(document.querySelector('.take.pending')).toHaveClass('running');
    fireEvent.click(screen.getByRole('switch', { name: '显示弃用的候选' }));
    expect(cards()).toHaveLength(12);
    expect(cards()[0]).toHaveClass('rejected');
    fireEvent.click(within(cards()[0]).getByRole('button', { name: '撤销弃用' }));
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't3', action: 'restore' },
      expect.anything(),
    );
    pending = { p1: [{ ...pending.p1[0], state: 'uncertain' }] };
    view.rerender(<BoardTab />);
    expect(document.querySelector('.take.pending')).toBeNull();
    expect(screen.getByRole('link', { name: /到任务详情核对/ })).toHaveAttribute(
      'href',
      '/jobs?job=job&item=0',
    );
  });

  it('filters unadopted panels with stable numbering, ignoring adopted variants', () => {
    ep.takes[0].status = 'adopted';
    ep.takes.push({ ...take('variant', 'p1', 'adopted'), variant_id: 'variant-1' });
    const view = renderWithProviders(<BoardTab />);
    fireEvent.click(screen.getByRole('switch', { name: '未采用分幕' }));
    expect(cards()).toHaveLength(8);
    expect([...document.querySelectorAll('.panel-no')].map((node) => node.textContent)).toEqual([
      '02',
      '03',
    ]);
    fireEvent.click(imageButton(cards()[0]));
    loadPreviews();
    fireEvent.keyDown(window, { key: 'a' });
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't7', action: 'adopt' },
      expect.anything(),
    );
    ep = {
      ...ep,
      takes: ep.takes.map((item) => (item.id === 't7' ? { ...item, status: 'adopted' } : item)),
    };
    view.rerender(<BoardTab />);
    expect(cards()).toHaveLength(4);
    // After the current panel leaves the filter, Next starts at the next visible candidate.
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(within(screen.getByRole('dialog')).getByRole('presentation')).toHaveAttribute(
      'src',
      expect.stringContaining('asset_t11'),
    );
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    ep = {
      ...ep,
      takes: ep.takes.map((item) => (item.id === 't11' ? { ...item, status: 'adopted' } : item)),
    };
    view.rerender(<BoardTab />);
    expect(cards()).toHaveLength(0);
    expect(screen.getByText('所有分幕均已采用画面')).toBeInTheDocument();
  });

  it.each([
    ['ArrowRight', 't11'],
    ['ArrowLeft', 't0'],
  ])('moves to the adjacent unadopted panel with %s after adoption', (key, expected) => {
    const view = renderWithProviders(<BoardTab />);
    fireEvent.click(screen.getByRole('switch', { name: '未采用分幕' }));
    const opener = imageButton(cards()[4]);
    opener.focus();
    fireEvent.click(opener);
    ep = {
      ...ep,
      takes: ep.takes.map((item) => (item.id === 't7' ? { ...item, status: 'adopted' } : item)),
    };
    view.rerender(<BoardTab />);
    expect(opener).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('presentation')).toHaveAttribute(
      'src',
      expect.stringContaining(`asset_${expected}`),
    );
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(document.activeElement?.closest('.take')).toHaveAttribute('data-selection-id', expected);
  });

  it('resumes at the next visible image if the rejected opener is hidden on close', () => {
    const view = renderWithProviders(<BoardTab />);
    const opener = imageButton(cards()[5]);
    opener.focus();
    fireEvent.click(opener);
    ep = {
      ...ep,
      takes: ep.takes.map((item) => (item.id === 't6' ? { ...item, status: 'rejected' } : item)),
    };
    view.rerender(<BoardTab />);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: '撤销弃用' })).toBeEnabled();
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(document.activeElement?.closest('.take')).toHaveAttribute('data-selection-id', 't5');
  });

  it('steps past a hidden candidate inside the same comparison without moving the pin', () => {
    const view = renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[4]));
    fireEvent.keyDown(window, { key: 'c' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expectComparison('t7', 't5');
    ep = {
      ...ep,
      takes: ep.takes.map((item) => (item.id === 't5' ? { ...item, status: 'rejected' } : item)),
    };
    view.rerender(<BoardTab />);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expectComparison('t7', 't4');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expectComparison('t7', 't6');
  });

  it('keeps restore available and returns focus to the board when the last image disappears', () => {
    ep.takes = ep.takes.slice(0, 1);
    const view = renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    ep = { ...ep, takes: [{ ...ep.takes[0], status: 'rejected' }] };
    view.rerender(<BoardTab />);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: '下一页' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: '上一页' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(within(dialog).getByRole('button', { name: '撤销弃用' })).toBeEnabled();
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(document.querySelector('.desktop-list')).toHaveFocus();
  });

  it('starts full-size comparisons at the center and keeps each focus across resizes', ({
    onTestFinished,
  }) => {
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    fireEvent.keyDown(window, { key: 'c' });
    fireEvent.click(screen.getByRole('button', { name: '并排对比' }));
    const left = screen.getByRole('region', { name: '固定候选' });
    const right = screen.getByRole('region', { name: '浏览候选' });
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private target!: Element;
        constructor(private readonly resize: () => void) {}
        observe(target: Element) {
          this.target = target;
          observers.set(target, this.resize);
        }
        disconnect() {
          observers.delete(this.target);
        }
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    let width = 480;
    let height = 180;
    for (const view of [left, right]) {
      Object.defineProperties(view, {
        clientWidth: { get: () => width },
        clientHeight: { get: () => height },
        scrollWidth: { value: 1402 },
        scrollHeight: { value: 1122 },
      });
    }
    fireEvent.load(within(left).getByRole('img'));
    const detail = screen.getByRole('button', { name: '原图细节' });
    fireEvent.click(detail);
    expect([left.scrollLeft, left.scrollTop]).toEqual([461, 471]);
    left.scrollLeft = 190;
    left.scrollTop = 942;
    fireEvent.scroll(left);
    fireEvent.load(within(right).getByRole('img'));
    expect([right.scrollLeft, right.scrollTop]).toEqual([461, 471]);

    width = 160;
    height = 280;
    // The browser can clamp the bottom edge before delivering the resize.
    left.scrollTop = 842;
    fireEvent.scroll(left);
    observers.get(left)!();
    observers.get(right)!();
    expect([left.scrollLeft, left.scrollTop]).toEqual([350, 842]);
    expect([right.scrollLeft, right.scrollTop]).toEqual([621, 421]);
    left.scrollLeft = 410;
    fireEvent.scroll(left);
    right.scrollLeft = 110;
    right.scrollTop = 265;
    fireEvent.scroll(right);

    width = 480;
    height = 180;
    observers.get(left)!();
    observers.get(right)!();
    expect([left.scrollLeft, left.scrollTop]).toEqual([250, 942]);
    expect([right.scrollLeft, right.scrollTop]).toEqual([0, 315]);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    loadPreviews();
    expect(observers.has(right)).toBe(false);
    expect([left.scrollLeft, left.scrollTop]).toEqual([250, 942]);
    fireEvent.click(detail);
    expect(observers.size).toBe(0);
  });

  it('lets a slow image finish normally and restarts the wait after navigating', () => {
    vi.useFakeTimers();
    try {
      renderWithProviders(<BoardTab />);
      fireEvent.click(imageButton(cards()[0]));
      const view = within(screen.getByRole('dialog'));
      act(() => vi.advanceTimersByTime(9_900));
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      act(() => vi.advanceTimersByTime(100));
      expect(view.queryByText('载入较慢，重试')).toBeNull();
      const image = view.getByRole('presentation');
      act(() => vi.advanceTimersByTime(10_000));
      expect(view.getByText('载入较慢，重试')).toBeVisible();
      expect(image).toBe(view.getByRole('presentation'));
      expect(view.getByRole('button', { name: '采用 A' })).toBeDisabled();
      fireEvent.load(image);
      expect(view.queryByText('载入较慢，重试')).toBeNull();
      expect(view.getByRole('button', { name: '采用 A' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['single', 'split', 'side'])(
    'retries only the stalled %s image with a fresh URL',
    (mode) => {
      vi.useFakeTimers();
      try {
        renderWithProviders(<BoardTab />);
        fireEvent.click(imageButton(cards()[0]));
        const view = within(screen.getByRole('dialog'));
        if (mode !== 'single') fireEvent.keyDown(window, { key: 'c' });
        if (mode === 'side') fireEvent.click(view.getByRole('button', { name: '并排对比' }));
        const reference = view.queryByRole('img', { name: '固定候选' });
        if (reference) fireEvent.load(reference);
        const image = () =>
          mode === 'single'
            ? view.getByRole('presentation')
            : view.getByRole('img', { name: '浏览候选' });
        const pending = image();
        act(() => vi.advanceTimersByTime(10_000));
        fireEvent.click(view.getByRole('button', { name: /载入较慢，重试/ }));
        expect(image()).toHaveAttribute('src', `${pending.getAttribute('src')}?retry=1`);
        expect(view.queryByText('载入较慢，重试')).toBeNull();
        fireEvent.keyDown(window, { key: 'a' });
        fireEvent.keyDown(window, { key: 'x' });
        expect(actions.mutate).not.toHaveBeenCalled();
        fireEvent.load(image());
        fireEvent.error(pending);
        expect(image()).toHaveAttribute('data-status', 'ready');
        if (reference) expect(reference).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('blocks actions on a slow or failed image and retries the same take in place', () => {
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    const review = within(screen.getByRole('dialog'));
    const first = review.getByRole('presentation');
    fireEvent.load(first);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    const slow = review.getByRole('presentation');
    expect(first).not.toBeInTheDocument();
    expect(slow).toHaveAttribute('src', expect.stringContaining('asset_t2'));
    expect(review.getByRole('button', { name: '采用 A' })).toBeDisabled();
    expect(review.getByRole('button', { name: '弃用 X' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'a' });
    fireEvent.error(slow);
    fireEvent.keyDown(window, { key: 'x' });
    fireEvent.click(review.getByRole('button', { name: '载入失败，重试' }));
    const retried = review.getByRole('presentation');
    expect(retried).not.toBe(slow);
    expect(retried).toHaveAttribute('src', slow.getAttribute('src'));
    fireEvent.keyDown(window, { key: 'a' });
    expect(actions.mutate).not.toHaveBeenCalled();
    fireEvent.load(retried);
    fireEvent.keyDown(window, { key: 'a' });
    expect(actions.mutate).toHaveBeenCalledExactlyOnceWith(
      { takeId: 't2', action: 'adopt' },
      expect.anything(),
    );
  });

  it.each(['split', 'side'])(
    'retries only the failed %s comparison without moving the pin',
    (mode) => {
      renderWithProviders(<BoardTab />);
      fireEvent.click(imageButton(cards()[0]));
      fireEvent.keyDown(window, { key: 'c' });
      const review = within(screen.getByRole('dialog'));
      if (mode === 'side') fireEvent.click(review.getByRole('button', { name: '并排对比' }));
      const left = review.getByRole('img', { name: '固定候选' });
      const right = review.getByRole('img', { name: '浏览候选' });
      fireEvent.load(left);
      fireEvent.error(right);
      expect(review.getByRole('button', { name: '采用 · 固定候选' })).toBeEnabled();
      fireEvent.keyDown(window, { key: 'a' });
      fireEvent.keyDown(window, { key: 'x' });
      fireEvent.click(review.getByRole('button', { name: '载入失败，重试 · 浏览候选' }));
      expect(left).toBeInTheDocument();
      expect(right).not.toBeInTheDocument();
      expect(actions.mutate).not.toHaveBeenCalled();
      loadPreviews();
      expectComparison('t3', 't2');
      fireEvent.click(review.getByRole('button', { name: '采用 · 浏览候选' }));
      expect(actions.mutate).toHaveBeenCalledExactlyOnceWith(
        { takeId: 't2', action: 'adopt' },
        expect.anything(),
      );
    },
  );

  it('defaults to the non-adjacent adopted image against the selected candidate without adopting', () => {
    ep.takes[0].status = 'adopted';
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    fireEvent.keyDown(window, { key: 'c' });
    expectComparison('t0', 't3');
    expect(actions.mutate).not.toHaveBeenCalled();
  });

  it('shows the board position of the selected side, including a filtered-out pin', () => {
    ep.takes[4].status = 'adopted';
    const view = renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[4]));
    fireEvent.keyDown(window, { key: 'c' });
    const heading = within(screen.getByRole('dialog')).getByRole('heading');
    expect(heading).toHaveTextContent('5 / 12');
    fireEvent.keyDown(window, { key: '1' });
    expect(heading).toHaveTextContent('8 / 12');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expectComparison('t4', 't6');
    expect(heading).toHaveTextContent('6 / 12');
    fireEvent.click(screen.getByRole('button', { name: '并排对比' }));
    fireEvent.focus(screen.getByRole('region', { name: '固定候选' }));
    expect(heading).toHaveTextContent('8 / 12');
    ep = {
      ...ep,
      takes: ep.takes.map((item) => (item.id === 't4' ? { ...item, status: 'rejected' } : item)),
    };
    view.rerender(<BoardTab />);
    expect(heading).not.toHaveTextContent('/');
    fireEvent.keyDown(window, { key: '2' });
    expect(heading).toHaveTextContent('6 / 11');
    expect(actions.mutate).not.toHaveBeenCalled();
  });

  it('keeps two different images when the opened image is already adopted', () => {
    ep.takes[3].status = 'adopted';
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    fireEvent.keyDown(window, { key: 'c' });
    expectComparison('t3', 't2');
    loadPreviews();
    const review = within(screen.getByRole('dialog'));
    expect(review.getByRole('button', { name: '已采用 · 固定候选' })).toBeDisabled();
    expect(review.getByRole('button', { name: '采用 · 浏览候选' })).toBeEnabled();
    expect(review.queryByRole('button', { name: '采用 A' })).toBeNull();
    expect(actions.mutate).not.toHaveBeenCalled();
  });

  it('keeps the selected side when there is no other image to browse', () => {
    ep.takes = ep.takes.slice(0, 2);
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    fireEvent.keyDown(window, { key: 'c' });
    loadPreviews();
    fireEvent.keyDown(window, { key: '1' });
    for (const key of ['ArrowRight', 'ArrowLeft']) {
      fireEvent.keyDown(window, { key });
      expectComparison('t1', 't0');
      expect(screen.getByRole('button', { name: '1 固定候选' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    }
    fireEvent.keyDown(window, { key: 'x' });
    expect(actions.mutate).toHaveBeenCalledExactlyOnceWith(
      { takeId: 't1', action: 'reject' },
      expect.anything(),
    );
  });

  it('repins the browsing candidate by keyboard and keeps any same-panel pair available', async () => {
    const user = userEvent.setup();
    ep.takes[0].status = 'adopted';
    renderWithProviders(<BoardTab />);
    const opener = imageButton(cards()[0]);
    opener.focus();
    fireEvent.click(opener);
    fireEvent.keyDown(window, { key: 'c' });
    expectComparison('t0', 't3');
    screen.getByRole('button', { name: '将浏览候选固定为基准' }).focus();
    await user.keyboard('{Enter}');
    expectComparison('t3', 't2');
    for (const candidate of ['t1', 't0', 't2']) {
      fireEvent.keyDown(window, { key: 'ArrowRight' });
      expectComparison('t3', candidate);
    }
    loadPreviews();
    expect(actions.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '采用 · 浏览候选' }));
    expect(actions.mutate).toHaveBeenCalledTimes(1);
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't2', action: 'adopt' },
      expect.anything(),
    );
    fireEvent.click(screen.getByRole('button', { name: '采用 · 固定候选' }));
    expect(actions.mutate).toHaveBeenCalledTimes(2);
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't3', action: 'adopt' },
      expect.anything(),
    );
    // Browsers dispatch a native cancel event when Escape closes a modal dialog.
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('previews the saved canvas crop in place on both sides without changing the take or frame', () => {
    ep.strip.panel_boxes = { p0: [50, 30, 350, 630] };
    ep.strip.crops = { p0: [0.25, 0.125, 0.75, 0.375] };
    const original = structuredClone(ep.strip);
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    const view = within(screen.getByRole('dialog'));
    const toggle = view.getByRole('button', { name: '画布取景' });
    const image = view.getByRole('presentation');
    loadPreviews();
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(view.getByRole('presentation')).toBe(image);
    expect(image).toHaveAttribute('data-status', 'ready');
    expect(image.parentElement?.style.aspectRatio).toBe('0.5');
    expect(image).toHaveStyle({
      objectFit: 'fill',
      width: '200%',
      height: '400%',
      left: '-50%',
      top: '-50%',
    });
    fireEvent.keyDown(window, { key: 'c' });
    const divider = view.getByRole('slider', { name: '同步缩放' });
    fireEvent.change(divider, { target: { value: '2' } });
    const pair = view.getAllByRole('img');
    for (const side of pair) expect(side).toHaveStyle({ objectFit: 'fill', width: '200%' });
    fireEvent.click(toggle);
    expect(view.getByRole('slider', { name: '同步缩放' })).toHaveValue('2');
    for (const side of pair) {
      expect(side).toBeInTheDocument();
      expect(side.style.width).toBe('');
    }
    fireEvent.click(view.getByRole('button', { name: '并排对比' }));
    const detail = view.getByRole('button', { name: '原图细节' });
    fireEvent.click(detail);
    fireEvent.click(toggle);
    expect(detail).toHaveAttribute('aria-pressed', 'false');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    for (const side of view.getAllByRole('img')) expect(side).toHaveStyle({ left: '-50%' });
    fireEvent.click(detail);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(ep.strip).toEqual(original);
    expect(actions.mutate).not.toHaveBeenCalled();
  });

  it('uses the renderer headroom and never carries a crop into a panel without a saved box', () => {
    ep.strip.panel_boxes = { p0: [0, 0, 500, 500] };
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[3]));
    const view = within(screen.getByRole('dialog'));
    fireEvent.click(view.getByRole('button', { name: '画布取景' }));
    expect(view.getByRole('presentation')).toHaveStyle({
      objectFit: 'cover',
      objectPosition: '50% 30%',
    });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(view.queryByRole('button', { name: '画布取景' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).not.toHaveAttribute('data-framed');
    expect(view.getByRole('presentation').style.objectFit).toBe('');
  });

  it('compares original images within one panel and acts only on the explicitly selected side', () => {
    renderWithProviders(<BoardTab />);
    const renders = thumbnailsRendered().length;
    fireEvent.click(imageButton(cards()[0]));
    fireEvent.click(screen.getByRole('button', { name: '对比 C' }));
    const left = screen.getByRole('img', { name: '固定候选' });
    const right = () => screen.getByRole('img', { name: '浏览候选' });
    expect(left).toHaveAttribute('src', expect.stringContaining('asset_t3'));
    expect(right()).toHaveAttribute('src', expect.stringContaining('asset_t2'));
    expect(actions.mutate).not.toHaveBeenCalled();
    expect(vi.mocked(assetUrl)).toHaveBeenCalledWith('asset_t3');
    expect(vi.mocked(assetUrl)).toHaveBeenCalledWith('asset_t2');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(right()).toHaveAttribute('src', expect.stringContaining('asset_t1'));
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(right()).toHaveAttribute('src', expect.stringContaining('asset_t2'));
    expect(left).toHaveAttribute('src', expect.stringContaining('asset_t3'));
    loadPreviews();
    fireEvent.keyDown(window, { key: '1' });
    fireEvent.keyDown(window, { key: 'a' });
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't3', action: 'adopt' },
      expect.anything(),
    );
    fireEvent.click(screen.getByRole('button', { name: '2 浏览候选' }));
    fireEvent.keyDown(window, { key: 'x' });
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't2', action: 'reject' },
      expect.anything(),
    );
    const splitSlider = document.querySelector<HTMLInputElement>(
      '.board-split-controls input[type="range"]',
    )!;
    expect(splitSlider).toHaveValue('50');
    const dividerHandle = document.querySelector<HTMLButtonElement>('.board-split-handle')!;
    fireEvent.keyDown(dividerHandle, { key: 'ArrowRight' });
    expect(dividerHandle).toHaveAttribute('aria-valuenow', '52');
    fireEvent.keyDown(splitSlider, { key: 'ArrowRight' });
    expect(splitSlider).toHaveValue('54');
    fireEvent.change(splitSlider, { target: { value: '64' } });
    expect(document.querySelector('.board-split-divider')).toHaveStyle({ left: '64%' });
    const overlays = document.querySelectorAll('.board-split-overlay');
    expect(overlays[0]).toHaveStyle({ clipPath: 'inset(0 36% 0 0)' });
    expect(overlays[1]).toHaveStyle({ clipPath: 'inset(0 0 0 64%)' });
    fireEvent.keyDown(dividerHandle, { key: 'ArrowLeft' });
    expect(dividerHandle).toHaveAttribute('aria-valuenow', '62');
    const zoomSlider = document.querySelectorAll<HTMLInputElement>(
      '.board-split-controls input[type="range"]',
    )[1];
    fireEvent.change(zoomSlider, { target: { value: '2' } });
    expect(document.querySelectorAll('.board-split-frame')).toHaveLength(2);
    for (const frame of document.querySelectorAll('.board-split-frame'))
      expect(frame).toHaveStyle({ transform: 'translate(0px, 0px) scale(2)' });

    const comparisonViewport = document.querySelector<HTMLElement>('.board-split-viewport')!;
    vi.spyOn(comparisonViewport, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 500,
      width: 1000,
      height: 500,
      toJSON: () => ({}),
    } as DOMRect);
    const pointerEvent = (type: string, init: MouseEventInit) => {
      const event = new MouseEvent(type, { ...init, bubbles: true });
      Object.defineProperty(event, 'pointerId', { value: 7 });
      return event;
    };
    // Grabbing the right edge of the divider must not transfer actions to the right image.
    fireEvent.keyDown(window, { key: '1' });
    fireEvent(dividerHandle, pointerEvent('pointerdown', { clientX: 630, clientY: 250 }));
    fireEvent(comparisonViewport, pointerEvent('pointermove', { clientX: 400, clientY: 250 }));
    fireEvent(comparisonViewport, pointerEvent('pointerup', {}));
    expect(dividerHandle).toHaveAttribute('aria-valuenow', '40');
    expect(screen.getByRole('button', { name: '1 固定候选' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent(
      comparisonViewport,
      pointerEvent('pointerdown', { button: 0, clientX: 800, clientY: 250 }),
    );
    fireEvent(comparisonViewport, pointerEvent('pointermove', { clientX: 840, clientY: 275 }));
    fireEvent(comparisonViewport, pointerEvent('pointerup', {}));
    for (const frame of document.querySelectorAll('.board-split-frame'))
      expect(frame).toHaveStyle({ transform: 'translate(40px, 25px) scale(2)' });
    expect(screen.getByRole('button', { name: '1 固定候选' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent(comparisonViewport, pointerEvent('pointerdown', { clientX: 800, clientY: 250 }));
    fireEvent(comparisonViewport, pointerEvent('pointerup', { clientX: 800, clientY: 250 }));
    expect(screen.getByRole('button', { name: '2 浏览候选' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    fireEvent.click(
      screen.getByRole('button', { name: /采用.*固定候选|board\.adopt.*board\.compareReference/ }),
    );
    expect(actions.mutate).toHaveBeenLastCalledWith(
      { takeId: 't3', action: 'adopt' },
      expect.anything(),
    );
    fireEvent.click(screen.getByRole('button', { name: /并排对比|board\.compareSideBySide/ }));
    fireEvent.click(screen.getByRole('button', { name: '原图细节' }));
    expect(document.querySelector('.board-compare')).toHaveAttribute('data-detail', 'true');
    const viewport = screen.getByRole('region', { name: '固定候选' });
    fireEvent.keyDown(viewport, { key: 'ArrowRight' });
    expect(right()).toHaveAttribute('src', expect.stringContaining('asset_t2'));
    fireEvent.keyDown(window, { key: 'c' });
    expect(screen.queryByRole('img', { name: '固定候选' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByRole('presentation')).toHaveAttribute(
      'src',
      expect.stringContaining('asset_t2'),
    );
    expect(thumbnailsRendered()).toHaveLength(renders);
  });

  it('disables comparison when a panel has only one visible candidate', () => {
    ep.takes = [
      take('only', 'p0', 'candidate'),
      take('hidden', 'p0', 'rejected'),
      {
        ...take('variant', 'p0', 'candidate'),
        variant_id: 'variant-1',
      },
    ];
    renderWithProviders(<BoardTab />);
    fireEvent.click(imageButton(cards()[0]));
    expect(screen.getByRole('button', { name: '对比 C' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'c' });
    expect(document.querySelector('.board-compare')).not.toBeInTheDocument();
    expect(actions.mutate).not.toHaveBeenCalled();
  });
});
