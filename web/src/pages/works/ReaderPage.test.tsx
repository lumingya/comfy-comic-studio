import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { keys } from '../../api/keys';
import type { Episode } from '../../api/types';
import { hasOpenedBook } from '../../app/onboarding';
import { useUI } from '../../app/ui-store';
import { ConfirmHost } from '../../components/confirm';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import { useStripHistory } from '../canvas/useStripHistory';
import { useEpisodeContext } from '../episode/EpisodePage';
import ReaderPage from './ReaderPage';
import { readLook, saveLook } from './edition';

const savedEpisode = {
  ...episode,
  strip: { ...episode.strip, lettering: [] },
  takes: [episode.takes[0], { ...episode.takes[0], id: 'second', panel_id: 'p1' }],
};
let currentEpisode: Episode = savedEpisode;
const geometry = {
  revision: 'saved-crop-lettering-1',
  width: 800,
  height: 4000,
  panel_boxes: { p0: [0, 400, 800, 1600], p1: [0, 2600, 800, 3800] } as Record<string, number[]>,
  captions: { p0: 'Resolved caption from server', p1: '' },
  display_captions: {} as Record<string, string>,
};
let metadata = geometry;

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div hidden>
      <span data-testid="location">{location.pathname + location.search}</span>
      <button data-testid="back" onClick={() => navigate(-1)} />
    </div>
  );
}

function LayoutProbe() {
  const { episode } = useEpisodeContext();
  const history = useStripHistory(episode.strip, episode.revision);
  return (
    <div aria-label="Layout editor" role="region">
      <input
        aria-label="Strip width"
        type="number"
        value={history.strip.width}
        onChange={(e) => history.change({ ...history.strip, width: e.target.valueAsNumber })}
      />
      <button onClick={history.undo}>Undo</button>
    </div>
  );
}

