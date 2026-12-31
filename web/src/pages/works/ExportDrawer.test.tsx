import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useToasts } from '../../components/toast';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { PresentationDrawer } from './ExportDrawer';
import type { ExportDraft } from './presentation';
import type { AlbumTemplateInfo } from '../../api/open';

const defaultDraft: ExportDraft = {
  themeColor: '',
  border: 0,
  signature: 'Mio',
  captions: true,
  deduplicateCaptions: true,
  prompts: false,
  profile: 'auto',
  preset: 'webtoon',
  quality: 'q90',
};
const completed = { id: 'job_export', state: 'completed', items: [] };
const attachment = () =>
  new Response('file', {
    headers: {
      'Content-Disposition': 'attachment; filename="book.zip"',
      'Content-Type': 'application/zip',
    },
  });
const routes = () => ({
  'POST /api/export/jobs/album': completed,
  'POST /api/export/jobs/portable': completed,
  'POST /api/export/jobs/strip': completed,
  'POST /api/export/jobs/source': completed,
  'GET /api/jobs/job_export': completed,
  'GET /api/export/jobs/job_export/file': attachment,
  'GET /api/export/presets': [
    { id: 'webtoon', label: '条漫平台', width: 800, max_height: 1280, format: 'JPEG' },
    { id: 'kuaikan', label: '国内平台', width: 750, max_height: 1500, format: 'JPEG' },
  ],
});
const choose = (value: string) =>
  fireEvent.change(screen.getByLabelText('导出格式'), { target: { value } });
const run = () => fireEvent.click(screen.getByRole('button', { name: '导出' }));
const recover = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

const edition: AlbumTemplateInfo = {
  id: 'export-color-issue',
  title: '赤字刊',
  description: '',
  author: 'Mio',
  source: 'builtin',
  options: { accent: '#cd4118', background: '#fff', paper: '#fff', text: '#111' },
  layout: 'editorial',
  layout_name: '双栏',
  edition: {
    width: 1000,
    height: 1200,
    paper: '#fffaf0',
    actions: ['reorder', 'zoom', 'browse'],
    pages: [
      {
        frames: [40, 520].map((x) => ({
          x,
          y: 200,
          width: 440,
          height: 900,
          focal_x: 60,
          focal_y: 50,
          fit: 'cover',
        })),
        labels: [
          {
            field: 'title',
            x: 40,
            y: 30,
            width: 920,
            height: 90,
            align: 'left',
            size: 70,
            color: '#bb1122',
            font: 'bold',
            digits: 1,
          },
        ],
        lines: [{ x1: 40, y1: 170, x2: 960, y2: 170, width: 10, color: '#bb1122' }],
      },
    ],
  },
};
const fixed = {
  ...edition,
  id: 'export-tideline',
  title: '海盐札记',
  edition: { ...edition.edition!, actions: [] },
};
const images = [
  { id: 'panel-1', thumb: '/img/1', number: 1 },
  { id: 'panel-3', thumb: '/img/3', number: 3 },
];
const editionProps = { infos: [edition, fixed], images };
const orderPath = '/api/series/ser_1/edition-orders/export-color-issue';
const initialOrder = {
  episode_id: 'ep_1',
  series_revision: 11,
  episode_revision: 2,
  can_reorder: true,
  panel_ids: ['panel-3', 'no-take', 'panel-1'],
};

function mount(overrides: Partial<ComponentProps<typeof PresentationDrawer>> = {}) {
  const onPlatform = vi.fn();
  const onClose = vi.fn();
  let current = overrides;
  function Harness() {
    const [draft, setDraft] = useState(defaultDraft);
    const [look, setLook] = useState('export-monograph');
    return (
      <PresentationDrawer
        open
        onClose={onClose}
        templates={[
          { id: 'export-monograph', title: '典藏画集', description: '' },
          { id: 'export-nocturne', title: '暗房放映', description: '' },
        ]}
        infos={[]}
        look={look}
        native="mio-fit"
        onLook={setLook}
        draft={draft}
        onDraft={(patch) => setDraft((current) => ({ ...current, ...patch }))}
        layout="webtoon"
        onLayout={vi.fn()}
        seriesId="ser_1"
        episodes={[{ id: 'ep_1', title: '第一话' }]}
        episodeId="ep_1"
        title="海风来信"
        lettered
        onPlatform={onPlatform}
        {...current}
      />
    );
  }
  const view = renderWithProviders(<Harness />);
  return {
    onPlatform,
    onClose,
    unmount: view.unmount,
    rerender: (patch: typeof overrides) => {
      current = { ...current, ...patch };
      view.rerender(<Harness />);
    },
  };
}

beforeEach(() => {
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:export'), revokeObjectURL: vi.fn() }),
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach((item) => useToasts.getState().dismiss(item.id));
});

it('keeps restored focus in view when the save notice shrinks the drawer body', () => {
  mockFetch(routes());
  const callbacks = new Map<Element, () => void>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private update: () => void) {}
      observe(el: Element) {
        callbacks.set(el, this.update);
      }
      disconnect() {
        for (const [el, update] of callbacks) if (update === this.update) callbacks.delete(el);
      }
    },
  );
  const view = mount();
  const control = screen.getByLabelText('导出格式');
  const body = control.closest<HTMLElement>('.export-drawer-body')!;
  const resize = callbacks.get(body)!;
  let height = 150;
  let top = 132;
  vi.spyOn(body, 'clientHeight', 'get').mockImplementation(() => height);
  vi.spyOn(body, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 20, 300, height));
  vi.spyOn(control, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, top, 180, 32));
  control.focus();
  resize();
  height = 105;
  resize();
  expect(body.scrollTop).toBe(43);
  expect(document.activeElement).toBe(control);
  height = 150;
  resize();
  top = 255; // the user has scrolled away from the focused control
  height = 105;
  resize();
  expect(body.scrollTop).toBe(43);
  view.rerender({ open: false });
  expect(callbacks.has(body)).toBe(false);
});

