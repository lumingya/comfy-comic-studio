import { assetUrl } from '../../api/client';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode, SeriesCard } from '../../api/types';
import { useUI } from '../../app/ui-store';
import { Toaster, useToasts } from '../../components/toast';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { coverChoices, CoverPicker } from './CoverPicker';
import WorksPage from './WorksPage';

const card = (id: string, title: string, extra: Partial<SeriesCard> = {}): SeriesCard => ({
  ...(series as unknown as SeriesCard),
  id,
  title,
  subtitle: '',
  episode_count: 0,
  ...extra,
});

// Newest first (the legacy default sort): 晴天修理铺, 雨夜便利店, Night Shift.
const items = [
  card('a', '雨夜便利店', {
    status: 'active',
    created_at: '2026-09-20T00:00:00',
    updated_at: '2026-09-20T00:00:00',
    panel_count: 3,
    adopted_count: 3,
  }),
  card('b', '晴天修理铺', {
    status: 'draft',
    created_at: '2026-09-26T00:00:00',
    updated_at: '2026-09-26T00:00:00',
    subtitle: '番外',
    panel_count: 4,
    adopted_count: 1,
  }),
  card('c', 'Night Shift', {
    status: 'archived',
    created_at: '2026-09-01T00:00:00',
    updated_at: '2026-09-01T00:00:00',
    panel_count: 2,
    adopted_count: 2,
  }),
];