function mount(
  mode: string | null = 'single',
  layout: string | null = 'webtoon',
  suffix = '',
  episodeFailure?: Response,
  overrides: Record<string, unknown> = {},
) {
  if (mode !== null) localStorage.setItem('mio.reader.mode', mode);
  if (layout !== null) localStorage.setItem('mio.reader.layout', layout);
  const calls = mockFetch({
    'GET /api/series/ser_1': series,
    'GET /api/series/ser_1/episodes': () => {
      if (episodeFailure) {
        const response = episodeFailure;
        episodeFailure = undefined;
        return response;
      }
      return { items: [{ id: 'ep_1', title: '第一话' }] };
    },
    'GET /api/episodes/ep_1': () => currentEpisode,
    'GET /api/episodes/ep_1/reading': () => metadata,
    'GET /api/album-templates': [
      { id: 'mio-fit', title: '留白', description: '', options: {} },
      { id: 'export-monograph', title: '典藏画集', description: '', options: {} },
      { id: 'export-nocturne', title: '暗房放映', description: '', options: {} },
      { id: 'export-folio', title: '精装对页', description: '', options: {} },
    ],
    'GET /api/settings': {},
    'GET /api/export/presets': [],
    'POST /api/export/album': () =>
      new Response('<!doctype html><p>Complete saved composition</p>', {
        headers: { 'content-type': 'text/html' },
      }),
    ...overrides,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/gallery/ser_1${suffix}`]}>
        <LocationProbe />
        <ConfirmHost />
        <Routes>
          <Route path="/gallery/:seriesId" element={<ReaderPage />}>
            <Route path="export" element={null} />
            <Route path="layout" element={<LayoutProbe />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, calls };
}

beforeEach(() => {
  currentEpisode = savedEpisode;
  metadata = structuredClone(geometry);
  localStorage.clear();
  useUI.setState({ defaultReaderMode: 'webtoon' });
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.id === 'reader-canvas' ? 1400 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.id === 'reader-canvas' ? 900 : 0;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('saved reading composition', () => {
  it.each(['/export', '/layout'])(
    'rejects a foreign chapter link before opening %s',
    async (path) => {
      const { calls } = mount('single', 'webtoon', path + '?ep=foreign&q=rain&starred=1');
      expect(await screen.findByRole('alert')).toHaveTextContent('不属于这本画册');
      expect(calls.some((call) => call.url.startsWith('/api/episodes/'))).toBe(false);
      expect(calls.some((call) => call.method === 'POST')).toBe(false);
      expect(screen.getByRole('button', { name: '模板与导出' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '条漫排版' })).toBeDisabled();
      expect(screen.queryByRole('region', { name: 'Layout editor' })).toBeNull();
      expect(document.querySelector('.export-drawer-footer')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '阅读《第一话》' }));
      await screen.findByAltText('第 1 格');
      expect(screen.getByTestId('location')).toHaveTextContent(
        '/gallery/ser_1?q=rain&starred=1&ep=ep_1',
      );
      expect(screen.getByRole('button', { name: '条漫排版' })).toBeEnabled();
      expect(calls.some((call) => call.url.includes('foreign'))).toBe(false);
    },
  );

  it('does not preview a moved chapter when the directory is stale', async () => {
    currentEpisode = { ...savedEpisode, series_id: 'other_book' };
    saveLook('ser_1', 'export-monograph');
    const { calls } = mount('single', 'webtoon', '/export?ep=ep_1');
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: '阅读《第一话》' })).toBeNull();
    expect(screen.getByRole('button', { name: '回到作品' })).toBeEnabled();
    expect(screen.queryByTitle('展示模板预览')).toBeNull();
    expect(calls.some((call) => call.url.endsWith('/reading') || call.method === 'POST')).toBe(
      false,
    );
    expect(hasOpenedBook(series.id)).toBe(false);
  });

  it('offers a different chapter if the listed one disappeared just before loading', async () => {
    const { calls } = mount('single', 'webtoon', '?ep=deleted', undefined, {
      'GET /api/series/ser_1/episodes': {
        items: [
          { id: 'deleted', title: 'Old' },
          { id: 'ep_1', title: 'Still here' },
        ],
      },
      'GET /api/episodes/deleted': Response.json({ detail: 'missing' }, { status: 404 }),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('已被移走');
    expect(calls.some((call) => call.url.includes('ep_1'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '阅读《Still here》' }));
    await screen.findByAltText('第 1 格');
    expect(screen.getByRole('combobox', { name: '章节' })).toHaveValue('ep_1');
  });

  it('selects the requested chapter from the complete reading directory', async () => {
    let page = 0;
    mount('single', 'webtoon', '?ep=ep_1', undefined, {
      'GET /api/series/ser_1/episodes': () => ({
        items: page++ ? [{ id: 'ep_1', title: 'Second' }] : [{ id: 'early', title: 'First' }],
        total: 2,
      }),
    });
    const select = await screen.findByRole('combobox', { name: '章节' });
    expect(select).toHaveValue('ep_1');
    expect(select.querySelectorAll('option')).toHaveLength(2);
  });

  it('resets native paging on history chapter changes but keeps it in the same chapter', async () => {
    mount('single', 'webtoon', '?ep=ep_1', undefined, {
      'GET /api/series/ser_1/episodes': {
        items: [episode, { id: 'ep_2', title: '第二话' }],
      },
      'GET /api/episodes/ep_2': { ...savedEpisode, id: 'ep_2', title: '第二话' },
      'GET /api/episodes/ep_2/reading': { ...geometry, revision: 'chapter-two' },
    });
    const position = () => document.querySelector('#page-position');
    const next = () => fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await screen.findByAltText('第 1 格');
    const drawer = screen.getByRole('button', { name: '模板与导出' });
    fireEvent.click(drawer);
    fireEvent.click(drawer);
    const chapters = screen.getByRole('combobox', { name: '章节' });
    fireEvent.change(chapters, { target: { value: 'ep_2' } });
    await waitFor(() =>
      expect(screen.getByAltText('第 1 格')).toHaveAttribute(
        'src',
        expect.stringContaining('ep_2'),
      ),
    );
    next();
    expect(position()).toHaveTextContent('02 / 02');
    fireEvent.click(drawer);
    fireEvent.click(screen.getByTestId('back'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('ser_1?ep=ep_2'));
    expect(position()).toHaveTextContent('02 / 02');
    fireEvent.click(screen.getByTestId('back'));
    await waitFor(() => expect(chapters).toHaveValue('ep_1'));
    fireEvent.click(screen.getByTestId('back'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('ser_1?ep=ep_1'));
    expect(position()).toHaveTextContent('01 / 02');
    next();
    fireEvent.change(chapters, { target: { value: 'ep_2' } });
    await waitFor(() => expect(chapters).toHaveValue('ep_2'));
    expect(position()).toHaveTextContent('01 / 02');
  });

  it('imports an author ID, confirms a v2 replacement and keeps the selected edition and saved order', async () => {
    const id = 'press-summer';
    const path = '/api/series/ser_1/edition-orders/' + id;
    const native = { id: 'mio-fit', title: '留白', options: {} };
    const source = {
      id,
      title: '夏日',
      version: '1',
      author: 'A',
      options: {},
      edition: {
        width: 800,
        height: 1000,
        paper: '#ffffff',
        actions: ['reorder'],
        pages: [
          {
            frames: [
              { x: 10, y: 10, width: 780, height: 980, fit: 'contain', focal_x: 50, focal_y: 50 },
            ],
            labels: [],
            lines: [],
          },
        ],
      },
    };
    let installed: typeof source | undefined;
    const { calls } = mount('single', 'webtoon', '/export', undefined, {
      'GET /api/album-templates': () => (installed ? [native, installed] : [native]),
      'POST /api/album-templates': (body: unknown) => {
        installed = { ...(body as typeof source), ...{ source: 'user' } };
        return installed;
      },
      [`GET ${path}`]: {
        episode_id: 'ep_1',
        series_revision: 7,
        episode_revision: 3,
        panel_ids: ['p1', 'p0'],
        can_reorder: true,
      },
      [`DELETE /api/album-templates/${id}`]: () => {
        installed = undefined;
        return new Response(null, { status: 204 });
      },
    });
    const upload = async (tpl: typeof source) => {
      const input = document.querySelector<HTMLInputElement>(
        '.presentation-tools input[type=file]',
      )!;
      const file = Object.assign(new File([], 'summer.json'), {
        text: async () => JSON.stringify(tpl),
      });
      await waitFor(() => expect(screen.getByRole('button', { name: '导入' })).toBeEnabled());
      fireEvent.change(input, { target: { files: [file] } });
    };
    await screen.findByRole('button', { name: '留白' });
    fireEvent.click(screen.getByText('自定义与导入版式'));
    await upload(source);
    expect(await screen.findByRole('button', { name: '夏日' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.queryByRole('button', { name: '自定义' })).toBeNull();
    expect(readLook('ser_1')).toBe(id);
    const second = {
      ...source,
      title: '夏日 · 二版',
      version: '2',
      edition: { ...source.edition, paper: '#ffeedd' },
    };
    await upload(second);
    await screen.findByRole('button', { name: '更新版式' });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(installed?.version).toBe('1');
    await upload(second);
    fireEvent.click(await screen.findByRole('button', { name: '更新版式' }));
    const updated = await screen.findByRole('button', { name: second.title });
    expect(updated).toHaveAttribute('aria-pressed', 'true');
    expect(updated.querySelector('.edition-sheet')).toHaveStyle({ backgroundColor: '#ffeedd' });
    expect(readLook('ser_1')).toBe(id);
    const changes = calls.filter(
      ({ method, url }) => method === 'POST' && url === '/api/album-templates',
    );
    expect(changes.map(({ body }) => body)).toEqual([source, second]);
    fireEvent.click(await screen.findByRole('button', { name: '画面换位' }));
    expect(await screen.findByRole('button', { name: '位置 1 · 第 2 幕' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(calls.some(({ method }) => method === 'PUT')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '删除此模板' }));
    fireEvent.click(await screen.findByRole('button', { name: '删除此模板' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: second.title })).toBeNull());
    expect(readLook('ser_1')).toBe('mio-fit');
    expect(calls.filter(({ method }) => method === 'DELETE')).toHaveLength(1);
  });
  it('restores this book’s edition, refreshes its definition, and redraws after a swap', async () => {
    saveLook('ser_1', 'custom-zine');
    saveLook('ser_2', 'export-nocturne');
    let saved = false;
    let editable = false;
    const path = '/api/series/ser_1/edition-orders/custom-zine';
    const order = {
      series_revision: 5,
      episode_revision: 2,
      episode_id: 'ep_1',
      panel_ids: ['p0', 'p1'],
      can_reorder: true,
    };
    const { calls } = mount('single', 'webtoon', '', undefined, {
      'GET /api/album-templates': () => [
        {
          id: 'custom-zine',
          title: editable ? '初夏 · 修订' : '初夏',
          options: {},
          edition: {
            width: 800,
            height: 1000,
            paper: '#ffffff',
            actions: editable ? ['reorder'] : [],
            pages: [
              {
                frames: [
                  {
                    x: 40,
                    y: 40,
                    width: 720,
                    height: 920,
                    fit: 'contain',
                    focal_x: 50,
                    focal_y: 50,
                  },
                ],
                labels: [],
                lines: [],
              },
            ],
          },
        },
      ],
      [`GET ${path}`]: order,
      [`PUT ${path}`]: () => {
        saved = true;
        return { ...order, series_revision: 6, panel_ids: ['p1', 'p0'] };
      },
      'POST /api/export/album': () => new Response(saved ? '<p>Swapped</p>' : '<p>Original</p>'),
    });
    expect(await screen.findByTitle('展示模板预览')).toHaveAttribute('srcdoc', '<p>Original</p>');
    editable = true;
    fireEvent.click(screen.getByRole('button', { name: '模板与导出' }));
    expect(await screen.findByRole('button', { name: '初夏 · 修订' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(await screen.findByRole('button', { name: '画面换位' }));
    const [first, second] = screen.getAllByRole('button', { name: /位置 . · 第/ });
    fireEvent.click(first);
    fireEvent.click(second);
    fireEvent.click(screen.getByRole('button', { name: '保存顺序' }));
    await waitFor(() =>
      expect(screen.getByTitle('展示模板预览')).toHaveAttribute('srcdoc', '<p>Swapped</p>'),
    );
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    expect(
      calls
        .filter(({ url }) => url === '/api/export/album')
        .every(({ body }) => (body as { template_id: string }).template_id === 'custom-zine'),
    ).toBe(true);
    expect(readLook('ser_1')).toBe('custom-zine');
    expect(readLook('ser_2')).toBe('export-nocturne');
  });
  it('recovers the saved template after a failed catalog request before exporting', async () => {
    saveLook('ser_1', 'export-nocturne');
    let failed = true;
    mount('single', 'webtoon', '/export', undefined, {
      'GET /api/album-templates': () =>
        failed
          ? Response.json({ detail: 'template catalog unavailable' }, { status: 503 })
          : [{ id: 'export-nocturne', title: '暗房放映', options: {} }],
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('template catalog unavailable');
    const download = () => document.querySelector('.export-drawer-footer .btn.primary');
    expect(download()).toBeDisabled();
    expect(readLook('ser_1')).toBe('export-nocturne');
    failed = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('button', { name: '暗房放映' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await waitFor(() => expect(download()).toBeEnabled());
  });

  it('marks a book as opened only after a reading image loads', async () => {
    mount();
    const page = await screen.findByAltText('第 1 格');
    fireEvent.error(page);
    expect(hasOpenedBook(series.id)).toBe(false);
    Object.defineProperties(page, {
      naturalWidth: { value: 800 },
      naturalHeight: { value: 1200 },
    });
    fireEvent.load(page);
    expect(hasOpenedBook(series.id)).toBe(true);
  });

  it('waits briefly and shows progress only for the slow half of a spread', async () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockImplementation(function (
      this: HTMLImageElement,
    ) {
      return this.src.includes('/panels/p0/');
    });
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1200);
    mount('auto');
    const first = await screen.findByAltText('第 1 格');
    const second = screen.getByAltText('第 2 格');
    expect(first).toBeVisible();
    expect(screen.queryByText('正在载入画面…')).toBeNull();
    expect(await screen.findByRole('status')).toHaveTextContent('第 2 幕 正在载入画面…');
    fireEvent.load(second);
    expect(screen.queryByText('正在载入画面…')).toBeNull();
    expect(second).toBeVisible();
  });

  it('keeps a failed preload retryable across page turns without refreshing other pages', async () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockImplementation(function (
      this: HTMLImageElement,
    ) {
      return this.src.includes('/panels/p1/') && !this.src.includes('retry=');
    });
    const { calls } = mount();
    const first = await screen.findByAltText('第 1 格');
    const failed = screen.getByAltText('第 2 格');
    const stage = failed.closest<HTMLElement>('.mio-reading-stage')!;
    expect(stage.style.getPropertyValue('--mio-stage-backdrop')).toBe('');
    expect(screen.queryByRole('button', { name: '重新载入' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByRole('status')).toHaveTextContent('第 2 幕 画面未能载入');
    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    const retry = screen.getByRole('button', { name: '重新载入' });
    retry.focus();
    fireEvent.click(retry);
    const replacement = screen.getByAltText('第 2 格');
    expect(replacement.parentElement).toHaveFocus();
    expect(replacement).not.toBe(failed);
    expect(replacement).toHaveAttribute('src', failed.getAttribute('src') + '&retry=1');
    expect(replacement).toHaveStyle({ aspectRatio: '800 / 1200' });
    fireEvent.load(failed);
    fireEvent.error(failed);
    expect(screen.getByRole('status')).toHaveTextContent('正在载入画面…');
    Object.defineProperties(replacement, {
      naturalWidth: { value: 800 },
      naturalHeight: { value: 1200 },
    });
    fireEvent.load(replacement);
    expect(replacement).toBeVisible();
    expect(screen.queryByRole('status')).toBeNull();
    expect(stage.style.getPropertyValue('--mio-stage-backdrop')).toContain('&retry=1');
    expect(screen.getByAltText('第 1 格')).toBe(first);
    expect(document.querySelector('#page-position')).toHaveTextContent('02 / 02');
    expect(calls.some((call) => call.method !== 'GET')).toBe(false);
  });

  it('retries the saved strip in place after repeated failures, retaining its anchors', async () => {
    mount('continuous');
    const alt = '保存后的条漫，包含裁切、留白与嵌字';
    const strip = await screen.findByAltText(alt);
    const canvas = document.getElementById('reader-canvas')!;
    const anchor = canvas.querySelector('[data-page-anchor="1"]');
    canvas.scrollTop = 2450;
    fireEvent.error(strip);
    for (const attempt of [1, 2]) {
      const button = screen.getByRole('button', { name: '重新载入' });
      expect(button.closest('.reader-saved-strip')).toBe(
        strip.parentElement ?? anchor?.parentElement,
      );
      fireEvent.click(button);
      const next = screen.getByAltText(alt);
      expect(next).toHaveAttribute('src', strip.getAttribute('src') + '&retry=' + attempt);
      expect(next).toHaveStyle({ aspectRatio: '800 / 4000' });
      expect(canvas.querySelector('[data-page-anchor="1"]')).toBe(anchor);
      expect(canvas.scrollTop).toBe(2450);
      if (attempt === 1) fireEvent.error(next);
      else fireEvent.load(next);
    }
    expect(screen.getByAltText(alt)).toBeVisible();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('also records a loaded continuous strip', async () => {
    mount('continuous');
    const strip = await screen.findByAltText('保存后的条漫，包含裁切、留白与嵌字');
    expect(hasOpenedBook(series.id)).toBe(false);
    fireEvent.load(strip);
    expect(hasOpenedBook(series.id)).toBe(true);
  });

  it('reads the saved composition and changes reading modes when browser storage is disabled', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    mount(null, null);
    expect(await screen.findByAltText('第 1 格')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '连续' }));
    expect(await screen.findByAltText('保存后的条漫，包含裁切、留白与嵌字')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '单页' }));
    expect(await screen.findByAltText('第 1 格')).toBeInTheDocument();
  });

  it('recovers an unavailable reading template when its replacement cannot be remembered', async () => {
    localStorage.setItem('mio.reader.look', 'no-longer-installed');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is full', 'QuotaExceededError');
    });
    const { calls } = mount(null, null);
    expect(await screen.findByTitle('展示模板预览')).toBeInTheDocument();
    expect(calls.find((call) => call.url === '/api/export/album')?.body).toMatchObject({
      template_id: 'export-monograph',
    });
  });

  it('turns one short mobile panel per key and lets manual scrolling take over', async () => {
    const count = 120;
    const panels = Array.from({ length: count }, (_, i) => ({
      ...savedEpisode.panels[0],
      id: `mobile-${i}`,
      order: i,
      description: `Mobile scene ${i + 1}`,
    }));
    currentEpisode = {
      ...savedEpisode,
      panels,
      takes: panels.map((panel, i) => ({
        ...savedEpisode.takes[0],
        id: `mobile-take-${i}`,
        panel_id: panel.id,
      })),
    };
    metadata = {
      ...geometry,
      panel_boxes: Object.fromEntries(
        panels.map((panel, i) => [panel.id, [0, i * 300, 800, i * 300 + 280]]),
      ),
    };
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(count * 225);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(720);
    let anchorReads = 0;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const index = Number(this.dataset.pageAnchor);
      if (this.hasAttribute('data-page-anchor')) anchorReads++;
      const scroll = document.getElementById('reader-canvas')?.scrollTop ?? 0;
      const top = this.hasAttribute('data-page-anchor') ? 64 + index * 225 - scroll : 64;
      return new DOMRect(0, top, 390, 210);
    });
    const { client, calls } = mount('auto');
    await screen.findByAltText('Mobile scene 1');
    const previews = () =>
      client.getQueryCache().findAll({
        queryKey: ['reading-preview', { id: 'ep_1' }],
        type: 'active',
      });
    expect(previews()).toHaveLength(1);
    expect(JSON.stringify(previews()[0].queryKey).length).toBeLessThan(180);
    expect(screen.getByAltText('Mobile scene 1')).toHaveAttribute('width', '800');
    expect(screen.getByAltText('Mobile scene 1')).toHaveAttribute('height', '280');
    expect(screen.getByAltText('Mobile scene 120')).toHaveStyle({ width: 'min(100%, 800px)' });
    const root = document.getElementById('reader-canvas')!;
    Object.defineProperty(root, 'scrollTo', {
      configurable: true,
      value: ({ top }: ScrollToOptions) => {
        const next = Math.max(0, Math.min(top ?? 0, root.scrollHeight - root.clientHeight));
        if (root.scrollTop !== next) {
          root.scrollTop = next;
          fireEvent.scroll(root);
        }
      },
    });
    expect(root.style.overflowAnchor).toBe('none');
    anchorReads = 0;
    fireEvent.scroll(root);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(anchorReads).toBeGreaterThan(0);
    expect(anchorReads).toBeLessThanOrEqual(8);
    expect(document.querySelector('#page-position')).toHaveTextContent('01 / 120');
    for (const next of [2, 3, 4, 5]) {
      fireEvent.keyDown(document.body, { key: 'ArrowRight' });
      await waitFor(() =>
        expect(document.querySelector('#page-position')).toHaveTextContent(
          `${String(next).padStart(2, '0')} / 120`,
        ),
      );
      fireEvent(root, new Event('scrollend'));
    }
    const position = document.querySelector('#page-position')!;
    expect(root.querySelector('[data-page-cue]')).toBeNull();
    const previousFromScroll = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (position.textContent !== '11 / 120') return;
        observer.disconnect();
        // Press immediately after the scroll commits, before passive effects can update listeners.
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
        );
        resolve();
      });
      observer.observe(position, { childList: true, characterData: true, subtree: true });
    });
    fireEvent.wheel(root, { deltaY: 600 });
    root.scrollTop = 225 * 10 + 1;
    fireEvent.scroll(root);
    fireEvent(root, new Event('scrollend'));
    await previousFromScroll;
    await waitFor(() => expect(position).toHaveTextContent('10 / 120'));
    expect(calls.filter((call) => call.url.includes('/reading?'))).toHaveLength(1);
    await act(async () => {
      metadata = { ...metadata, revision: 'mobile-updated' };
      client.setQueryData(keys.episode('ep_1'), { ...currentEpisode, revision: 2 });
    });
    await waitFor(() =>
      expect(screen.getByAltText('Mobile scene 1')).toHaveAttribute(
        'src',
        expect.stringContaining('mobile-updated'),
      ),
    );
    expect(document.querySelector('#page-position')).toHaveTextContent('10 / 120');
    fireEvent.click(document.querySelector('[aria-controls="room-filmstrip"]')!);
    fireEvent.click(document.querySelector('#room-filmstrip button:last-child')!);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(document.querySelector('#page-position')).toHaveTextContent('120 / 120');
    fireEvent(root, new Event('scrollend'));
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(document.querySelector('#page-position')).toHaveTextContent('119 / 120');
    expect(root.querySelector('[data-page-anchor="118"] [data-page-cue]')).not.toBeNull();
    fireEvent.wheel(root, { deltaY: -600 });
    expect(root.querySelector('[data-page-cue]')).toBeNull();
    root.scrollTop = 225 * 115;
    fireEvent.scroll(root);
    await waitFor(() => expect(position).toHaveTextContent('116 / 120'));
    anchorReads = 0;
    root.scrollTop = root.scrollHeight - root.clientHeight - 0.5;
    fireEvent.scroll(root);
    fireEvent(root, new Event('scrollend'));
    await waitFor(() => expect(position).toHaveTextContent('120 / 120'));
    expect(anchorReads).toBeLessThanOrEqual(1);
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled();
    expect(root.querySelector('[data-page-cue]')).toBeNull();
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    expect(position).toHaveTextContent('119 / 120');
    expect(root.querySelector('[data-page-anchor="118"] [data-page-cue]')).not.toBeNull();
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(root.querySelectorAll('[data-page-cue]')).toHaveLength(1);
    expect(root.querySelector('[data-page-anchor="119"] [data-page-cue]')).not.toBeNull();
    fireEvent.pointerDown(root);
    expect(root.querySelector('[data-page-cue]')).toBeNull();
  });

  it('marks only the chosen box on a saved strip with side-by-side panels', async () => {
    metadata = {
      ...geometry,
      panel_boxes: { p0: [0, 800, 300, 1300], p1: [320, 800, 720, 1600] },
    };
    mount('continuous');
    await screen.findByAltText('保存后的条漫，包含裁切、留白与嵌字');
    const root = document.getElementById('reader-canvas')!;
    Object.defineProperty(root, 'scrollHeight', { value: 4000 });
    for (const anchor of root.querySelectorAll<HTMLElement>('[data-page-anchor]')) {
      vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 800, 1, 1));
    }
    expect(root.querySelector('[data-page-cue]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    const cue = root.querySelector('[data-page-cue]');
    expect(cue).toHaveAttribute('data-page-anchor', '1');
    expect(cue).toHaveStyle({ top: '20%', left: '40%', width: '50%', height: '20%' });
    fireEvent.touchStart(root);
    expect(root.querySelector('[data-page-cue]')).toBeNull();
    expect(cue).toHaveStyle({ top: '20%' });
    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    expect(root.querySelector('[data-page-cue]')).toHaveAttribute('data-page-anchor', '0');
    fireEvent.click(screen.getByRole('button', { name: '单页' }));
    await screen.findByAltText('第 1 格');
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(root.querySelector('[data-page-cue]')).toBeNull();
  });

  it('follows the visible order of hand-placed panels, even at the end of a saved strip', async () => {
    metadata = {
      ...geometry,
      panel_boxes: { p0: [0, 3500, 800, 3900], p1: [0, 800, 800, 2100] },
    };
    mount('continuous');
    await screen.findByAltText('保存后的条漫，包含裁切、留白与嵌字');
    const root = document.getElementById('reader-canvas')!;
    Object.defineProperties(root, { scrollHeight: { value: 4000 }, clientHeight: { value: 900 } });
    for (const anchor of root.querySelectorAll<HTMLElement>('[data-page-anchor]')) {
      const y = parseFloat(anchor.style.top) * 40;
      vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, y - root.scrollTop, 1, 1),
      );
    }
    const position = document.querySelector('#page-position')!;
    fireEvent.touchStart(root);
    root.scrollTop = 2400;
    fireEvent.scroll(root);
    await waitFor(() => expect(position).toHaveTextContent('02 / 02'));
    root.scrollTop = 3100;
    fireEvent.scroll(root);
    await waitFor(() => expect(position).toHaveTextContent('01 / 02'));
  });

  it('retries a failed chapter list without presenting it as an empty album', async () => {
    const { calls } = mount(
      'single',
      'webtoon',
      '',
      Response.json({ detail: 'chapter request temporarily failed' }, { status: 503 }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('chapter request temporarily failed');
    expect(document.querySelector('.room-empty')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByAltText('第 1 格');
    expect(calls.filter((call) => call.url === '/api/series/ser_1')).toHaveLength(1);
    expect(calls.filter((call) => call.url.startsWith('/api/series/ser_1/episodes'))).toHaveLength(
      2,
    );
  });

  it('closes an expanded filmstrip before leaving the reader', async () => {
    mount();
    await screen.findByAltText('第 1 格');
    expect(document.querySelectorAll('#room-filmstrip img')).toHaveLength(0);
    const film = document.querySelector<HTMLButtonElement>('[aria-controls="room-filmstrip"]')!;
    fireEvent.click(film);
    expect(document.querySelector('#room-filmstrip')).toBeVisible();
    expect(document.querySelectorAll('#room-filmstrip img')).toHaveLength(2);
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { bubbles: true, cancelable: true }));
    expect(document.querySelector('#room-filmstrip')).not.toBeVisible();
    expect(document.querySelectorAll('#room-filmstrip img')).toHaveLength(0);
    expect(film).toHaveFocus();
    expect(screen.getByRole('dialog')).toBeVisible();
  });
  it('falls back to Monograph when the saved template is no longer installed', async () => {
    localStorage.setItem('mio.reader.look', 'removed-template');
    const { calls } = mount();
    await screen.findByTitle('展示模板预览');
    await waitFor(() => expect(localStorage.getItem('mio.reader.look')).toBe('export-monograph'));
    const previews = calls.filter((call) => call.url === '/api/export/album');
    expect(previews.length).toBeGreaterThan(0);
    expect(
      previews.every(
        (call) => (call.body as { template_id: string }).template_id === 'export-monograph',
      ),
    ).toBe(true);
  });

  it.each(['webtoon', 'gallery', 'spread'])(
    'uses composited panels and saved captions in %s',
    async (layout) => {
      const { calls } = mount('single', layout);
      const image = await screen.findByAltText('第 1 格');
      const url = new URL(image.getAttribute('src')!, 'http://localhost');
      expect(url.pathname).toBe('/api/episodes/ep_1/panels/p0/image');
      expect(url.searchParams.get('width')).toBe('1600');
      expect(url.searchParams.get('revision')).toBe(geometry.revision);
      expect(document.querySelector('.scroll-caption')).toHaveTextContent(
        'Resolved caption from server',
      );
      expect(document.querySelector('#page-position')).toHaveTextContent(
        layout === 'spread' ? '01–02 / 02' : '01 / 02',
      );
      expect(
        [...document.querySelectorAll('img')].some((img) => img.src.includes('/api/assets/')),
      ).toBe(false);
      expect(calls.every((call) => call.method === 'GET')).toBe(true);
      expect(document.querySelector('.room-brand')).toBeNull();
      expect(document.querySelector('[data-mio-colophon]')).toBeNull();
      if (layout !== 'spread') {
        fireEvent.click(screen.getByRole('button', { name: '下一页' }));
        expect(document.querySelector('#page-position')).toHaveTextContent('02 / 02');
        fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
        expect(document.querySelector('#page-position')).toHaveTextContent('01 / 02');
      }
    },
  );

  it('returns from the trial to the drawer, then to its toggle on Escape or close', async () => {
    const user = userEvent.setup();
    localStorage.setItem('mio.reader.look', 'export-monograph');
    mount();
    await screen.findByTitle('展示模板预览');
    const reader = screen.getByRole('dialog');
    const toggle = screen.getByRole('button', { name: '模板与导出' });
    await user.click(toggle);
    const trial = await screen.findByRole('button', { name: '全屏试读' });
    await user.click(trial);
    const frame = await screen.findByTitle('画册全屏试读');
    const cancel = () => new Event('cancel', { bubbles: true, cancelable: true });
    fireEvent(frame.closest('dialog')!, cancel());
    expect(trial).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    fireEvent(reader, cancel());
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('button', { name: '收起模板与导出' }));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();

    await user.keyboard('{Enter}');
    const reopen = await screen.findByRole('button', { name: '全屏试读' });
    await user.click(reopen);
    const reopened = await screen.findByTitle('画册全屏试读');
    fireEvent(reopened.closest('dialog')!, cancel());
    expect(reopen).toHaveFocus();
    fireEvent.click(screen.getByTestId('back'));
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));
    expect(toggle).toHaveFocus();

    await user.keyboard('{Enter}');
    const layout = screen.getByRole('button', { name: '条漫排版' });
    layout.focus();
    fireEvent(reader, cancel());
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(layout).toHaveFocus();
  });

  it('keeps the native reader mounted across repeated drawer escapes and forced close requests', async () => {
    const user = userEvent.setup();
    mount();
    const toggle = await screen.findByRole('button', { name: '模板与导出' });
    const reader = toggle.closest('dialog')!;
    reader.open = true;
    for (let i = 0; i < 2; i++) {
      await user.click(toggle);
      const inside = await screen.findByRole('button', { name: '收起模板与导出' });
      inside.focus();
      expect(fireEvent.keyDown(inside, { key: 'Escape', isComposing: true })).toBe(true);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(fireEvent.keyDown(inside, { key: 'Escape' })).toBe(false);
      await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));
      expect(toggle).toHaveFocus();
      expect(fireEvent.keyDown(toggle, { key: 'Escape', repeat: true })).toBe(false);
      expect(reader.open).toBe(true);
    }
    await user.click(toggle);
    await screen.findByRole('button', { name: '收起模板与导出' });
    reader.showModal = () => {
      reader.open = true;
    };
    fireEvent(reader, new Event('cancel', { cancelable: false }));
    reader.open = false;
    fireEvent(reader, new Event('close'));
    expect(reader.open).toBe(true);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));
  });

  it.each(['success', 'retry', 'focus moved'])(
    'preserves keyboard focus through a Webtoon ZIP download (%s)',
    async (scenario) => {
      const user = userEvent.setup();
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      const download = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => undefined);
      const job = { id: 'job_export', state: 'completed', items: [] };
      const attachment = () =>
        new Response('file', {
          headers: {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="webtoon.zip"',
          },
        });
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      const file = vi.fn(async () => attachment()).mockReturnValueOnce(pending);
      const { calls } = mount('single', 'webtoon', '/export', undefined, {
        'GET /api/export/presets': [
          { id: 'webtoon', label: 'Webtoon', width: 800, max_height: 1280, format: 'JPEG' },
        ],
        'GET /api/episodes/ep_1/slices': { preset: 'webtoon', width: 800, heights: [1280, 640] },
        'POST /api/export/jobs/strip': job,
        'GET /api/jobs/job_export': job,
        'GET /api/export/jobs/job_export/file': file,
      });
      const format = await screen.findByLabelText('导出格式');
      await waitFor(() => expect(format).toBeVisible());
      await user.selectOptions(format, 'slices');
      await screen.findByText('切片预览');
      const quality = screen.getByLabelText('画质');
      await user.selectOptions(quality, 'q95');
      await user.tab();
      const submit = screen.getByRole('button', { name: '导出' });
      expect(submit).toHaveFocus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(file).toHaveBeenCalledTimes(1));
      expect(submit).toBeEnabled();
      expect(submit).toHaveAttribute('aria-disabled', 'true');
      expect(submit).toHaveFocus();
      await user.keyboard('{Enter}');
      const close = screen.getByRole('button', { name: '收起模板与导出' });
      if (scenario === 'focus moved') close.focus();
      if (scenario === 'retry') {
        finish(new Response(null, { status: 204 }));
        expect(await screen.findByRole('button', { name: '重新下载' })).toHaveFocus();
        await user.keyboard('{Enter}');
      } else {
        finish(attachment());
      }
      await screen.findByText(/下载已开始/);
      expect(download).toHaveBeenCalledTimes(1);
      expect(file).toHaveBeenCalledTimes(scenario === 'retry' ? 2 : 1);
      const requests = calls.filter(({ url }) => url === '/api/export/jobs/strip');
      expect(requests).toHaveLength(1);
      expect(requests[0].body).toMatchObject({ fmt: 'slices', preset: 'webtoon', quality: 95 });
      expect(submit).not.toHaveAttribute('aria-disabled');
      expect(scenario === 'focus moved' ? close : submit).toHaveFocus();
      if (scenario === 'success') {
        await user.tab({ shift: true });
        expect(quality).toHaveFocus();
      }
    },
  );

  it('keeps the slice plan and its retry reachable as the drawer changes columns', async () => {
    const columns = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', (query: string) =>
      query === '(min-width: 761px)' ? columns : { matches: false },
    );
    function resize(sideBySide: boolean) {
      act(() => {
        columns.matches = sideBySide;
        columns.dispatchEvent(new Event('change'));
      });
    }
    let attempts = 0;
    mount('single', 'webtoon', '/export', undefined, {
      'GET /api/episodes/ep_1/slices': () => {
        if (++attempts === 1) throw new TypeError('Failed to fetch');
        return { preset: 'webtoon', width: 800, heights: [1280, 640] };
      },
    });
    const format = await screen.findByLabelText('导出格式');
    const stage = document.querySelector('.room-stage');
    await waitFor(() => expect(format).toBeVisible());
    expect(stage).toHaveAttribute('inert');
    fireEvent.change(format, { target: { value: 'slices' } });
    const retry = () => screen.getByRole('button', { name: '重试预览' });
    await screen.findByText(/预览连接中断/);
    expect(retry().closest('.export-drawer-body')).toBeTruthy();
    retry().focus();
    resize(true);
    expect(stage).not.toHaveAttribute('inert');
    expect(stage).toContainElement(retry());
    expect(retry()).toHaveFocus();
    resize(false);
    expect(retry()).toHaveFocus();
    fireEvent.click(retry());
    const preview = await screen.findByText('切片预览');
    expect(preview.closest('.export-drawer-body')).toBeTruthy();
    expect(document.querySelectorAll('.slice-preview-crop')).toHaveLength(2);
    resize(true);
    expect(stage).toContainElement(screen.getByText('切片预览'));
    expect(attempts).toBe(2);
    resize(false);
    fireEvent.click(screen.getByRole('button', { name: '收起模板与导出' }));
    await waitFor(() => expect(stage).not.toHaveAttribute('inert'));
    expect(document.querySelector('.slice-preview')).toBeNull();
  });

  it('opens the same template gallery from the reader after viewing other formats', async () => {
    const { calls } = mount();
    const toggle = await screen.findByRole('button', { name: '模板与导出' });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    fireEvent.change(await screen.findByLabelText('导出格式'), { target: { value: 'slices' } });
    expect(screen.queryByRole('button', { name: '精装对页' })).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByRole('button', { name: '精装对页' }));
    await screen.findByTitle('展示模板预览');
    expect(readLook('ser_1')).toBe('export-folio');
    expect(calls.find((call) => call.url === '/api/export/album')?.body).toMatchObject({
      template_id: 'export-folio',
    });
    expect(calls.some((call) => call.url.startsWith('/api/export/jobs/'))).toBe(false);
    expect(screen.queryByRole('region', { name: 'Layout editor' })).toBeNull();
  });

  it('recovers the same album preview after a lost connection or service interruption', async () => {
    localStorage.setItem('mio.reader.look', 'export-monograph');
    let attempts = 0;
    const { calls } = mount('single', 'webtoon', '', undefined, {
      'POST /api/export/album': () => {
        if (++attempts === 1) throw new TypeError('Load failed');
        if (attempts === 2) return new Response('{"detail":"正在恢复服务"}', { status: 503 });
        return new Response('<p>Try again</p>');
      },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('预览连接中断');
    fireEvent.click(screen.getByRole('button', { name: '重试预览' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('正在恢复服务');
    fireEvent.click(screen.getByRole('button', { name: '重试预览' }));
    expect(await screen.findByTitle('展示模板预览')).toHaveAttribute('srcdoc', '<p>Try again</p>');
    expect(document.querySelector('.presentation-preview-wrap')).toHaveFocus();
    expect(document.getElementById('presentation-preview-status')).toBeNull();
    const previews = calls.filter((c) => c.url === '/api/export/album');
    expect(previews).toHaveLength(3);
    expect(previews[2].body).toEqual(previews[0].body);
  });

  it('keeps template validation errors visible without suggesting a network retry', async () => {
    localStorage.setItem('mio.reader.look', 'export-monograph');
    mount('single', 'webtoon', '', undefined, {
      'POST /api/export/album': () => new Response('{"detail":"缺少图片字段"}', { status: 422 }),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('缺少图片字段');
    expect(screen.queryByRole('button', { name: '重试预览' })).toBeNull();
  });

  it('gives the template its own reading area without an empty footer or success banner', async () => {
    localStorage.setItem('mio.reader.look', 'export-monograph');
    const { calls } = mount();
    const frame = await screen.findByTitle('展示模板预览');
    expect(frame).toHaveAttribute('srcdoc', expect.stringContaining('Complete saved composition'));
    expect(document.getElementById('reader')).toHaveAttribute('data-reader-view', 'preview');
    expect(frame.closest('.room-template')).not.toBeNull();
    expect(document.querySelector('.room-footer')).toBeNull();
    expect(document.getElementById('presentation-preview-status')).toBeNull();
    expect(screen.getByRole('button', { name: '条漫排版' })).toBeInTheDocument();
    expect(calls.find((c) => c.url === '/api/export/album')?.body).toMatchObject({
      lettered: true,
      template_id: 'export-monograph',
    });
  });

  it('forwards physical arrow keys to the template and leaves browser shortcuts alone', async () => {
    saveLook(series.id, 'export-monograph');
    mount();
    const frame = (await screen.findByTitle('展示模板预览')) as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {});
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'isComposing']) {
      expect(fireEvent.keyDown(document.body, { key: 'ArrowLeft', [modifier]: true })).toBe(true);
    }
    expect(post).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(post.mock.calls).toEqual([
      [{ type: 'mio-reader-turn', direction: -1 }, '*'],
      [{ type: 'mio-reader-turn', direction: 1 }, '*'],
    ]);
  });

  it('round-trips the preview frame, layout and reading direction through the iframe', async () => {
    localStorage.setItem('mio.reader.look', 'export-monograph');
    mount();
    const frame = (await screen.findByTitle('展示模板预览')) as HTMLIFrameElement;
    const child = frame.contentWindow!;
    const post = vi.spyOn(child, 'postMessage').mockImplementation(() => {});
    const position = { y: 117, spread: 2, frame: 7, mode: 'single', readingDirection: 'rtl' };
    window.dispatchEvent(
      new MessageEvent('message', {
        source: child,
        data: { type: 'mio-reader-state', ...position },
      }),
    );
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { type: 'mio-reader-state', y: 0, spread: 0 },
      }),
    );
    fireEvent.load(frame);
    expect(hasOpenedBook(series.id)).toBe(true);
    expect(post).toHaveBeenCalledWith({ type: 'mio-reader-restore', ...position }, '*');
    for (const framePoint of [0, 0.46, 1, 'start', 1.5, '0.4']) {
      const scroll = { y: 330, spread: 0, mode: 'template', frame: 3 };
      window.dispatchEvent(
        new MessageEvent('message', {
          source: child,
          data: { type: 'mio-reader-state', ...scroll, framePoint },
        }),
      );
      fireEvent.load(frame);
      const expected = framePoint === 1.5 || framePoint === '0.4' ? {} : { framePoint };
      expect(post).toHaveBeenLastCalledWith(
        { type: 'mio-reader-restore', ...scroll, ...expected },
        '*',
      );
    }
    window.dispatchEvent(
      new MessageEvent('message', {
        source: child,
        data: {
          type: 'mio-reader-state',
          y: 45,
          spread: 0,
          readingDirection: 'unknown',
          framePoint: 'start',
        },
      }),
    );
    fireEvent.load(frame);
    expect(post).toHaveBeenLastCalledWith({ type: 'mio-reader-restore', y: 45, spread: 0 }, '*');
  });

  it('keeps reader actions outside the layout area without an unused reading footer', async () => {
    mount('single', 'webtoon', '/layout');
    const editor = await screen.findByRole('region', { name: 'Layout editor' });
    expect(document.getElementById('reader')).toHaveAttribute('data-reader-view', 'layout');
    expect(editor.closest('.room-layout')).not.toBeNull();
    expect(document.querySelector('.room-footer')).toBeNull();
    expect(screen.getByRole('button', { name: '条漫排版' }).closest('.room-layout')).toBeNull();
  });

  it.each([
    ['episode', '/api/episodes/ep_1', keys.episode('ep_1'), savedEpisode],
    ['directory', '/api/series/ser_1/episodes', keys.episodesOf('ser_1'), { items: [episode] }],
    ['album', '/api/series/ser_1', keys.series('ser_1'), series],
  ] as const)(
    'preserves the layout draft and undo stack across a failed %s refresh',
    async (_, path, queryKey, data) => {
      let attempts = 0;
      const { client } = mount('single', 'webtoon', '/layout?ep=ep_1', undefined, {
        ['GET ' + path]: () =>
          ++attempts === 2 ? Response.json({ detail: 'temporary failure' }, { status: 500 }) : data,
      });
      const width = await screen.findByLabelText('Strip width');
      fireEvent.change(width, { target: { value: '900' } });
      await act(() => client.invalidateQueries({ queryKey }));
      expect(await screen.findByRole('alert')).toHaveTextContent('temporary failure');
      expect(width).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '模板与导出' })).toBeDisabled();
      fireEvent.change(width, { target: { value: '1000' } });
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(screen.getByLabelText('Strip width')).toHaveValue(1000);
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(width).toHaveValue(900);
      expect(attempts).toBe(3);
    },
  );

  it.each([
    ['deleted', () => Response.json({ detail: 'missing' }, { status: 404 })],
    ['moved', () => ({ ...savedEpisode, series_id: 'other' })],
  ] as const)(
    'stops editing a cached chapter when a refresh shows it was %s',
    async (_, changed) => {
      let loaded = false;
      const { client } = mount('single', 'webtoon', '/layout?ep=ep_1', undefined, {
        'GET /api/episodes/ep_1': () => (loaded ? changed() : savedEpisode),
      });
      await screen.findByLabelText('Strip width');
      loaded = true;
      await act(() => client.invalidateQueries({ queryKey: keys.episode('ep_1') }));
      expect(await screen.findByRole('alert')).toHaveTextContent('不属于这本画册');
      expect(screen.queryByLabelText('Strip width')).toBeNull();
      expect(screen.getByRole('button', { name: '条漫排版' })).toBeDisabled();
    },
  );

  it('does not reuse another chapter’s draft while the selected chapter fails to load', async () => {
    let fail = true;
    mount('single', 'webtoon', '/layout?ep=ep_1', undefined, {
      'GET /api/series/ser_1/episodes': {
        items: [episode, { id: 'ep_2', title: '第二话' }],
      },
      'GET /api/episodes/ep_2': () =>
        fail
          ? Response.json({ detail: 'second chapter unavailable' }, { status: 500 })
          : { ...savedEpisode, id: 'ep_2', strip: { ...episode.strip, width: 700 } },
    });
    const width = await screen.findByLabelText('Strip width');
    fireEvent.change(width, { target: { value: '900' } });
    fireEvent.change(screen.getByRole('combobox', { name: '章节' }), { target: { value: 'ep_2' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('second chapter unavailable');
    expect(screen.queryByLabelText('Strip width')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByLabelText('Strip width')).toHaveValue(700);
  });

  it('lets the layout editor open after an unrelated reader preview failure', async () => {
    mount('single', 'webtoon', '', undefined, {
      'GET /api/episodes/ep_1/reading': Response.json(
        { detail: 'preview failed' },
        { status: 500 },
      ),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('preview failed');
    fireEvent.click(screen.getByRole('button', { name: '条漫排版' }));
    expect(await screen.findByLabelText('Strip width')).toHaveValue(800);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads unsaved art continuously with separate captions instead of an auto-lettered strip', async () => {
    currentEpisode = {
      ...savedEpisode,
      strip: { ...savedEpisode.strip, panel_boxes: {}, crops: {}, lettering: [] },
    };
    metadata = {
      ...geometry,
      panel_boxes: { p0: [0, 0, 800, 400], p1: [0, 400, 800, 800] },
    };
    mount('continuous');
    await screen.findByAltText('第 1 格');
    expect(document.querySelector('.reader-saved-strip')).toBeNull();
    expect(document.querySelector('.scroll-caption')).toHaveTextContent(
      'Resolved caption from server',
    );
    expect(document.querySelectorAll('#reader-canvas img')).toHaveLength(2);
  });

  it('previews unlaid-out art without asking the template exporter to generate lettering', async () => {
    currentEpisode = {
      ...savedEpisode,
      strip: { ...savedEpisode.strip, panel_boxes: {}, crops: {}, lettering: [] },
    };
    localStorage.setItem('mio.reader.look', 'export-monograph');
    const { calls } = mount();
    await screen.findByTitle('展示模板预览');
    expect(calls.find((c) => c.url === '/api/export/album')?.body).toMatchObject({
      lettered: false,
      show_captions: true,
    });
  });

  it('offers restored local captions without treating imported artwork as a saved canvas', async () => {
    currentEpisode = {
      ...savedEpisode,
      strip: { ...savedEpisode.strip, panel_boxes: {}, crops: {}, lettering: [] },
    };
    metadata = { ...geometry, display_captions: { p0: '', p1: '' } };
    mount('continuous', 'webtoon', '/export');
    const skip = await screen.findByLabelText('跳过已排在图中的台词');
    expect(skip).toBeChecked();
    expect(document.querySelector('.scroll-caption')).toBeNull();
    fireEvent.click(skip);
    expect(skip).not.toBeChecked();
    expect(document.querySelector('.scroll-caption')).toHaveTextContent(
      'Resolved caption from server',
    );
    fireEvent.click(skip);
    expect(document.querySelector('.scroll-caption')).toBeNull();
  });

  it('honors the restored caption choice in a template without fetching another preview', async () => {
    currentEpisode = {
      ...savedEpisode,
      strip: { ...savedEpisode.strip, panel_boxes: {}, crops: {}, lettering: [] },
      takes: [
        {
          ...savedEpisode.takes[0],
          status: 'adopted',
          parameter_snapshot: { album_caption_with_local_text: 'Restored local caption' },
        },
      ],
    };
    saveLook('ser_1', 'export-monograph');
    const { calls } = mount('continuous', 'webtoon', '/export');
    await screen.findByTitle('展示模板预览');
    const skip = await screen.findByLabelText('跳过已排在图中的台词');
    fireEvent.click(skip);
    await waitFor(() =>
      expect(calls.filter((c) => c.url === '/api/export/album').at(-1)?.body).toMatchObject({
        lettered: false,
        show_captions: true,
        deduplicate_captions: false,
      }),
    );
    expect(calls.some((c) => c.url.endsWith('/reading'))).toBe(false);
  });

  it('keeps saved lettering but shows its scene text separately only when requested', async () => {
    currentEpisode = { ...savedEpisode, strip: episode.strip };
    metadata = { ...geometry, display_captions: { p0: '', p1: '' } };
    // The former automatically saved default is not an explicit choice to duplicate text.
    localStorage.setItem('mio.reader.export', JSON.stringify({ captions: true }));
    mount();
    const image = await screen.findByAltText('第 1 格');
    expect(image).toHaveAttribute('src', expect.stringContaining('/panels/p0/image'));
    expect(document.querySelector('.scroll-caption')).toBeNull();
    const details = screen.getByRole('button', { name: '本幕文字' });
    fireEvent.click(details);
    expect(details).toHaveAttribute('aria-pressed', 'true');
    expect(document.getElementById('room-info')).not.toHaveAttribute('hidden');
    expect(document.getElementById('room-info')).toHaveTextContent('Resolved caption from server');
    fireEvent.click(details);
    expect(document.getElementById('room-info')).toHaveAttribute('hidden');
  });

  it('omits the text control when a whole episode has no separate text', async () => {
    metadata = { ...geometry, captions: { p0: '', p1: '  \n ' } };
    mount();
    await screen.findByAltText('第 1 格');
    expect(screen.queryByRole('button', { name: '本幕文字' })).toBeNull();
    expect(document.getElementById('room-info')).toBeNull();
    expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled();
  });

  it('keeps the footer stable and pauses the text panel on frames with no caption', async () => {
    mount();
    const toggle = await screen.findByRole('button', { name: '本幕文字' });
    fireEvent.click(toggle);
    expect(screen.getByRole('complementary', { name: '本幕文字' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('complementary', { name: '本幕文字' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('complementary', { name: '本幕文字' })).toHaveTextContent(
      'Resolved caption from server',
    );
  });

  it.each(['左页台词', ''])(
    'includes the right page of a spread even when the left says %j',
    async (left) => {
      metadata = {
        ...geometry,
        captions: { p0: left, p1: '右页旁白' },
        display_captions: { p0: '', p1: '' },
      };
      mount('single', 'spread');
      fireEvent.click(await screen.findByRole('button', { name: '本屏文字' }));
      const info = screen.getByRole('complementary', { name: '本屏文字' });
      expect(Array.from(info.querySelectorAll('h3'), (e) => e.textContent)).toEqual(
        left ? ['第 1 幕', '第 2 幕'] : ['第 2 幕'],
      );
      expect(Array.from(info.querySelectorAll('p'), (e) => e.textContent)).toEqual(
        [left, '右页旁白'].filter(Boolean),
      );
    },
  );

  it('keeps uncovered panel text and partial captions beside a saved composition', async () => {
    currentEpisode = { ...savedEpisode, strip: episode.strip };
    metadata = {
      ...geometry,
      captions: { p0: 'Already embedded. Still below.', p1: 'Other panel narration' },
      display_captions: { p0: 'Still below.', p1: 'Other panel narration' },
    };
    mount();
    await screen.findByAltText('第 1 格');
    expect([...document.querySelectorAll('.scroll-caption')].map((p) => p.textContent)).toEqual([
      'Still below.',
      'Other panel narration',
    ]);
  });

  it('requests per-panel caption deduplication for saved templates without hiding all captions', async () => {
    currentEpisode = { ...savedEpisode, strip: episode.strip };
    localStorage.setItem('mio.reader.look', 'export-monograph');
    const { calls } = mount();
    await screen.findByTitle('展示模板预览');
    expect(calls.find((c) => c.url === '/api/export/album')?.body).toMatchObject({
      lettered: true,
      show_captions: true,
      deduplicate_captions: true,
    });
  });

  it('honors an explicit caption preference for a saved lettered template', async () => {
    currentEpisode = { ...savedEpisode, strip: episode.strip };
    localStorage.setItem('mio.reader.look', 'export-monograph');
    localStorage.setItem('mio.reader.export', JSON.stringify({ captionPreference: true }));
    const { calls } = mount();
    await screen.findByTitle('展示模板预览');
    expect(calls.find((c) => c.url === '/api/export/album')?.body).toMatchObject({
      lettered: true,
      show_captions: true,
      deduplicate_captions: false,
    });
  });

  it('uses one full strip with saved geometry anchors for continuous reading', async () => {
    mount('continuous');
    const image = await screen.findByAltText('保存后的条漫，包含裁切、留白与嵌字');
    const url = new URL(image.getAttribute('src')!, 'http://localhost');
    expect(url.pathname).toBe('/api/episodes/ep_1/strip.png');
    expect(url.searchParams.get('revision')).toBe(geometry.revision);
    expect(image).toHaveAttribute('width', '800');
    expect(image).toHaveAttribute('height', '4000');
    expect(document.querySelectorAll('#reader-canvas img')).toHaveLength(1);
    expect(document.querySelector('[data-page-anchor="0"]')).toHaveStyle({ top: '10%' });
    expect(document.querySelector('[data-page-anchor="1"]')).toHaveStyle({ top: '65%' });
    expect(document.querySelector('.reader-strip-captions')).toHaveTextContent(
      'Resolved caption from server',
    );
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(document.querySelector('#page-position')).toHaveTextContent('02 / 02');
    fireEvent.click(screen.getByRole('button', { name: '单页' }));
    expect(await screen.findByAltText('第 1 格')).toHaveAttribute(
      'src',
      expect.stringContaining('/panels/p0/image'),
    );
  });

  it('refreshes composed image URLs on episode and series edits', async () => {
    const { client, calls } = mount();
    const first = await screen.findByAltText('第 1 格');
    const firstUrl = first.getAttribute('src');
    metadata = { ...metadata, revision: 'new-crop' };
    await act(async () => {
      client.setQueryData(keys.episode('ep_1'), { ...savedEpisode, revision: 4 });
    });
    await waitFor(() =>
      expect(screen.getByAltText('第 1 格').getAttribute('src')).not.toBe(firstUrl),
    );
    const croppedUrl = screen.getByAltText('第 1 格').getAttribute('src');
    metadata = {
      ...metadata,
      revision: 'new-variables',
      captions: { ...metadata.captions, p0: 'Updated variable caption' },
    };
    await act(async () => {
      client.setQueryData(keys.series('ser_1'), { ...series, variables: { name: 'new' } });
    });
    await waitFor(() =>
      expect(screen.getByAltText('第 1 格').getAttribute('src')).not.toBe(croppedUrl),
    );
    expect(document.querySelector('.scroll-caption')).toHaveTextContent('Updated variable caption');
    expect(calls.filter((call) => call.url.startsWith('/api/episodes/ep_1/reading'))).toHaveLength(
      3,
    );
  });

  it('refreshes a restored chapter even if the restored revision is the same', async () => {
    const { client } = mount();
    await screen.findByAltText('第 1 格');
    metadata = { ...metadata, revision: 'restored-copy' };
    await act(async () => {
      client.setQueryData(keys.episode('ep_1'), {
        ...savedEpisode,
        panels: savedEpisode.panels.map((p) => ({
          ...p,
          description: p.description + ' restored',
        })),
      });
    });
    await waitFor(() =>
      expect(screen.getByAltText('第 1 格 restored')).toHaveAttribute(
        'src',
        expect.stringContaining('restored-copy'),
      ),
    );
  });

  it('fits new image dimensions after revision changes and ignores an old load', async () => {
    const { client } = mount('auto');
    const old = await screen.findByAltText('第 1 格');
    Object.defineProperties(old, { naturalWidth: { value: 800 }, naturalHeight: { value: 1200 } });
    fireEvent.load(old);
    expect(document.querySelector('.mio-reading-stage')).toHaveAttribute('data-count', '2');
    metadata = {
      ...metadata,
      revision: 'wide-crop',
      panel_boxes: { ...metadata.panel_boxes, p0: [0, 400, 800, 800] },
    };
    await act(async () => {
      client.setQueryData(keys.episode('ep_1'), { ...savedEpisode, revision: 4 });
    });
    await waitFor(() => expect(screen.getByAltText('第 1 格')).not.toBe(old));
    const current = screen.getByAltText('第 1 格');
    Object.defineProperties(current, {
      naturalWidth: { value: 800 },
      naturalHeight: { value: 400 },
    });
    fireEvent.load(current);
    fireEvent.load(old);
    expect(document.querySelector('.mio-reading-stage')).toHaveAttribute('data-count', '1');
    expect(current).toHaveAttribute('data-shape', 'wide');
  });
});