it.each(['html', 'pdf', 'zip'])(
  'uses the chosen page template for both trial reading and %s',
  async (format) => {
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/album': () => new Response('<article>Sheet 1</article>'),
    });
    mount({ ...editionProps, lettered: false });
    choose(format);
    const card = screen.getByRole('button', { name: fixed.title });
    fireEvent.click(card);
    expect(card).toHaveAttribute('aria-pressed', 'true');
    expect(card.querySelector('img')).toHaveAttribute('src', '/img/1');
    expect(card.querySelector('img')).toHaveStyle({
      objectPosition: '60% 50%',
      objectFit: 'cover',
    });
    expect(card.querySelector('text')).toHaveTextContent('海风来信');
    expect(card.querySelector('line')).toHaveAttribute('stroke', '#bb1122');
    expect(screen.queryByRole('button', { name: '画面换位' })).toBeNull();
    expect(screen.getByRole('option', { name: '高清图包 · ZIP' })).toHaveValue('zip');
    if (format !== 'html') expect(screen.queryByLabelText(/^图片处理/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
    await screen.findByTitle('画册全屏试读');
    fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
    run();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => call.url)).toEqual([
      '/api/export/album',
      '/api/export/jobs/' + (format === 'html' ? 'album' : 'portable'),
    ]);
    for (const { body } of posts) {
      expect(body).toMatchObject({
        template_id: fixed.id,
        title: '海风来信',
        episode_ids: ['ep_1'],
        lettered: true,
      });
      for (const key of ['theme_color', 'border', 'signature', 'panel_ids'])
        expect(body).not.toHaveProperty(key);
    }
    expect(posts[0].body).toMatchObject({ image_profile: 'preview', include_source_data: false });
    if (format !== 'html') expect(posts[1].body).toMatchObject({ image_profile: 'auto', format });
    expect(calls.some((call) => call.url.includes('/edition-orders/'))).toBe(false);
  },
);

it('uses the same caption choice for trial and exported art even after toggling visibility', async () => {
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': () => new Response('<p>Pages</p>'),
  });
  mount({ ...editionProps, lettered: false });
  const skip = () => screen.queryByLabelText('跳过已排在图中的台词');
  expect(skip()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: edition.title }));
  const captions = screen.getByLabelText('放大单图时显示旁白与台词');
  expect(skip()).toBeChecked();
  fireEvent.click(skip()!);
  fireEvent.click(captions);
  expect(skip()).toBeNull();
  fireEvent.click(captions);
  expect(skip()).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
  await screen.findByTitle('画册全屏试读');
  fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter((c) => c.method === 'POST');
  expect(posts).toHaveLength(2);
  for (const { body } of posts)
    expect(body).toMatchObject({
      lettered: true,
      show_captions: true,
      deduplicate_captions: false,
      include_source_data: false,
    });
  choose('zip');
  expect(skip()).toBeNull();
});

it('keeps hidden text out of the trial and export when a layout has no zoom action', async () => {
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': () => new Response('<p>Full page</p>'),
  });
  mount({ ...editionProps, draft: { ...defaultDraft, prompts: true } });
  fireEvent.click(screen.getByRole('button', { name: fixed.title }));
  expect(screen.queryByText('更多设置')).toBeNull();
  expect(screen.queryByLabelText('放大单图时显示旁白与台词')).toBeNull();
  expect(screen.queryByLabelText('跳过已排在图中的台词')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
  await screen.findByTitle('画册全屏试读');
  fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  for (const { body } of calls.filter((call) => call.method === 'POST')) {
    expect(body).toMatchObject({
      show_captions: false,
      show_prompts: false,
      include_source_data: false,
    });
  }
});

it('previews and downloads the selected opening view only for an opted-in HTML reader', async () => {
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': () => new Response('<main>Sea</main>'),
  });
  const book: AlbumTemplateInfo = {
    ...edition,
    id: 'custom-opt-in',
    title: '海风',
    edition: null,
    reader: null,
    controls: ['initial_view'],
  };
  const onLayout = vi.fn();
  mount({ templates: [book], infos: [book], look: book.id, layout: 'spread', onLayout });
  const mode = screen.getByLabelText('打开 HTML 时的版式');
  expect(mode).toHaveValue('spread');
  fireEvent.change(mode, { target: { value: 'gallery' } });
  expect(onLayout).toHaveBeenCalledWith('gallery');
  fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
  await screen.findByTitle('画册全屏试读');
  fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter((call) => call.method === 'POST');
  expect(posts).toHaveLength(2);
  for (const { body } of posts) {
    expect(body).toMatchObject({ template_id: book.id, initial_view: 'double' });
  }
});

it('uses the template author’s controls for its card, trial and download after switching looks', async () => {
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': () => new Response('<main>Station</main>'),
  });
  const train: AlbumTemplateInfo = {
    ...edition,
    id: 'train-copy',
    reader: 'midnight',
    title: '列车副本',
    layout: 'cinema',
    edition: null,
    controls: ['captions', 'signature', 'initial_view'],
  };
  mount({
    templates: [train],
    infos: [train],
    draft: { ...defaultDraft, themeColor: '#ffaaaa', border: 4, prompts: true },
  });
  const card = screen.getByRole('button', { name: train.title });
  fireEvent.click(card);
  expect(card.querySelector('[data-reader="midnight"]')).toHaveStyle({
    '--thumb-accent': train.options.accent,
  });
  fireEvent.click(screen.getByText('更多设置'));
  expect(screen.getByLabelText('创作者签名')).toHaveValue('Mio');
  expect(screen.queryByLabelText('打开 HTML 时的版式')).toBeNull();
  expect(screen.getByLabelText('包含旁白与台词')).toBeChecked();
  expect(screen.queryByLabelText('附带提示词')).toBeNull();
  expect(screen.queryByLabelText('主题色')).toBeNull();
  expect(screen.queryByLabelText('分镜框线 / px')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
  await screen.findByTitle('画册全屏试读');
  fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter((call) => call.method === 'POST');
  expect(posts).toHaveLength(2);
  for (const { body } of posts) {
    expect(body).toMatchObject({
      template_id: train.id,
      title: '海风来信',
      show_captions: true,
      show_prompts: false,
      signature: 'Mio',
    });
    expect(body).not.toHaveProperty('theme_color');
    expect(body).not.toHaveProperty('border');
    expect(body).not.toHaveProperty('initial_view');
  }
});

it('uses the same complete edited signature in the trial and the offline download', async () => {
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': () => new Response('<main>Album</main>'),
  });
  mount();
  fireEvent.click(screen.getByText('更多设置'));
  const signature = '雨'.repeat(119) + '🎐';
  fireEvent.change(screen.getByLabelText('创作者签名'), { target: { value: signature + '尾' } });
  fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
  await screen.findByTitle('画册全屏试读');
  fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter((call) => call.method === 'POST');
  expect(posts).toHaveLength(2);
  for (const { body } of posts) expect(body).toMatchObject({ signature });
});

it('previews the saved order only on layouts that allow it, appending newly illustrated scenes', () => {
  mockFetch(routes());
  const saved = { ep_1: ['removed', 'panel-3'] };
  mount({ ...editionProps, editionOrders: { [edition.id]: saved, [fixed.id]: saved } });
  const thumbs = (name: string) =>
    [...screen.getByRole('button', { name }).querySelectorAll('img')].map((img) =>
      img.getAttribute('src'),
    );
  expect(thumbs(edition.title)).toEqual(['/img/3', '/img/1']);
  expect(thumbs(fixed.title)).toEqual(['/img/1', '/img/3']);
});