describe('WorksPage', () => {
  beforeEach(() =>
    useUI.setState({ worksView: 'grid', starred: [], shelfSort: 'createdAt', shelfOrder: [] }),
  );
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('opens and sorts albums and dismisses its hint when browser preferences are unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    mockFetch({ 'GET /api/series': items, 'GET /api/update': {}, 'GET /api/jobs': [] });
    renderWithProviders(<WorksPage />);
    expect(await screen.findByText('雨夜便利店')).toBeInTheDocument();
    const hint = document.querySelector('.multiselect-hint')!;
    expect(hint).toBeInTheDocument();
    fireEvent.click(within(hint as HTMLElement).getByRole('button'));
    expect(document.querySelector('.multiselect-hint')).toBeNull();
    fireEvent.change(screen.getByLabelText('画册排序'), { target: { value: 'totalSteps' } });
    expect(useUI.getState().shelfSort).toBe('totalSteps');
    expect(screen.getByText('Night Shift')).toBeInTheDocument();
  });

  it('narrows the grid from the search box and offers to clear an empty result', async () => {
    mockFetch({ 'GET /api/series': items, 'GET /api/update': {}, 'GET /api/jobs': [] });
    renderWithProviders(<WorksPage />);
    expect(await screen.findByText('雨夜便利店')).toBeInTheDocument();
    expect(screen.getByText('Night Shift')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('寻找一本画册...'), { target: { value: '便利店' } });
    expect(screen.getByText('雨夜便利店')).toBeInTheDocument();
    expect(screen.queryByText('Night Shift')).toBeNull();

    fireEvent.change(screen.getByLabelText('寻找一本画册...'), { target: { value: '不存在' } });
    expect(screen.getByText('没有符合条件的作品')).toBeInTheDocument();
    fireEvent.click(screen.getByText('清除筛选'));
    expect(screen.getByText('Night Shift')).toBeInTheDocument();

    // Legacy 画册状态: 待补齐 lists albums with scenes still missing an image.
    fireEvent.change(screen.getByDisplayValue('所有画册'), { target: { value: 'failed' } });
    expect(screen.queryByText('雨夜便利店')).toBeNull();
    expect(screen.getByText('晴天修理铺')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('画册状态'), { target: { value: 'complete' } });
    expect(screen.getByText('Night Shift')).toBeInTheDocument();
    expect(screen.queryByText('晴天修理铺')).toBeNull();
  });

  it('shows each album as N 幕 · state · created day and sorts like legacy', async () => {
    mockFetch({ 'GET /api/series': items, 'GET /api/update': {}, 'GET /api/jobs': [] });
    renderWithProviders(<WorksPage />);
    const card = (await screen.findByText('晴天修理铺')).closest('article')!;
    expect(within(card).getByText('4 幕')).toBeInTheDocument();
    const count = within(card).getByRole('img', { name: '1 张已采用的图' });
    expect(count).toHaveTextContent('1');
    expect(count.closest('[data-shelf-open]')).toBeNull();
    const full = screen.getByText('雨夜便利店').closest('article')!;
    expect(within(full).getByText('3 幕')).toHaveAttribute('title', '3 张已采用的图');
    expect(full.querySelector('.pic-count')).toBeNull();
    expect(within(card).getByText('待补齐')).toBeInTheDocument();
    expect(within(card).getByText('09.26')).toBeInTheDocument();
    const titles = () => screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(titles()).toEqual(['晴天修理铺', '雨夜便利店', 'Night Shift']);
    fireEvent.change(screen.getByLabelText('画册排序'), { target: { value: 'totalSteps' } });
    expect(titles()).toEqual(['晴天修理铺', '雨夜便利店', 'Night Shift']);
    expect(useUI.getState().shelfSort).toBe('totalSteps');
    fireEvent.change(screen.getByLabelText('画册排序'), { target: { value: 'manual' } });
    expect(titles()).toEqual(['晴天修理铺', '雨夜便利店', 'Night Shift']);
  });

  it('identifies imports alongside the original without renaming either book or fetching episodes', async () => {
    const calls = mockFetch({
      'GET /api/series': [
        card('base', '同名', { episode_count: 1, created_at: '2026-09-20T00:00:00' }),
        card('copy', '同名', {
          episode_count: 1,
          imported_episode_count: 1,
          panel_count: 4,
          created_at: '2026-09-26T00:00:00',
        }),
        card('mixed', '混合', {
          episode_count: 3,
          imported_episode_count: 1,
          created_at: '2026-09-21T00:00:00',
        }),
      ],
      'GET /api/update': {},
      'GET /api/jobs': [],
    });
    renderWithProviders(<WorksPage />);
    const label = '同名 · HTML 回导';
    const copy = await screen.findByRole('article', { name: label });
    expect(within(copy).getByRole('button', { name: label })).toBeInTheDocument();
    expect(within(copy).getByRole('heading', { name: '同名' })).toBeInTheDocument();
    const original = screen.getByRole('article', { name: '同名' });
    expect(within(original).queryByText('HTML 回导')).toBeNull();
    expect(screen.getByRole('article', { name: '混合 · 1 话回导' })).toHaveTextContent('1 话回导');
    fireEvent.click(within(copy).getByRole('button', { name: '画册操作' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText(/4 幕 · HTML 回导/)).toBeInTheDocument();
    fireEvent.keyDown(menu, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '精选展示' }));
    expect(await screen.findByRole('heading', { level: 2, name: '同名' })).toBeInTheDocument();
    expect(screen.getByText('4 幕 · HTML 回导')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /同名 · HTML 回导/ })).toHaveAttribute(
      'href',
      '/gallery/copy',
    );
    expect(calls.some((call) => call.url.includes('/episodes'))).toBe(false);
  });

  it('marks a generating album without fetching jobs or probing every album directory', async () => {
    const calls = mockFetch({
      'GET /api/series': items.map((s) => ({ ...s, generating: s.id === 'a' })),
      'GET /api/update': {},
    });
    renderWithProviders(<WorksPage />);
    const card = (await screen.findByText('雨夜便利店')).closest('article')!;
    expect(await within(card).findByText('生成中')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '生成中 · 1' })).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('/episodes') || c.url.startsWith('/api/jobs'))).toBe(
      false,
    );
    fireEvent.change(screen.getByLabelText('画册状态'), { target: { value: 'generating' } });
    expect(screen.queryByText('Night Shift')).toBeNull();
    expect(screen.getByText('雨夜便利店')).toBeInTheDocument();
  });

  it('keeps a complete album menu concise and hides missing-scene actions', async () => {
    mockFetch({ 'GET /api/series': items, 'GET /api/update': {}, 'GET /api/jobs': [] });
    renderWithProviders(<WorksPage />);
    const card = (await screen.findByText('Night Shift')).closest('article')!;
    fireEvent.click(within(card).getByRole('button', { name: '画册操作' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('2 幕 · 林夏 · 已齐备')).toBeInTheDocument();
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['星标收藏', '重命名…', '更换封面', '导出', '移入回收站Del']);
    expect(within(menu).queryByRole('menuitem', { name: /补齐缺失分幕/ })).toBeNull();
    expect(within(menu).queryByText('整理')).toBeNull();
  });

  it('renames an album from its menu', async () => {
    const calls = mockFetch({
      'GET /api/series': items,
      'GET /api/update': {},
      'GET /api/jobs': [],
      'PATCH /api/series/a': (body: unknown) => ({ ...items[0], ...(body as object) }),
    });
    renderWithProviders(<WorksPage />);
    const card = (await screen.findByText('雨夜便利店')).closest('article')!;
    fireEvent.contextMenu(card);
    fireEvent.click(await screen.findByRole('menuitem', { name: /重命名/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('画册名称'), { target: { value: '雨夜' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存名称' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ title: '雨夜' }),
    );
  });

  describe('补齐缺失分幕', () => {
    function Location() {
      const { pathname, search } = useLocation();
      return <output>{pathname + search}</output>;
    }
    const chapter = (id: string) => ({
      id,
      title: id,
      series_id: 'b',
      jobs: [],
      panels: [{ id: 'blank', order: 1 }],
    });
    const openShelf = (routes: Record<string, unknown>) => {
      const calls = mockFetch({
        'GET /api/series': items,
        'GET /api/collections': {
          collections: [],
          memberships: {},
          total_count: 3,
          unfiled_count: 3,
        },
        'GET /api/update': {},
        ...routes,
      });
      renderWithProviders(
        <>
          <WorksPage />
          <Toaster />
          <Location />
        </>,
      );
      return calls;
    };
    const fill = async () => {
      const card = (await screen.findByText('晴天修理铺')).closest('article')!;
      fireEvent.contextMenu(card);
      fireEvent.click(await screen.findByRole('menuitem', { name: /补齐缺失分幕/ }));
    };
    afterEach(() => {
      for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
    });

    it('checks all chapters and counts only confirmed empty, idle base panels', async () => {
      const calls = openShelf({
        'GET /api/workshop/production': [
          ...Array.from({ length: 50 }, (_, i) => ({ ...chapter(String(i)), panels: [] })),
          { ...chapter('moved'), series_id: 'elsewhere' },
          {
            ...chapter('ep_51'),
            panels: [
              { id: 'adopted', asset_id: 'image' },
              { id: 'candidate', has_candidate: true },
              { id: 'locked', locked: true },
              { id: 'pending' },
              { id: 'running' },
              { id: 'uncertain' },
              { id: 'failed' },
              { id: 'canceled' },
              { id: 'second', order: 10 },
              { id: 'first', order: 9 },
            ],
            jobs: [
              {
                id: 'job',
                owner: 'ep_51',
                state: 'running',
                items: [
                  ...['running', 'pending', 'uncertain', 'failed'].map((state) => ({
                    panel_id: state,
                    state,
                  })),
                  {
                    panel_id: 'canceled',
                    state: 'canceled',
                    error: { kind: 'canceled_after_send' },
                  },
                ],
              },
            ],
          },
        ],
        'POST /api/episodes/ep_51/render-missing': { job_id: 'job_1', panel_ids: ['first'] },
      });
      await fill();
      expect(await screen.findByText('已将 1 幕加入生成队列')).toBeInTheDocument();
      expect(calls.some((c) => c.url === '/api/workshop/production?series_ids=b')).toBe(true);
      expect(calls.filter((c) => c.method === 'POST')).toEqual([
        {
          method: 'POST',
          url: '/api/episodes/ep_51/render-missing',
          body: {
            series_id: 'b',
            panel_ids: ['first', 'second'],
            idempotency_key: expect.stringMatching(/\S/),
          },
        },
      ]);
    });

    it('opens retained results on archived albums at the exact job item without a new request', async () => {
      const calls = openShelf({
        'GET /api/series': [{ ...items[1], status: 'archived', panel_count: 1, adopted_count: 0 }],
        'GET /api/workshop/production': [
          {
            ...chapter('雨后'),
            title: '第一话 · 雨后',
            jobs: [
              {
                id: 'a&b',
                owner: '雨后',
                state: 'failed',
                items: [{ idx: 0, panel_id: 'blank', state: 'failed', save_pending: true }],
              },
            ],
          },
        ],
      });
      await fill();
      const dialog = within(await screen.findByRole('dialog', { name: '补图结果' }));
      expect(dialog.getByText('1 幕待保存')).toBeVisible();
      expect(dialog.getByRole('link')).toHaveTextContent('晴天修理铺 · 第一话 · 雨后');
      expect(dialog.getByText(/原结果已保留/)).toBeVisible();
      expect(dialog.queryByText(/加入生成队列/)).toBeNull();
      fireEvent.click(dialog.getByRole('link', { name: /第 1 幕.*晴天修理铺.*雨后.*查看并保存/ }));
      expect(await screen.findByText('/jobs?job=a%26b&item=0')).toBeVisible();
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    });

    it('queues only the blank panel and links each retained or unresolved frame in reading order', async () => {
      const calls = openShelf({
        'GET /api/workshop/production': [
          {
            ...chapter('night'),
            title: '夜航',
            panels: [
              { id: 'last', order: 4 },
              { id: 'first', order: 2 },
              { id: 'blank', order: 3 },
            ],
            jobs: [
              {
                id: 'j',
                owner: 'night',
                state: 'failed',
                items: [
                  { idx: 3, panel_id: 'last', state: 'failed', save_pending: true },
                  { idx: 7, panel_id: 'first', state: 'failed', save_pending: true },
                ],
              },
            ],
          },
          {
            ...chapter('晨曦'),
            jobs: [
              {
                id: 'j2',
                owner: '晨曦',
                state: 'canceled',
                items: [
                  {
                    idx: 2,
                    panel_id: 'blank',
                    state: 'canceled',
                    error: { kind: 'canceled_after_send' },
                  },
                ],
              },
            ],
          },
        ],
        'POST /api/episodes/night/render-missing': { job_id: 'z', panel_ids: ['blank'] },
      });
      await fill();
      const dialog = within(await screen.findByRole('dialog', { name: '补图结果' }));
      expect(dialog.getByText(/已将 1 幕加入生成队列.*2 幕待保存.*1 幕待核对/)).toBeVisible();
      const links = dialog.getAllByRole('link');
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        '/jobs?job=j&item=7',
        '/jobs?job=j&item=3',
        '/jobs?job=j2&item=2',
      ]);
      expect(links[0]).toHaveTextContent(/第 1 幕.*第 1 话.*夜航/);
      expect(links[1]).toHaveTextContent(/第 3 幕.*第 1 话.*夜航/);
      expect(links[2]).toHaveTextContent(/发出后已取消.*第 2 话.*晨曦/);
      expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
        expect.objectContaining({ panel_ids: ['blank'] }),
      ]);
    });

    it('preserves the original item from a late delivery conflict alongside earlier receipts and errors', async () => {
      const calls = openShelf({
        'GET /api/workshop/production': [chapter('ok'), chapter('lost'), chapter('late')],
        'POST /api/episodes/ok/render-missing': { job_id: 'accepted', panel_ids: ['blank'] },
        'POST /api/episodes/lost/render-missing': () => {
          throw new Error('连接中断');
        },
        'POST /api/episodes/late/render-missing': () =>
          Response.json(
            {
              kind: 'draft_delivery_conflict',
              detail: '冲突',
              review: { frame_number: 4, job_id: 'original', index: 8, state: 'failed' },
            },
            { status: 409 },
          ),
      });
      await fill();
      const dialog = within(await screen.findByRole('dialog', { name: '补图结果' }));
      expect(dialog.getByText(/已确认入队 1 幕.*1 项未能确认.*连接中断/)).toBeVisible();
      expect(dialog.getByText(/这一批没有入队/)).toBeVisible();
      expect(dialog.getByRole('link', { name: /第 4 幕.*late.*查看并保存/ })).toHaveAttribute(
        'href',
        '/jobs?job=original&item=8',
      );
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(3);
    });

    it('keeps partial receipts and reuses the lost request key only on explicit retry', async () => {
      let first = true;
      const calls = openShelf({
        'GET /api/workshop/production': () =>
          first ? [chapter('lost'), chapter('ok')] : [chapter('lost')],
        'POST /api/episodes/lost/render-missing': () => {
          if (first) {
            first = false;
            throw new Error('断开连接');
          }
          return { job_id: 'recovered', panel_ids: ['blank'] };
        },
        'POST /api/episodes/ok/render-missing': { job_id: 'accepted', panel_ids: ['blank'] },
      });
      await fill();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        /已确认入队 1 幕，1 项未能确认.*lost.*断开连接/,
      );
      const submissions = () => calls.filter((c) => c.method === 'POST');
      expect(submissions()).toHaveLength(2);
      await fill();
      expect(await screen.findByText('已将 1 幕加入生成队列')).toBeInTheDocument();
      expect(submissions()).toHaveLength(3);
      expect(submissions()[2]).toEqual(submissions()[0]);
    });

    it('does not claim completeness or submit a new job when only candidates remain', async () => {
      const calls = openShelf({
        'GET /api/workshop/production': [
          { ...chapter('choose'), panels: [{ id: 'p', has_candidate: true }] },
        ],
      });
      await fill();
      expect(await screen.findByText(/未采用的分幕都已有候选图/)).toBeInTheDocument();
      expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: '挑选画面' }));
      expect(await screen.findByText('/workshop/assembly/choose')).toBeInTheDocument();
    });
  });

  it.each([true, false])(
    'offers one import menu and creation action on the shelf (empty=%s)',
    async (empty) => {
      mockFetch({
        'GET /api/series': empty ? [] : items,
        'GET /api/update': {},
        'GET /api/jobs': [],
      });
      renderWithProviders(<WorksPage />);
      await screen.findByText(empty ? '还没有画册' : '雨夜便利店');
      expect(screen.getAllByRole('button', { name: /创作(第一本|新)画册/ })).toHaveLength(1);
      expect(screen.queryByRole('button', { name: '导入 HTML 画册' })).toBeNull();
      expect(screen.queryByRole('button', { name: '导入画册' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: '导入' }));
      const menu = await screen.findByRole('menu');
      expect(
        within(menu)
          .getAllByRole('menuitem')
          .map((item) => item.textContent),
      ).toEqual(['导入画册备份 (.mio.zip)', '导入离线网页画册 (.html)', '导入创作套装']);
      await userEvent.click(
        within(menu).getByRole('menuitem', { name: '导入离线网页画册 (.html)' }),
      );
      expect(await screen.findByRole('dialog', { name: '导入离线画册' })).toBeInTheDocument();
    },
  );
});

