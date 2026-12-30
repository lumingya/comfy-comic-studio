import { assetUrl } from '../../api/client';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { episode } from '../../test/fixtures';
import { copyText } from '../../app/clipboard';
import type { LetteringLayer, PanelVersion } from '../../api/types';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { HistoryDialog } from './HistoryDialog';

const base = '/api/episodes/ep_1/panels/p0';
vi.mock('../../app/clipboard', () => ({ copyText: vi.fn() }));

const version = (revision: number, head = 8): PanelVersion => ({
  revision,
  episode_revision: head,
  created_at: episode.created_at,
  asset_id: null,
  take_id: null,
  lettering_count: 0,
  lettering: [],
  panel_box: null,
  panel: structuredClone(episode.panels[0]),
  prompt: '',
  shot: 'medium',
  description: '开场',
  dialogue: '欢迎光临',
});
const versions = [version(7), { ...version(2), asset_id: 'old', lettering_count: 3 }];

afterEach(() => vi.unstubAllGlobals());

describe('restore one panel', () => {
  it('shows the just-replaced draft on a quick reopen even while older history is cached', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
    const props = { episodeId: episode.id, panel: episode.panels[0], onOpenChange: vi.fn() };
    let data = versions.map((v) => ({ ...v, episode_revision: 7 }));
    const calls = mockFetch({ [`GET ${base}/history`]: () => data });
    const dialog = (open: boolean, revision: number) => (
      <QueryClientProvider client={client}>
        <HistoryDialog {...props} open={open} expectedRevision={revision} />
      </QueryClientProvider>
    );
    const view = renderWithProviders(dialog(true, 7));
    expect(await screen.findByText('#2')).toBeVisible();
    view.rerender(dialog(false, 7));
    data = [version(8), { ...versions[1], revision: 7 }, versions[1]];
    view.rerender(dialog(true, 8));
    expect(await screen.findByText('#7')).toBeVisible();
    expect(calls).toHaveLength(2);
  });

  it('shows the selection and lettering, and sends the reviewed current revision', async () => {
    const calls = mockFetch({
      [`GET ${base}/history`]: versions,
      [`POST ${base}/restore`]: { ...episode, revision: 9 },
    });
    const close = vi.fn();
    renderWithProviders(
      <HistoryDialog
        episodeId={episode.id}
        open
        expectedRevision={8}
        panel={episode.panels[0]}
        onOpenChange={close}
      />,
    );
    expect(await screen.findByRole('img', { name: '这版的采用图' })).toHaveAttribute(
      'src',
      assetUrl('old', 96),
    );
    expect(screen.getByText(/3 个文字图层/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '回退到此版本' }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    const restore = calls.find((call) => call.method === 'POST' && call.url === `${base}/restore`);
    expect(restore?.body).toEqual({ revision: 2, expected_revision: 8 });
  });

  it('prevents restoring from a stale preview when the editor receives a new revision', async () => {
    mockFetch({ [`GET ${base}/history`]: versions });
    const props = {
      episodeId: episode.id,
      open: true,
      panel: episode.panels[0],
      onOpenChange: vi.fn(),
    };
    const view = renderWithProviders(<HistoryDialog {...props} expectedRevision={8} />);
    const button = await screen.findByRole('button', { name: '回退到此版本' });
    view.rerender(<HistoryDialog {...props} expectedRevision={9} />);
    expect(button).toBeDisabled();
  });

  it('compares full prompts and individual lines, preserving line breaks and hidden fields', async () => {
    const current = version(7),
      old = version(5);
    Object.assign(current.panel.overrides, { raw_prompt: 'postbox', raw_negative: 'glare' });
    Object.assign(old.panel.overrides, {
      raw_prompt: 'postbox',
      raw_negative: 'noise\n{模糊}',
      negative_prompt: 'inactive',
    });
    old.panel.dialogues.push({ ...old.panel.dialogues[0], text: '雨停了吗？', bridge: true });
    const calls = mockFetch({ [`GET ${base}/history`]: [current, old] });
    vi.mocked(copyText).mockReset().mockResolvedValue(undefined);
    renderWithProviders(
      <HistoryDialog
        episodeId={episode.id}
        open
        panel={current.panel}
        expectedRevision={8}
        onOpenChange={vi.fn()}
      />,
    );
    const button = await screen.findByRole('button', { name: '对比当前稿与版本 #5' });
    expect(button).toHaveTextContent('负向提示词 · 第 2 句台词');
    expect(screen.queryByRole('region', { name: '负向提示词' })).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const negative = within(screen.getByRole('region', { name: '负向提示词' }));
    expect(negative.getByText('glare')).toBeVisible();
    expect(negative.getByText('noise {模糊}').textContent).toBe('noise\n{模糊}');
    expect(screen.queryByText('inactive')).toBeNull();
    expect(screen.queryByRole('region', { name: '画面提示词' })).toBeNull();
    fireEvent.click(negative.getByRole('button', { name: '复制历史稿的负向提示词' }));
    expect(await negative.findByText('已复制')).toBeVisible();
    expect(copyText).toHaveBeenCalledWith('noise\n{模糊}');
    expect(screen.getByText(/对白 · 跨格/)).toBeVisible();
    vi.mocked(copyText).mockRejectedValueOnce(new Error('手动复制'));
    fireEvent.click(screen.getByRole('button', { name: '复制历史稿的第 2 句台词' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('手动复制');
    expect(copyText).toHaveBeenLastCalledWith('雨停了吗？');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('compares bubble positions after moving the panel and distinguishes style-only edits', async () => {
    const cur = version(7),
      old = version(2);
    const layer = {
      id: 'l',
      panel_id: 'p0',
      kind: 'speech',
      text: '雨停了',
      box: [20, 20, 90, 50],
      tail_to: [60, 80],
      font_size: 16,
      speaker_id: null,
      bridge_to: null,
      vertical: false,
      manual_text: false,
      locked: false,
      style: null,
      source_location_id: null,
      source_text: null,
    } as LetteringLayer;
    cur.panel_box = [30, 410, 420, 600];
    old.panel_box = [10, 10, 400, 200];
    cur.lettering = [{ ...layer, box: [40, 420, 110, 450], tail_to: [80, 480] }];
    old.lettering = [layer];
    const moved = structuredClone(old);
    moved.revision = 3;
    moved.lettering[0].box = [23, 20, 93, 50];
    const style = structuredClone(old);
    style.revision = 4;
    style.lettering[0].style = { fill: '#fff' } as LetteringLayer['style'];
    mockFetch({ [`GET ${base}/history`]: [cur, style, moved, old] });
    renderWithProviders(
      <HistoryDialog
        episodeId={episode.id}
        open
        panel={cur.panel}
        expectedRevision={8}
        onOpenChange={vi.fn()}
      />,
    );
    expect(await screen.findByRole('button', { name: '对比当前稿与版本 #2' })).toHaveTextContent(
      '与当前稿的呈现内容一致',
    );
    expect(screen.getByRole('button', { name: '对比当前稿与版本 #4' })).toHaveTextContent(
      '样式或连接',
    );
    fireEvent.click(screen.getByRole('button', { name: '对比当前稿与版本 #3' }));
    expect(screen.getByText(/\(43, 420\)/)).toBeVisible();
    expect(screen.getByText(/\(40, 420\)/)).toBeVisible();
  });

  it('rejects a stale server head even when the collapsed first version looks current', async () => {
    const calls = mockFetch({ [`GET ${base}/history`]: [version(7, 12), version(2, 12)] });
    renderWithProviders(
      <HistoryDialog
        episodeId={episode.id}
        open
        panel={episode.panels[0]}
        expectedRevision={8}
        onOpenChange={vi.fn()}
      />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('重新预览');
    expect(screen.getByRole('button', { name: '回退到此版本' })).toBeDisabled();
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('waits for a fresh preview after a conflict and never retries a restore automatically', async () => {
    const calls = mockFetch({
      [`GET ${base}/history`]: versions,
      [`POST ${base}/restore`]: () => Response.json({ detail: '版本冲突' }, { status: 409 }),
      'GET /api/episodes/ep_1': { ...episode, revision: 8 },
    });
    renderWithProviders(
      <HistoryDialog
        episodeId={episode.id}
        open
        panel={episode.panels[0]}
        expectedRevision={8}
        onOpenChange={vi.fn()}
      />,
    );
    const button = await screen.findByRole('button', { name: '回退到此版本' });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('版本冲突');
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '刷新预览' }));
    await waitFor(() => expect(button).toBeEnabled());
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET', 'GET']);
  });
});