it('uses the whole first page for orientation and the printed area for a tie', () => {
  mockFetch(routes());
  const layout = fixed.edition;
  const page = layout.pages[0];
  const wide = {
    ...page,
    frames: page.frames.map((frame) => ({ ...frame, width: 400, height: 400 })),
  };
  const pageTemplate = {
    ...fixed,
    edition: { ...layout, orientation: 'page' as const, landscape_pages: [wide] },
  };
  mount({ infos: [pageTemplate], images });
  const card = screen.getByRole('button', { name: fixed.title });
  const [first, second] = card.querySelectorAll('img');
  const load = (img: HTMLImageElement, width: number, height: number) => {
    Object.defineProperties(img, {
      naturalWidth: { value: width, configurable: true },
      naturalHeight: { value: height, configurable: true },
    });
    fireEvent.load(img);
  };
  load(first, 200, 100);
  load(second, 100, 200);
  expect(card.querySelector('svg')).toHaveAttribute('viewBox', '0 0 1000 1200');
  load(second, 200, 100);
  expect(card.querySelector('svg')).toHaveAttribute('viewBox', '0 0 1200 1000');
});

it('swaps adopted images and preserves scenes with no take in the versioned order', async () => {
  const calls = mockFetch({
    ...routes(),
    [`GET ${orderPath}`]: initialOrder,
    [`PUT ${orderPath}`]: {
      ...initialOrder,
      series_revision: 12,
      panel_ids: ['panel-1', 'no-take', 'panel-3'],
    },
  });
  mount(editionProps);
  const card = screen.getByRole('button', { name: edition.title });
  fireEvent.click(card);
  fireEvent.click(await screen.findByRole('button', { name: '画面换位' }));
  expect(card.querySelector('img')).toHaveAttribute('src', '/img/3');
  expect(screen.getByRole('button', { name: '保存顺序' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '位置 1 · 第 3 幕' }));
  fireEvent.click(screen.getByRole('button', { name: '位置 2 · 第 1 幕' }));
  expect(screen.getByRole('button', { name: '位置 1 · 第 1 幕' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '保存顺序' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(calls).toContainEqual({
    method: 'GET',
    url: orderPath + '?episode_id=ep_1',
    body: undefined,
  });
  expect(calls.filter((call) => call.method === 'PUT')).toEqual([
    {
      method: 'PUT',
      url: orderPath,
      body: {
        episode_id: 'ep_1',
        expected_series_revision: 11,
        expected_episode_revision: 2,
        panel_ids: ['panel-1', 'no-take', 'panel-3'],
      },
    },
  ]);
  expect(card.querySelector('img')).toHaveAttribute('src', '/img/1');
});

it.each([
  ['builtin', 'Mio', fixed.edition],
  ['user', 'Somebody else', fixed.edition],
  ['user', 'Mio', null],
] as const)(
  'protects occupied IDs from imported editions (%s, %s)',
  async (source, author, current) => {
    const calls = mockFetch({
      ...routes(),
      'GET /api/album-templates': [{ ...fixed, source, author, edition: current }],
      'POST /api/album-templates': (body: unknown) => body,
    });
    mount(editionProps);
    const input = document.querySelector<HTMLInputElement>('.presentation-tools input[type=file]')!;
    const title = source === 'builtin' ? '雨'.repeat(76) + '📮最终章' : fixed.title;
    const file = Object.assign(new File([], 'import.json'), {
      text: async () => JSON.stringify({ ...fixed, title }),
    });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(calls.some(({ method }) => method === 'POST')).toBe(true));
    expect(calls.find(({ method }) => method === 'POST')?.body).toMatchObject({
      id: expect.stringMatching(/^my-/),
      title: source === 'builtin' ? '雨'.repeat(76) + '📮 副本' : fixed.title + ' 副本',
      edition: fixed.edition,
    });
  },
);

it('reloads a conflicted order before accepting any further swaps', async () => {
  let revision = 11;
  const calls = mockFetch({
    ...routes(),
    [`GET ${orderPath}`]: () => ({ ...initialOrder, series_revision: revision }),
    [`PUT ${orderPath}`]: () => {
      revision++;
      return new Response(JSON.stringify({ detail: 'modified' }), { status: 409 });
    },
  });
  mount(editionProps);
  fireEvent.click(screen.getByRole('button', { name: edition.title }));
  fireEvent.click(await screen.findByRole('button', { name: '画面换位' }));
  fireEvent.click(screen.getByRole('button', { name: '位置 1 · 第 3 幕' }));
  fireEvent.click(screen.getByRole('button', { name: '位置 2 · 第 1 幕' }));
  fireEvent.click(screen.getByRole('button', { name: '保存顺序' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('作品已更新');
  expect(screen.getByRole('button', { name: '位置 1 · 第 1 幕' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: '重新载入' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '位置 1 · 第 3 幕' })).toBeEnabled(),
  );
  expect(screen.getByRole('button', { name: '保存顺序' })).toBeDisabled();
  expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
});

it('tracks canvas sections, individual images and fixed pages as the format and episode change', () => {
  mockFetch(routes());
  const { rerender } = mount(editionProps);
  expect(screen.getByText('当前话按画布分段')).toHaveTextContent('第一话');
  choose('pdf');
  expect(screen.getByText('每段画布一页，保留留白和跨格文字。')).toBeVisible();
  const canvasButton = () => screen.getByRole('button', { name: '按画布分段导出' });
  expect(canvasButton()).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: fixed.title }));
  expect(canvasButton()).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByText(/每段画布一页/)).toBeNull();
  choose('html');
  expect(screen.getByText('导出当前话')).toHaveTextContent('第一话');
  choose('zip');
  expect(screen.queryByText(/画布按段保存/)).toBeNull();
  fireEvent.click(canvasButton());
  expect(screen.getByText('画布按段保存为图片，附简易阅读页。')).toBeVisible();
  rerender({ ...editionProps, lettered: false });
  expect(screen.getByRole('button', { name: '逐图导出' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText('图片文件与简易阅读页。')).toBeVisible();
  choose('pdf');
  expect(screen.getByText(/每幅画面一页/)).toBeVisible();
  choose('html');
  expect(screen.getByText('导出当前话')).toHaveTextContent('第一话');
  rerender(editionProps);
  choose('long');
  expect(screen.queryByText('当前话按画布分段')).toBeNull();
  choose('source');
  expect(screen.getByText('导出整本作品')).toBeVisible();
  expect(screen.getByText(/可导入 Mio 继续编辑/)).toBeVisible();
});

it('describes baked text, limits PDF to page encodings and clears archival intent on reopen', () => {
  mockFetch(routes());
  const view = mount();
  const profile = () => screen.getByLabelText(/^图片处理/);
  fireEvent.click(screen.getByLabelText('包含旁白与台词'));
  expect(screen.getByText(/只隐藏图外配文/)).toBeVisible();
  fireEvent.click(screen.getByLabelText('包含旁白与台词'));
  expect(screen.queryByText(/只隐藏图外配文/)).toBeNull();
  fireEvent.change(profile(), { target: { value: 'clean' } });
  expect(screen.getByText(/无损 PNG/)).toBeVisible();
  fireEvent.change(profile(), { target: { value: 'archive' } });
  expect(screen.getByText(/即使关闭回导资料/)).toBeVisible();
  expect(screen.getByRole('button', { name: '导出 · 图片归档' })).toBeVisible();
  fireEvent.click(screen.getByLabelText(/^附带可回导资料/));
  expect(screen.getByRole('button', { name: '导出 · 归档及回导资料' })).toBeVisible();
  choose('pdf');
  expect(profile()).toHaveValue('auto');
  expect(profile().querySelectorAll('option')).toHaveLength(2);
  expect(screen.getByRole('button', { name: '导出' })).toBeVisible();
  choose('zip');
  expect(profile()).toHaveValue('archive');
  expect(screen.queryByText(/即使关闭回导资料/)).toBeNull();
  choose('html');
  expect(profile()).toHaveValue('archive');
  view.rerender({ open: false });
  view.rerender({ open: true });
  expect(profile()).toHaveValue('auto');
  expect(screen.getByRole('button', { name: '导出' })).toBeVisible();
});

it.each(['html', 'pdf', 'zip'])(
  'downloads only %s with the settings available for that format',
  async (format) => {
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/jobs/album': completed,
      'POST /api/export/jobs/portable': completed,
    });
    mount();
    choose(format);
    expect(screen.getAllByRole('button', { name: '导出' })).toHaveLength(1);
    expect(screen.queryByRole('group', { name: '画册版式' }) !== null).toBe(format === 'html');
    expect(screen.queryByLabelText('包含旁白与台词') !== null).toBe(format !== 'pdf');
    expect(screen.queryByLabelText('平台预设')).toBeNull();
    if (format === 'html') fireEvent.click(screen.getByRole('button', { name: '暗房放映' }));
    fireEvent.change(screen.getByLabelText(/^图片处理/), { target: { value: 'publish' } });
    run();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
    const requests = calls.filter((call) => call.method === 'POST');
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(
      format === 'html' ? '/api/export/jobs/album' : '/api/export/jobs/portable',
    );
    expect(requests[0].body).toMatchObject({
      episode_ids: ['ep_1'],
      title: '海风来信',
      lettered: true,
      image_profile: 'publish',
      ...(format === 'html' ? { template_id: 'export-nocturne', signature: 'Mio' } : { format }),
    });
    expect(calls.some((call) => call.url.includes('/bundle'))).toBe(false);
  },
);