const routes = (extra: Record<string, unknown> = {}) => ({
  'GET /api/series': items,
  'GET /api/update': {},
  'GET /api/jobs': [],
  ...extra,
});

describe('WorksPage showcase', () => {
  beforeEach(() =>
    useUI.setState({ worksView: 'showcase', starred: [], shelfSort: 'createdAt', shelfOrder: [] }),
  );
  afterEach(() => vi.unstubAllGlobals());

  it('features one book at a time and leafs through with the buttons and arrow keys', async () => {
    mockFetch(routes());
    renderWithProviders(<WorksPage />);
    // Newest first: 晴天修理铺, 雨夜便利店, Night Shift.
    expect(
      await screen.findByRole('heading', { level: 2, name: '晴天修理铺' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Night Shift')).toBeNull();
    expect(screen.getByText('3 本画册')).toBeInTheDocument();
    expect(screen.getByText('01 / 03')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上一册' })).toBeDisabled();
    expect(screen.getByRole('link', { name: '翻开这本画册' })).toHaveAttribute(
      'href',
      '/gallery/b',
    );

    fireEvent.click(screen.getByRole('button', { name: '下一册' }));
    expect(screen.getByRole('heading', { level: 2, name: '雨夜便利店' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByRole('heading', { level: 2, name: 'Night Shift' })).toBeInTheDocument();
    expect(screen.getByText('03 / 03')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一册' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(screen.getByText('02 / 03')).toBeInTheDocument();

    // 紧凑网格 shows the whole shelf, and the choice is remembered.
    fireEvent.click(screen.getByRole('button', { name: /紧凑网格/ }));
    expect(screen.getByText('Night Shift')).toBeInTheDocument();
    expect(screen.getByText('晴天修理铺')).toBeInTheDocument();
    expect(useUI.getState().worksView).toBe('grid');
  });

  it('names the collection 遇见你，真好 by default and renames it in place', async () => {
    const calls = mockFetch(
      routes({ 'PATCH /api/settings': (body: unknown) => ({ ...(body as object) }) }),
    );
    renderWithProviders(<WorksPage />);
    const title = await screen.findByLabelText('重命名画册集');
    expect(title).toHaveValue('遇见你，真好');
    fireEvent.change(title, { target: { value: '夏日画册' } });
    fireEvent.blur(title);
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
        collection_title: '夏日画册',
      }),
    );
  });

  it('stars a book and filters the shelf to starred ones', async () => {
    mockFetch(routes());
    renderWithProviders(<WorksPage />);
    await screen.findByRole('heading', { level: 2, name: '晴天修理铺' });
    fireEvent.click(screen.getByRole('button', { name: '星标收藏' }));
    expect(useUI.getState().starred).toEqual(['b']);
    expect(screen.getByRole('button', { name: '取消星标' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    fireEvent.click(screen.getByRole('button', { name: /^星标$/ }));
    expect(screen.getByText('1 本画册')).toBeInTheDocument();
    expect(screen.getByText('01 / 01')).toBeInTheDocument();
  });

  it('picks a cover from the book’s images and can go back to the automatic one', async () => {
    const ep = {
      ...episode,
      series_id: 'b',
      takes: [
        { ...episode.takes[0], id: 't1', asset_id: 'img_first', status: 'candidate' },
        { ...episode.takes[0], id: 't2', asset_id: 'img_second', status: 'adopted' },
      ].map((t, i) => ({ ...t, panel_id: episode.panels[i % episode.panels.length].id })),
    } as Episode;
    const withCover = items.map((s) =>
      s.id === 'b' ? { ...s, cover_asset_id: 'img_second', cover_auto: false } : s,
    );
    const calls = mockFetch(
      routes({
        'GET /api/series': () => withCover,
        'GET /api/series/b/episodes': { items: [{ id: ep.id }], total: 1, offset: 0, limit: 50 },
        [`GET /api/episodes/${ep.id}`]: ep,
        'PATCH /api/series/b': (body: unknown) => {
          withCover[1] = { ...withCover[1], ...(body as object) };
          return withCover[1];
        },
      }),
    );
    renderWithProviders(<WorksPage />);
    await screen.findByRole('heading', { level: 2, name: '晴天修理铺' });
    const cover = screen.getByRole('link', { name: '翻开这本画册 · 晴天修理铺' });
    fireEvent.error(cover.querySelector('img')!);
    expect(cover.querySelector('img')).toBeNull();
    expect(cover.querySelector('.parchment-title')).toHaveAttribute('data-text', '晴天修理铺');
    expect(cover).toHaveAttribute('href', '/gallery/b');
    fireEvent.click(screen.getByRole('button', { name: /更换封面/ }));
    const dialog = await screen.findByRole('dialog');
    const current = await within(dialog).findByRole('option', { selected: true });
    expect(within(current).getByRole('img')).toHaveAttribute(
      'src',
      expect.stringContaining('img_second'),
    );

    fireEvent.click(within(dialog).getAllByRole('option')[0]);
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
        cover_asset_id: 'img_first',
      }),
    );
    await waitFor(() =>
      expect(cover.querySelector('img')).toHaveAttribute('src', assetUrl('img_first', 1024)),
    );
    fireEvent.click(screen.getByRole('button', { name: /紧凑网格/ }));
    const tile = screen.getByRole('button', { name: '晴天修理铺' });
    const image = within(tile).getByRole('img', { name: '晴天修理铺' });
    expect(image).toHaveAttribute('src', assetUrl('img_first', 480));
    fireEvent.error(image);
    expect(tile.querySelector('.parchment-title')).toHaveAttribute('data-text', '晴天修理铺');
    expect(tile.querySelector('.parchment-sub')).toHaveAttribute('data-text', '番外');
    expect(tile).toBeEnabled();
  });
});

describe('coverChoices', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('loads one summary image per chapter and only fetches the chosen chapter beyond page one', async () => {
    const pages = [
      Array.from({ length: 200 }, (_, index) => ({
        id: 'chapter_' + index,
        title: 'Chapter ' + index,
        cover_asset_id: index === 2 ? null : 'art_' + index,
        adopted_count: 1,
      })),
      [{ id: 'ep_201', title: 'Encore', cover_asset_id: 'art_201', adopted_count: 0 }],
    ];
    const calls = mockFetch({
      'GET /api/series/b/episodes': () => ({ items: pages.shift(), total: 201 }),
      'GET /api/episodes/ep_201': {
        ...episode,
        id: 'ep_201',
        title: 'Encore',
        series_id: 'b',
        takes: [
          { ...episode.takes[0], asset_id: 'art_201' },
          { ...episode.takes[1], asset_id: 'late_candidate' },
        ],
      },
      'PATCH /api/series/b': (body: unknown) => ({ ...series, id: 'b', ...(body as object) }),
    });
    const close = vi.fn();
    renderWithProviders(<CoverPicker series={items[1]} open onOpenChange={close} />);
    const select = await screen.findByRole('combobox', { name: '选择封面来源章节' });
    expect(select.querySelectorAll('option')).toHaveLength(201);
    expect(screen.getByRole('img', { name: 'Encore' })).toHaveAttribute(
      'src',
      expect.stringContaining('art_201'),
    );
    expect(calls.filter((c) => c.url.startsWith('/api/episodes/'))).toHaveLength(0);
    fireEvent.change(select, { target: { value: 'ep_201' } });
    const grid = await screen.findByRole('listbox');
    const choices = within(grid).getAllByRole('option');
    expect(choices).toHaveLength(2);
    expect(within(choices[1]).getByRole('img')).toHaveAttribute(
      'src',
      expect.stringContaining('late_candidate'),
    );
    expect(calls.filter((c) => c.url.startsWith('/api/episodes/')).map((c) => c.url)).toEqual([
      '/api/episodes/ep_201',
    ]);
    fireEvent.click(choices[1]);
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      cover_asset_id: 'late_candidate',
    });
  });

  it('keeps a failed directory distinct from an empty album and retries it', async () => {
    let failed = true;
    mockFetch({
      'GET /api/series/b/episodes': () =>
        failed
          ? Response.json({ detail: 'Directory offline' }, { status: 503 })
          : { items: [{ id: 'empty', title: 'No art', cover_asset_id: null }], total: 1 },
    });
    renderWithProviders(<CoverPicker series={items[1]} open onOpenChange={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Directory offline');
    expect(screen.queryByText(/这本画册还没有图/)).toBeNull();
    failed = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText(/这本画册还没有图/);
  });

  it('never offers art from a chapter moved to another album', async () => {
    mockFetch({
      'GET /api/series/b/episodes': {
        items: [{ id: episode.id, title: 'Moved', cover_asset_id: 'earlier_image' }],
      },
      ['GET /api/episodes/' + episode.id]: episode,
    });
    renderWithProviders(<CoverPicker series={items[1]} open onOpenChange={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('不属于这本画册');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('lists usable images in reading order, skipping rejected and variant takes', () => {
    const [p1, p2] = episode.panels;
    const take = episode.takes[0];
    const ep = {
      ...episode,
      panels: [
        { ...p1, order: 1 },
        { ...p2, order: 0 },
      ],
      takes: [
        { ...take, id: 'a', panel_id: p1.id, asset_id: 'late', status: 'adopted' },
        { ...take, id: 'b', panel_id: p2.id, asset_id: 'early', status: 'candidate' },
        { ...take, id: 'c', panel_id: p2.id, asset_id: 'nope', status: 'rejected' },
        { ...take, id: 'd', panel_id: p2.id, asset_id: 'alt', variant_id: 'v1' },
        { ...take, id: 'e', panel_id: 'gone', asset_id: 'orphan' },
      ],
    } as Episode;
    expect(coverChoices([ep]).map((c) => [c.asset_id, c.adopted])).toEqual([
      ['early', false],
      ['late', true],
    ]);
  });
});