it.each(['html', 'pdf', 'zip'])(
  'exports a 150-character album title as %s within the API title limit',
  async (format) => {
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/jobs/album': completed,
      'POST /api/export/jobs/portable': completed,
    });
    const title = '海'.repeat(150);
    mount({ title });
    choose(format);
    run();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
    const requests = calls.filter((call) => call.method === 'POST');
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toMatchObject({ title: title.slice(0, 120) });
    expect(screen.getAllByText(title).length).toBeGreaterThan(0);
  },
);

it('keeps the 120th character intact for both edition preview and portable export', async () => {
  const title = '海'.repeat(119) + '📮';
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': () => new Response('<article>Sheet 1</article>'),
  });
  mount({ ...editionProps, title: title + '尾声' });
  choose('pdf');
  fireEvent.click(screen.getByRole('button', { name: fixed.title }));
  fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
  await screen.findByTitle('画册全屏试读');
  fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter((call) => call.method === 'POST');
  expect(posts.map((call) => call.url)).toEqual(['/api/export/album', '/api/export/jobs/portable']);
  for (const post of posts) expect(post.body).toMatchObject({ title });
});

it('exports slices with the chosen platform and quality', async () => {
  const calls = mockFetch({ ...routes(), 'GET /api/episodes/ep_1/export': {} });
  const { onPlatform } = mount();
  choose('slices');
  await screen.findByRole('option', { name: '国内平台' });
  expect(onPlatform).toHaveBeenLastCalledWith(true);
  expect(screen.queryByLabelText(/^图片处理/)).toBeNull();
  expect(screen.queryByRole('group', { name: '画册版式' })).toBeNull();
  fireEvent.change(screen.getByLabelText('平台预设'), { target: { value: 'kuaikan' } });
  fireEvent.change(screen.getByLabelText('画质'), { target: { value: 'lossless' } });
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const requests = calls.filter((call) => call.url === '/api/export/jobs/strip');
  expect(requests).toHaveLength(1);
  expect(requests[0].body).toMatchObject({
    episode_id: 'ep_1',
    fmt: 'slices',
    preset: 'kuaikan',
    quality: 0,
  });
  choose('html');
  expect(onPlatform).toHaveBeenLastCalledWith(false);
});

it.each([
  ['lossless', null],
  ['q90', 90],
] as const)(
  'exports a long image with %s quality and no ineffective platform settings',
  async (quality, query) => {
    const calls = mockFetch({ ...routes(), 'GET /api/episodes/ep_1/export': {} });
    const { onPlatform } = mount();
    choose('slices');
    await screen.findByRole('option', { name: '国内平台' });
    fireEvent.change(screen.getByLabelText('平台预设'), { target: { value: 'kuaikan' } });
    expect(onPlatform).toHaveBeenLastCalledWith(true);
    choose('long');
    expect(onPlatform).toHaveBeenLastCalledWith(false);
    expect(screen.queryByLabelText('平台预设')).toBeNull();
    expect(screen.queryByText(/750 px/)).toBeNull();
    expect(screen.queryByLabelText(/^图片处理/)).toBeNull();
    expect(screen.queryByRole('group', { name: '画册版式' })).toBeNull();
    fireEvent.change(screen.getByLabelText('画质'), { target: { value: quality } });
    run();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
    const requests = calls.filter((call) => call.url === '/api/export/jobs/strip');
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toMatchObject({
      episode_id: 'ep_1',
      fmt: 'long',
      preset: 'webtoon',
      quality: query,
    });
  },
);

it('downloads the entire editable source without requiring a selected episode', async () => {
  const calls = mockFetch(routes());
  const blob = vi.spyOn(Response.prototype, 'blob');
  mount({ episodeId: undefined, episodes: [] });
  expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
  choose('source');
  expect(screen.getByRole('button', { name: '导出' })).toBeEnabled();
  expect(screen.queryByLabelText(/^图片处理/)).toBeNull();
  expect(screen.queryByRole('group', { name: '画册版式' })).toBeNull();
  expect(screen.queryByLabelText('套装名称')).toBeNull();
  expect(screen.getByText('导出整本作品')).toBeInTheDocument();
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  expect(calls.filter((call) => call.method === 'POST')).toEqual([
    {
      method: 'POST',
      url: '/api/export/jobs/source',
      body: { series_id: 'ser_1', idempotency_key: expect.any(String) },
    },
  ]);
  expect(calls.some((call) => call.url.includes('/bundle'))).toBe(false);
  expect(blob).not.toHaveBeenCalled();
});

it('aborts waiting for editable source when the drawer unmounts without canceling its job', async () => {
  let bundleSignal: AbortSignal | null | undefined;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/api/jobs/job_export')) {
      bundleSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    if (String(input).endsWith('/api/export/jobs/source')) {
      return Promise.resolve(new Response(JSON.stringify({ ...completed, state: 'running' })));
    }
    return Promise.resolve(
      new Response(JSON.stringify([]), { headers: { 'content-type': 'application/json' } }),
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  const view = mount({ episodeId: undefined, episodes: [] });
  choose('source');
  run();
  await waitFor(() => expect(bundleSignal).toBeDefined());
  view.unmount();
  expect(bundleSignal?.aborted).toBe(true);
  expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/cancel'))).toBe(false);
});

it('uses the full source title after clearing a custom kit name', async () => {
  const title = '风'.repeat(119) + '📮尾声';
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/ser_1': { title, presets: [] },
    'GET /api/series/ser_1/episodes': { items: [{ id: 'ep_1', title: '第一话' }], total: 1 },
    'POST /api/creation-kits/export': attachment,
  });
  mount({ title });
  choose('kit');
  await screen.findByLabelText('第一话');
  const name = screen.getByLabelText('套装名称');
  expect(name).toHaveAttribute('placeholder', title);
  fireEvent.change(name, { target: { value: '别名' } });
  fireEvent.change(name, { target: { value: '' } });
  run();
  await screen.findByText('文件已下载');
  const sent = calls.find((call) => call.url === '/api/creation-kits/export');
  expect(sent?.body).toMatchObject({ series_id: 'ser_1' });
  expect(sent?.body).not.toHaveProperty('title');
});

it('includes only selected storyboards and presets in a creation kit, including later pages', async () => {
  let page = 0;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/ser_1': { presets: [{ id: 'pre_1', title: '林夏' }] },
    'GET /api/series/ser_1/episodes': () =>
      ++page === 1
        ? { items: [{ id: 'ep_1', title: '第一话' }], total: 2 }
        : { items: [{ id: 'ep_2', title: '第二话' }], total: 2 },
    'POST /api/creation-kits/export': attachment,
  });
  mount();
  choose('kit');
  await screen.findByRole('checkbox', { name: '第二话' });
  expect(screen.getByRole('checkbox', { name: '第一话' })).toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', { name: '第一话' }));
  expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: '第二话' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '林夏' }));
  const kitTitle = '海风'.repeat(59) + '集📮';
  fireEvent.change(screen.getByLabelText('套装名称'), { target: { value: kitTitle + '尾' } });
  expect(screen.queryByRole('group', { name: '画册版式' })).toBeNull();
  expect(screen.queryByLabelText(/^图片处理/)).toBeNull();
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('文件已下载'));
  expect(calls.filter((call) => call.method === 'POST')).toEqual([
    {
      method: 'POST',
      url: '/api/creation-kits/export',
      body: {
        series_id: 'ser_1',
        episode_ids: ['ep_2'],
        preset_ids: ['pre_1'],
        title: kitTitle,
      },
    },
  ]);
  expect(calls.filter((call) => call.url.includes('/episodes?')).map((call) => call.url)).toEqual([
    '/api/series/ser_1/episodes?offset=0&limit=200',
    '/api/series/ser_1/episodes?offset=1&limit=200',
  ]);
});

it('removes missing kit items after a refresh and preserves the remaining selection order', async () => {
  const episodes = [
    { id: 'ep_1', title: '第一话' },
    { id: 'ep_2', title: '第二话' },
    { id: 'ep_3', title: '第三话' },
  ];
  const presets = [
    { id: 'pre_1', title: '林夏' },
    { id: 'pre_2', title: '海边' },
    { id: 'pre_3', title: '水彩' },
  ];
  let changed = false;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/ser_1': () => ({ presets: changed ? presets.slice(1) : presets }),
    'GET /api/series/ser_1/episodes': () => ({
      items: changed ? [episodes[0], episodes[2]] : episodes,
    }),
    'POST /api/creation-kits/export': attachment,
  });
  mount();
  choose('kit');
  await screen.findByLabelText('第三话');
  await screen.findByLabelText('水彩');
  for (const name of ['第一话', '第三话', '第二话', '第一话', '水彩', '林夏', '海边']) {
    fireEvent.click(screen.getByLabelText(name));
  }
  choose('source');
  changed = true;
  choose('kit');
  expect(await screen.findByRole('status')).toHaveTextContent('请核对剩余勾选项');
  expect(screen.queryByLabelText('第二话')).toBeNull();
  expect(screen.queryByLabelText('林夏')).toBeNull();
  expect(screen.getByLabelText('第三话')).toBeChecked();
  expect(screen.getByLabelText('水彩')).toBeChecked();
  run();
  await screen.findByText('文件已下载');
  expect(calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([
    {
      series_id: 'ser_1',
      episode_ids: ['ep_3', 'ep_1'],
      preset_ids: ['pre_3', 'pre_2'],
    },
  ]);
});

it('requires a new selection when the only checked storyboard disappears', async () => {
  const first = { id: 'ep_1', title: '第一话' };
  let items = [first, { id: 'ep_2', title: '第二话' }];
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/ser_1': { presets: [] },
    'GET /api/series/ser_1/episodes': () => ({ items }),
    'POST /api/creation-kits/export': attachment,
  });
  const view = mount();
  choose('kit');
  fireEvent.click(await screen.findByLabelText('第二话'));
  fireEvent.click(screen.getByLabelText('第一话'));
  view.rerender({ open: false });
  items = [first];
  view.rerender({ open: true });
  choose('kit');
  await screen.findByText('请至少勾选一个分镜。');
  expect(screen.getByLabelText('第一话')).not.toBeChecked();
  expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
  run();
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
  fireEvent.click(screen.getByLabelText('第一话'));
  run();
  await screen.findByText('文件已下载');
  expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
    episode_ids: ['ep_1'],
    preset_ids: [],
  });
});

it('explains why an empty album cannot export a creation kit', async () => {
  mockFetch({
    ...routes(),
    'GET /api/series/ser_1': { presets: [] },
    'GET /api/series/ser_1/episodes': { items: [] },
  });
  mount({ episodeId: undefined, episodes: [] });
  choose('kit');
  expect(await screen.findByRole('status')).toHaveTextContent('这本画册还没有分话');
  expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
});

it.each(['series', 'directory'])(
  'blocks kit export from stale data until a failed %s refresh is retried',
  async (kind) => {
    let failed = false;
    const error = () => new Response(JSON.stringify({ detail: '暂时读取失败' }), { status: 503 });
    const calls = mockFetch({
      ...routes(),
      'GET /api/series/ser_1': () =>
        failed && kind === 'series' ? error() : { presets: [{ id: 'pre_1', title: '林夏' }] },
      'GET /api/series/ser_1/episodes': () =>
        failed && kind === 'directory' ? error() : { items: [{ id: 'ep_1', title: '第一话' }] },
      'POST /api/creation-kits/export': attachment,
    });
    mount();
    choose('kit');
    fireEvent.click(await screen.findByLabelText('林夏'));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出' })).toBeEnabled());
    choose('source');
    failed = true;
    choose('kit');
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时读取失败');
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    expect(screen.getByLabelText('林夏')).toBeChecked();
    failed = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '导出' })).toBeEnabled());
    run();
    await screen.findByText('文件已下载');
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
      episode_ids: ['ep_1'],
      preset_ids: ['pre_1'],
    });
  },
);

it('keeps the selected format after an export error and retries the same endpoint', async () => {
  let attempts = 0;
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/jobs/portable': () =>
      ++attempts === 1
        ? new Response(JSON.stringify({ detail: '导出暂时失败' }), { status: 503 })
        : completed,
  });
  mount();
  choose('pdf');
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('导出暂时失败');
  expect(screen.getByLabelText('导出格式')).toHaveValue('pdf');
  expect(screen.queryByRole('button', { name: '导出当前版本' })).toBeNull();
  recover('重试上次提交');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  expect(calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual([
    '/api/export/jobs/portable',
    '/api/export/jobs/portable',
  ]);
  const posts = calls.filter((call) => call.method === 'POST');
  expect(posts[0].body).toEqual(posts[1].body);
});

it.each(['completed', 'failed', 'header', 'outside', 'blurred'])(
  'returns focus only when Cancel still has it as the export settles (%s)',
  async (scenario) => {
    const user = userEvent.setup();
    let finish!: (job: typeof completed) => void;
    mockFetch({
      ...routes(),
      'POST /api/export/jobs/album': { ...completed, state: 'running' },
      'GET /api/jobs/job_export': new Promise((resolve) => {
        finish = resolve;
      }),
    });
    mount();
    const submit = screen.getByRole('button', { name: '导出' });
    submit.focus();
    await user.keyboard('{Enter}');
    const cancel = await screen.findByRole('button', { name: '取消' });
    await user.tab({ shift: true });
    expect(cancel).toHaveFocus();

    if (scenario === 'header') screen.getByRole('button', { name: '收起模板与导出' }).focus();
    if (scenario === 'outside')
      renderWithProviders(<button>阅读</button>)
        .getByText('阅读')
        .focus();
    if (scenario === 'blurred') cancel.blur();
    const target = ['completed', 'failed'].includes(scenario) ? submit : document.activeElement;
    if (scenario === 'failed') {
      finish({ ...completed, state: 'failed' });
      await screen.findByRole('alert');
    } else {
      finish(completed);
      await screen.findByText(/下载已开始/);
    }
    expect(cancel).not.toBeInTheDocument();
    expect(target).toHaveFocus();
  },
);

it.each(['close', 'unmount'])('leaves focus restoration to the reader on %s', async (action) => {
  mockFetch({ ...routes(), 'GET /api/jobs/job_export': { ...completed, state: 'running' } });
  const view = mount();
  const submit = screen.getByRole('button', { name: '导出' });
  run();
  (await screen.findByRole('button', { name: '取消' })).focus();
  const focus = vi.spyOn(submit, 'focus');
  if (action === 'close') view.rerender({ open: false });
  else view.unmount();
  expect(focus).not.toHaveBeenCalled();
});

it.each(['html', 'source'])(
  'cancels the active %s export and retries that frozen job without a second submission',
  async (format) => {
    let state = 'running';
    let confirm!: () => void;
    const pending = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/jobs/album': { ...completed, state },
      'POST /api/export/jobs/source': { ...completed, state },
      'GET /api/jobs/job_export': () => ({ ...completed, state }),
      'POST /api/jobs/job_export/cancel': async () => {
        await pending;
        state = 'canceled';
        return { ...completed, state };
      },
      'POST /api/jobs/job_export/retry': () => {
        state = 'completed';
        return completed;
      },
    });
    mount();
    choose(format);
    run();
    const cancel = await screen.findByRole('button', { name: '取消' });
    cancel.focus();
    act(() => {
      cancel.click();
      cancel.click();
    });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    expect(cancel).toBeEnabled();
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    confirm();
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: '重试上次导出' })).toHaveFocus();
    recover('重试上次导出');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual([
      `/api/export/jobs/${format === 'source' ? 'source' : 'album'}`,
      '/api/jobs/job_export/cancel',
      '/api/jobs/job_export/retry',
    ]);
  },
);

it('retries a failed task and downloads its result instead of rendering a new snapshot', async () => {
  let failed = true;
  const calls = mockFetch({
    ...routes(),
    'GET /api/jobs/job_export': () =>
      failed
        ? {
            ...completed,
            state: 'failed',
            items: [{ error: { message: '磁盘空间不足' } }],
          }
        : completed,
    'POST /api/jobs/job_export/retry': () => {
      failed = false;
      return completed;
    },
  });
  mount();
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('磁盘空间不足');
  expect(screen.getByText(/上次任务会使用提交时的内容/)).toBeVisible();
  recover('重试上次导出');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  expect(calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual([
    '/api/export/jobs/album',
    '/api/jobs/job_export/retry',
  ]);
});

it('recovers a lost submission response using the same idempotency key', async () => {
  let lost = true;
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/jobs/album': () => {
      if (lost) {
        lost = false;
        throw new TypeError('network interrupted');
      }
      return completed;
    },
  });
  mount();
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('network interrupted');
  expect(screen.queryByRole('button', { name: '导出当前版本' })).toBeNull();
  recover('重试上次提交');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter((call) => call.method === 'POST');
  expect(posts).toHaveLength(2);
  expect(posts[0].body).toEqual(posts[1].body);
  expect(posts[0].body).toMatchObject({ idempotency_key: expect.stringMatching(/^export-/) });
});

it('downloads a completed result again after a network failure without retrying the task', async () => {
  let lost = true;
  const calls = mockFetch({
    ...routes(),
    'GET /api/export/jobs/job_export/file': () => {
      if (lost) {
        lost = false;
        throw new TypeError('download interrupted');
      }
      return attachment();
    },
  });
  mount();
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('download interrupted');
  recover('重新下载');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  expect(calls.filter((call) => call.url.endsWith('/file'))).toHaveLength(2);
});

it('keeps the completed source for another download when the browser receives HTTP 204', async () => {
  let empty = true;
  const calls = mockFetch({
    ...routes(),
    'GET /api/export/jobs/job_export/file': () =>
      empty ? new Response(null, { status: 204 }) : attachment(),
  });
  mount();
  choose('source');
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('未收到导出文件');
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  empty = false;
  recover('重新下载');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
  expect(calls.filter((call) => call.url.endsWith('/file'))).toHaveLength(2);
});

it.each(['file', 'job'])(
  'rebuilds a missing %s only on request and with a new key',
  async (part) => {
    const missing = () =>
      Response.json({ kind: 'not_found', detail: '文件不存在，请重试导出任务' }, { status: 404 });
    const next = { ...completed, id: 'job_new' };
    let submitted = 0;
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/jobs/album': () => (++submitted === 1 ? completed : next),
      'GET /api/jobs/job_export': part === 'job' ? missing : completed,
      'GET /api/export/jobs/job_export/file': missing,
      'GET /api/jobs/job_new': next,
      'GET /api/export/jobs/job_new/file': attachment,
    });
    const view = mount();
    expect(screen.getByText('第一话')).toBeVisible();
    run();
    expect(await screen.findByRole('alert')).toHaveTextContent('上次导出的任务或文件已不存在');
    view.rerender({ open: false });
    view.rerender({ open: true });
    expect(screen.queryByRole('button', { name: '重新下载' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重试上次导出' })).toBeNull();
    expect(submitted).toBe(1);
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    recover('导出当前版本');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
    const posts = calls.filter(({ method }) => method === 'POST');
    expect(posts.map(({ url }) => url)).toEqual([
      '/api/export/jobs/album',
      '/api/export/jobs/album',
    ]);
    expect(posts[0].body).not.toEqual(posts[1].body);
    expect(calls.filter(({ url }) => url === '/api/export/jobs/job_export/file')).toHaveLength(
      part === 'file' ? 1 : 0,
    );
    expect(calls.at(-1)?.url).toBe('/api/export/jobs/job_new/file');
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

it.each(['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.'])(
  'offers download recovery or a fresh snapshot after a browser network error (%s)',
  async (detail) => {
    let count = 0;
    const next = { ...completed, id: 'updated' };
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/jobs/source': () => (++count === 1 ? completed : next),
      'GET /api/export/jobs/job_export/file': () => {
        throw new TypeError(detail);
      },
      'GET /api/jobs/updated': next,
      'GET /api/export/jobs/updated/file': attachment,
    });
    mount();
    choose('source');
    run();
    expect(await screen.findByRole('alert')).toHaveTextContent('下载中断');
    const primary = screen.getByRole('button', { name: '重新下载' });
    expect(primary).toBeEnabled();
    expect(screen.queryByText('第一话')).toBeNull();
    const fresh = screen.getByRole('button', { name: '导出当前版本' });
    fresh.focus();
    act(() => {
      fresh.click();
      fresh.click();
    });
    expect(primary).toHaveFocus();
    expect(primary).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
    expect(primary).toHaveFocus();
    const posts = calls.filter(({ method }) => method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0].body).not.toEqual(posts[1].body);
    expect(calls.at(-1)?.url).toBe('/api/export/jobs/updated/file');
  },
);

it('tracks a lost submission across template and format changes but never transfers source consent', async () => {
  let lost = true;
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/jobs/album': () => {
      if (lost) {
        lost = false;
        throw new TypeError('Failed to fetch');
      }
      return completed;
    },
  });
  const view = mount();
  const consent = () => screen.getByRole('checkbox', { name: /附带可回导资料/ });
  fireEvent.click(consent());
  choose('pdf');
  expect(screen.getByRole('button', { name: '导出' })).toBeEnabled();
  choose('html');
  expect(consent()).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: '导出 · 含回导资料' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('连接中断');
  expect(screen.getByRole('button', { name: '重试上次提交 · 含回导资料' })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '暗房放映' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: /重试上次提交/ })).toBeNull();
  choose('pdf');
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  choose('html');
  fireEvent.click(screen.getByRole('button', { name: '典藏画集' }));
  expect(screen.getByRole('button', { name: '重试上次提交 · 含回导资料' })).toBeEnabled();
  view.rerender({ open: false });
  view.rerender({ open: true });
  expect(consent()).not.toBeChecked();
  expect(screen.queryByRole('button', { name: '重试上次提交' })).toBeNull();
  expect(screen.getByRole('button', { name: '导出' })).toBeEnabled();
  fireEvent.click(consent());
  recover('重试上次提交 · 含回导资料');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter(({ method }) => method === 'POST');
  expect(posts).toHaveLength(3);
  expect(posts[0].body).toEqual(posts[2].body);
  expect(posts[1].body).not.toHaveProperty('include_source_data');
});

it('does not misclassify a rejected submission or a server error as a missing file or browser failure', async () => {
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/jobs/album': Response.json(
      { kind: 'not_found', detail: 'Failed to fetch' },
      { status: 404 },
    ),
  });
  mount();
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch');
  expect(screen.getByRole('button', { name: '导出' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '导出当前版本' })).toBeNull();
  expect(calls.filter(({ method }) => method === 'POST')).toHaveLength(1);
});

it('keeps both ends of long names visible and reveals the full selection on collapse', () => {
  mockFetch(routes());
  const name = '雨停以后' + '白鹭'.repeat(34) + '📮 副本';
  const editionName = '青鸟来信' + '回音'.repeat(28) + '👩‍👩‍👧‍👦 第三版';
  const english = 'Stories from the other side of the harbour · summer sketch';
  mount({
    infos: [{ ...fixed, title: editionName }],
    templates: Array.from({ length: 8 }, (_, i) => ({
      id: i ? `template-${i}` : 'export-monograph',
      title: [name, english][i] ?? `画册 ${i}`,
      description: '',
    })),
  });
  const regular = screen.getByRole('button', { name });
  const edition = screen.getByRole('button', { name: editionName });
  expect(screen.getByRole('button', { name: english })).toHaveTextContent('Stories…sketch');
  expect(regular).toHaveAttribute('title', name);
  expect(regular.querySelector('strong')).toHaveTextContent(/^雨停以后….*📮 副本$/);
  expect(edition.querySelector('strong')).toHaveTextContent('青鸟来信…👩‍👩‍👧‍👦 第三版');
  fireEvent.click(edition);
  const toggle = screen.getByRole('button', { name: editionName + '，收起版式列表' });
  expect(toggle).toHaveTextContent('青鸟来信…👩‍👩‍👧‍👦 第三版');
  fireEvent.click(toggle);
  expect(toggle).toHaveTextContent(editionName);
});

it('summarizes the format and only the layout that will be used by the export', () => {
  mockFetch(routes());
  mount(editionProps);
  const summary = () => document.querySelector('.export-delivery');
  expect(summary()).toHaveTextContent('离线画册 · HTML');
  expect(summary()).toHaveTextContent('典藏画集');

  fireEvent.click(screen.getByRole('button', { name: fixed.title }));
  expect(summary()).toHaveTextContent(fixed.title);
  choose('pdf');
  expect(summary()).toHaveTextContent('PDF 画册');
  expect(summary()).toHaveTextContent(fixed.title);

  choose('source');
  expect(summary()).toHaveTextContent('可编辑源文件');
  expect(summary()).not.toHaveTextContent(fixed.title);
});

it('opens the full gallery and keeps the current choice visible when collapsed', () => {
  mockFetch(routes());
  const view = mount({
    templates: Array.from({ length: 8 }, (_, index) => ({
      id: index ? `template-${index}` : 'export-monograph',
      title: `画册 ${index}`,
      description: '',
    })),
  });
  const toggle = screen.getByRole('button', { name: '画册 0，收起版式列表', expanded: true });
  const list = screen.getByRole('toolbar', { name: '画册版式' });
  list.scrollIntoView = vi.fn();
  Object.defineProperty(list, 'clientHeight', { value: 210 });
  list.getBoundingClientRect = () => new DOMRect(0, 315, 280, 210);
  const last = screen.getByRole('button', { name: '画册 7' });
  last.getBoundingClientRect = () => new DOMRect(0, 810 - list.scrollTop, 280, 82);
  fireEvent.click(last);
  expect(list.scrollTop).toBe(370);
  expect(list.scrollIntoView).not.toHaveBeenCalled();
  expect(toggle).toHaveTextContent('画册 7');
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByRole('button', { name: '画册 7，展开版式列表' })).toBe(toggle);
  expect(screen.queryByRole('button', { name: '画册 7' })).toBeNull();
  list.scrollTop = 0;
  fireEvent.click(toggle);
  expect(list.scrollTop).toBe(370);
  expect(list.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  expect(screen.getByRole('button', { name: '全屏试读' })).toBeEnabled();
  view.rerender({ open: false });
  view.rerender({ open: true });
  expect(screen.getByRole('button', { name: '画册 0' })).toBeVisible();
});

it('tabs back to the active layout and browses mixed columns without applying each one', () => {
  mockFetch(routes());
  mount({
    templates: Array.from({ length: 8 }, (_, i) => ({
      id: i ? `layout-${i}` : 'export-monograph',
      title: `画册 ${i}`,
      description: '',
    })),
  });
  const toolbar = screen.getByRole('toolbar', { name: '画册版式' });
  const cards = Array.from(toolbar.querySelectorAll('button'));
  const toggle = screen.getByRole('button', { name: '画册 0，收起版式列表' });
  const stop = () => cards.filter((card) => card.tabIndex === 0);
  cards.forEach((card, i) => {
    card.getBoundingClientRect = () =>
      i < 3
        ? new DOMRect((i % 3) * 100, 0, 100, 70)
        : new DOMRect(((i - 3) % 2) * 150, 80 + Math.floor((i - 3) / 2) * 60, 150, 56);
  });
  fireEvent.click(cards[7]);
  expect(stop()).toEqual([cards[7]]);
  cards[7].focus();
  fireEvent.keyDown(cards[7], { key: 'Home' });
  expect(cards[0]).toHaveFocus();
  fireEvent.keyDown(cards[0], { key: 'ArrowRight' });
  fireEvent.keyDown(cards[1], { key: 'ArrowRight' });
  fireEvent.keyDown(cards[2], { key: 'ArrowDown' });
  expect(cards[4]).toHaveFocus();
  expect(stop()).toEqual([cards[4]]);
  fireEvent.keyDown(cards[4], { key: 'ArrowUp' });
  expect(cards[2]).toHaveFocus();
  fireEvent.keyDown(cards[2], { key: 'End' });
  expect(cards[7]).toHaveFocus();
  expect(fireEvent.keyDown(cards[7], { key: 'ArrowLeft', altKey: true })).toBe(true);
  expect(fireEvent.keyDown(cards[7], { key: 'ArrowLeft', isComposing: true })).toBe(true);
  expect(cards[7]).toHaveFocus();
  fireEvent.keyDown(cards[7], { key: 'ArrowLeft' });
  expect(cards[6]).toHaveFocus();
  expect(cards[7]).toHaveAttribute('aria-pressed', 'true');
  expect(cards[6]).toHaveAttribute('aria-pressed', 'false');
  fireEvent.blur(cards[6], { relatedTarget: toggle });
  expect(stop()).toEqual([cards[7]]);
});

it('selects visual template cards and opens a sandboxed full-screen trial read', async () => {
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': new Response('<!doctype html><title>preview</title>', {
      headers: { 'content-type': 'text/html' },
    }),
  });
  mount();
  choose('html');
  fireEvent.click(screen.getByRole('button', { name: '暗房放映' }));
  expect(screen.getByRole('button', { name: '暗房放映' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByText('更多设置'));
  fireEvent.change(screen.getByLabelText('主题色'), { target: { value: '#315b86' } });
  expect(
    screen.getByRole('button', { name: '暗房放映' }).querySelector('.export-template-thumb'),
  ).toHaveStyle({
    '--thumb-accent': '#315b86',
  });
  fireEvent.click(screen.getByRole('button', { name: '全屏试读' }));
  const frame = await screen.findByTitle('画册全屏试读');
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-popups');
  expect(calls.filter((call) => call.url === '/api/export/album').at(-1)?.body).toMatchObject({
    template_id: 'export-nocturne',
    theme_color: '#315b86',
    image_profile: 'preview',
  });
  fireEvent.click(screen.getByRole('button', { name: '关闭试读' }));
  expect(screen.queryByTitle('画册全屏试读')).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('starts a fresh export after a successful download so later edits are included', async () => {
  const calls = mockFetch(routes());
  mount();
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  run();
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  const posts = calls.filter((call) => call.method === 'POST');
  expect(posts).toHaveLength(2);
  expect(posts[0].body).not.toEqual(posts[1].body);
});

it('closes while an export runs and resumes waiting when reopened without canceling or resubmitting', async () => {
  let state = 'running';
  const calls = mockFetch({
    ...routes(),
    'GET /api/jobs/job_export': () => ({ ...completed, state }),
  });
  const view = mount();
  run();
  await screen.findByRole('button', { name: '取消' });
  const close = screen.getByRole('button', { name: '收起模板与导出' });
  expect(close).toBeEnabled();
  fireEvent.click(close);
  expect(view.onClose).toHaveBeenCalledTimes(1);
  view.rerender({ open: false });
  state = 'completed';
  view.rerender({ open: true });
  recover('继续上次导出');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('下载已开始'));
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
});

it('clears an old task when switching episode and prevents its late result from replacing the new status', async () => {
  let finish: ((value: unknown) => void) | undefined;
  const calls = mockFetch({
    ...routes(),
    'GET /api/jobs/job_export': () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const view = mount();
  run();
  await waitFor(() => expect(finish).toBeDefined());
  view.rerender({ episodeId: 'ep_2', title: '第二话' });
  finish!(completed);
  await waitFor(() => expect(screen.getByRole('button', { name: '导出' })).toBeEnabled());
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(calls.some((call) => call.url.endsWith('/file'))).toBe(false);
});
