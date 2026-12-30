import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SeriesCard } from '../../api/types';
import i18n, { setLocale } from '../../i18n';
import { series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { ExportBooks } from './ShelfDialogs';
import { readLook, saveLook } from './edition';
import { Toaster, useToasts } from '../../components/toast';

const books = [
  { ...series, id: 'a', title: '第一本' },
  { ...series, id: 'b', title: '第二本' },
] as SeriesCard[];
const page = (id: string) => ({ items: [{ id }], total: 1 });
const attachment = (mediaType: string) =>
  new Response('file', {
    headers: { 'Content-Type': mediaType, 'Content-Disposition': 'attachment' },
  });
const zipFile = () => attachment('application/zip');
const htmlFile = () => attachment('text/html; charset=utf-8');
const portableFile = (body: unknown) =>
  (body as { format: string }).format === 'pdf' ? attachment('application/pdf') : zipFile();
const edition = {
  id: 'custom-edition',
  title: '试刊',
  description: '',
  edition: { actions: ['zoom'] },
};
const routes = () => ({
  'GET /api/album-templates': [
    { id: 'export-monograph', title: '典藏画集', description: '' },
    edition,
  ],
  'GET /api/settings': { signature: 'Mio' },
  'GET /api/series/a/episodes': page('ep-a'),
  'GET /api/series/b/episodes': page('ep-b'),
});
const choose = (value: string) =>
  fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value } });
const run = () => fireEvent.click(screen.getByRole('button', { name: '导出' }));
const stop = () => fireEvent.click(screen.getByRole('button', { name: '停止下载' }));
function pendingResponse() {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  return { pending, resolve };
}
const downloads: string[] = [];
const retry = (count: number) =>
  fireEvent.click(screen.getByRole('button', { name: `重试失败的 ${count} 本` }));
const mount = (selectedBooks = books, collectionTitle = '画册集') => {
  const close = vi.fn();
  renderWithProviders(
    <ExportBooks
      books={selectedBooks}
      open
      collectionTitle={collectionTitle}
      onOpenChange={close}
    />,
  );
  return close;
};

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() }),
  );
  downloads.length = 0;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push(this.download);
  });
});
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach((item) => useToasts.getState().dismiss(item.id));
});

it.each([
  { format: 'html', original_bytes: 0, output_bytes: 303933 },
  { format: 'html', original_bytes: 115868, output_bytes: 618717 },
  { format: 'zip', original_bytes: 445134, output_bytes: 445134 },
])(
  'keeps the $format archive report visible after closing ($original_bytes original bytes)',
  async ({ format, original_bytes, output_bytes }) => {
    const file = format === 'html' ? htmlFile() : zipFile();
    file.headers.set(
      'X-Mio-Export',
      JSON.stringify({ profile: 'archive', original_bytes, output_bytes }),
    );
    mockFetch({
      ...routes(),
      'POST /api/export/album': file,
      'POST /api/export/portable': file,
    });
    function Shelf() {
      const [open, setOpen] = useState(true);
      return (
        <>
          {open && (
            <ExportBooks books={books} open collectionTitle="画册集" onOpenChange={setOpen} />
          )}
          <Toaster />
        </>
      );
    }
    renderWithProviders(<Shelf />);
    await screen.findByRole('option', { name: '典藏画集' });
    choose(format);
    fireEvent.change(screen.getByLabelText(/^图片处理/), { target: { value: 'archive' } });
    fireEvent.click(screen.getByRole('button', { name: '导出 · 图片归档' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(downloads).toEqual([`画册集.${format}`]);
    const detail =
      original_bytes === 0
        ? '已导出合成图，未附带底图原文件。'
        : '直接使用的原图保留元数据，可能含工作流和提示词。合成图不附底图原文件。';
    expect(await screen.findByText(`已导出 2 本画册 · ${detail}`)).toBeVisible();
    expect(useToasts.getState().items).toMatchObject([{ kind: 'info' }]);
  },
);

function ExportShelf() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>批量导出</button>
      {open && <ExportBooks books={books} open collectionTitle="画册集" onOpenChange={setOpen} />}
      <Toaster />
    </>
  );
}

it('keeps keyboard focus in the waiting dialog and returns to the shelf after stopping', async () => {
  const user = userEvent.setup();
  const file = pendingResponse();
  const calls = mockFetch({ ...routes(), 'POST /api/export/album': () => file.pending });
  renderWithProviders(<ExportShelf />);
  const opener = screen.getByRole('button', { name: '批量导出' });
  opener.focus();
  await user.keyboard('{Enter}');
  await screen.findByRole('option', { name: '典藏画集' });
  await user.tab({ shift: true });
  expect(screen.getByRole('button', { name: '导出' })).toHaveFocus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
  const stopButton = screen.getByRole('button', { name: '停止下载' });
  expect(stopButton).toHaveFocus();
  for (const shift of [false, true]) {
    await user.tab({ shift });
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    await user.tab({ shift });
    expect(stopButton).toHaveFocus();
  }
  await user.keyboard('{Enter}');
  await act(async () => file.resolve(new Response(null, { status: 500 })));
  const status = screen.getByText('已停止下载。');
  expect(status).toHaveAttribute('role', 'status');
  expect(status.closest('.dialog-foot')).toContainElement(stopButton);
  expect(screen.getByRole('button', { name: '取消' })).toHaveFocus();
  expect(screen.queryByRole('alert')).toBeNull();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(opener).toHaveFocus());
});

it('keeps the latest batch result and focuses one localized error on connection loss', async () => {
  const user = userEvent.setup();
  let attempts = 0;
  mockFetch({
    ...routes(),
    'POST /api/export/album': () => {
      if (++attempts === 2) return htmlFile();
      throw new TypeError('Failed to fetch');
    },
  });
  renderWithProviders(<ExportShelf />);
  const opener = screen.getByRole('button', { name: '批量导出' });
  await user.click(opener);
  const interrupted = '连接中断，请检查网络和工作室服务。';
  await screen.findByRole('option', { name: '典藏画集' });
  run();
  expect(await screen.findByText(interrupted)).toHaveFocus();
  expect(useToasts.getState().items).toHaveLength(0);
  run();
  expect(await screen.findByText('已导出 2 本画册')).toBeVisible();
  expect(screen.queryByText(interrupted)).toBeNull();
  expect(downloads).toEqual(['画册集.html']);
  await waitFor(() => expect(opener).toHaveFocus());
  await user.keyboard('{Enter}');
  await screen.findByRole('option', { name: '典藏画集' });
  expect(screen.queryByText('已导出 2 本画册')).toBeNull();
  run();
  expect(await screen.findByText(interrupted)).toHaveFocus();
  expect(useToasts.getState().items).toHaveLength(0);
  expect(downloads).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(opener).toHaveFocus());
});

it.each([
  {
    locale: 'zh-CN',
    body: null,
    statusText: '',
    message: '导出失败，请稍后重试。若仍失败，请检查工作室服务。',
  },
  {
    locale: 'en',
    body: 'Internal Server Error',
    statusText: 'Internal Server Error',
    message: 'Export failed. Try again in a moment. If it keeps failing, check the studio service.',
  },
] as const)('offers a localized next step for a generic 500 in $locale', async (example) => {
  await setLocale(example.locale);
  try {
    mockFetch({
      ...routes(),
      'POST /api/export/album': new Response(example.body, {
        status: 500,
        statusText: example.statusText,
      }),
    });
    mount();
    await screen.findByRole('option', { name: '典藏画集' });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.export') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(example.message);
  } finally {
    await act(async () => setLocale('zh-CN'));
  }
});

it('wraps long server details and clears them when the template or image profile changes', async () => {
  const detail = '无法读取图片 ' + 'A9test02'.repeat(32);
  const calls = mockFetch({
    ...routes(),
    'POST /api/export/album': () => Response.json({ detail }, { status: 500 }),
  });
  mount();
  await screen.findByRole('option', { name: edition.title });
  run();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(detail);
  expect(alert).toHaveStyle({ overflowWrap: 'anywhere' });
  fireEvent.change(screen.getByLabelText('画册模板'), { target: { value: edition.id } });
  expect(screen.queryByRole('alert')).toBeNull();
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent(detail);
  fireEvent.change(screen.getByLabelText(/^图片处理/), { target: { value: 'publish' } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2);
});

it('does not infer an archive from the requested profile when the report says otherwise', async () => {
  const file = htmlFile();
  file.headers.set('X-Mio-Export', JSON.stringify({ profile: 'clean', scrubbed: 2 }));
  mockFetch({ ...routes(), 'POST /api/export/album': file });
  const close = mount();
  await screen.findByRole('option', { name: '典藏画集' });
  fireEvent.change(screen.getByLabelText(/^图片处理/), { target: { value: 'archive' } });
  fireEvent.click(screen.getByRole('button', { name: '导出 · 图片归档' }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(useToasts.getState().items).toMatchObject([{ text: '已导出 2 本画册' }]);
});

it('explains the composition exception in image processing help', async () => {
  mockFetch(routes());
  mount();
  await screen.findByRole('option', { name: '典藏画集' });
  fireEvent.click(screen.getByRole('button', { name: '了解图片处理档位' }));
  expect(screen.getByRole('dialog', { name: '了解图片处理档位' })).toHaveTextContent(
    '无损归档保留直接使用的原图及其元数据，合成或重新嵌字时另存 PNG。',
  );
});

it('sends lossless PDF pages after changing from an HTML archive in a collection', async () => {
  const calls = mockFetch({ ...routes(), 'POST /api/export/portable': portableFile });
  const close = mount();
  await screen.findByRole('option', { name: '典藏画集' });
  fireEvent.change(screen.getByLabelText(/^图片处理/), { target: { value: 'archive' } });
  expect(screen.getByRole('button', { name: '导出 · 图片归档' })).toBeVisible();
  fireEvent.click(screen.getByLabelText('包含旁白与台词'));
  expect(screen.getByText(/只隐藏图外配文/)).toBeVisible();
  choose('pdf');
  expect(screen.getByLabelText(/^图片处理/)).toHaveValue('auto');
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((c) => c.url === '/api/export/portable')?.body).toMatchObject({
    format: 'pdf',
    image_profile: 'auto',
  });
  expect(useToasts.getState().items).toMatchObject([{ text: '已导出 2 本画册' }]);
});

it('does not cut through a multi-code-point character in the default collection title', async () => {
  const calls = mockFetch({ ...routes(), 'POST /api/export/album': htmlFile });
  const title = '白'.repeat(119);
  const close = mount(books, title + '👩‍👩‍👧‍👦合影');
  await screen.findByRole('option', { name: '典藏画集' });
  expect(screen.getByLabelText('合集标题')).toHaveValue(title);
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ title });
});

it('keeps the final character of a custom collection title and signature in the HTML request', async () => {
  const calls = mockFetch({ ...routes(), 'POST /api/export/album': htmlFile });
  const close = mount();
  await screen.findByRole('option', { name: '典藏画集' });
  const title = '春'.repeat(119) + '📮';
  const signature = '海'.repeat(118) + '👋🏽';
  fireEvent.change(screen.getByLabelText('合集标题'), { target: { value: title + '尾' } });
  fireEvent.change(screen.getByLabelText('创作者签名'), { target: { value: signature + '尾' } });
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ title, signature });
});

it.each(['html', 'pdf', 'zip'])(
  'exports only the chosen %s format with all selected episodes',
  async (format) => {
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/album': htmlFile,
      'POST /api/export/portable': portableFile,
    });
    const close = mount();
    await screen.findByRole('option', { name: '典藏画集' });
    choose(format);
    expect(screen.getByText(/已排版的章节按画布分段，其余逐图导出/)).toBeVisible();
    if (format !== 'html')
      expect(screen.getByRole('option', { name: '画布或采用图' })).toHaveValue('');
    expect(screen.queryByRole('option', { name: '典藏画集' }) !== null).toBe(format === 'html');
    run();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    const requests = calls.filter((call) => call.method === 'POST');
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(format === 'html' ? '/api/export/album' : '/api/export/portable');
    expect(requests[0].body).toMatchObject({
      episode_ids: ['ep-a', 'ep-b'],
      title: '画册集',
      image_profile: 'auto',
      lettered: true,
    });
    expect(requests[0].body).toMatchObject(
      format === 'html' ? { template_id: 'export-monograph', signature: 'Mio' } : { format },
    );
    if (format !== 'html') expect(requests[0].body).not.toHaveProperty('template_id');
    if (format === 'pdf') {
      expect(requests[0].body).not.toHaveProperty('show_captions');
      expect(requests[0].body).not.toHaveProperty('deduplicate_captions');
    }
  },
);

it.each(['html', 'pdf', 'zip'])(
  'applies the chosen edition to the combined %s without changing either book’s preference',
  async (format) => {
    saveLook('a', 'export-monograph');
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/album': htmlFile,
      'POST /api/export/portable': portableFile,
    });
    const close = mount();
    await screen.findByRole('option', { name: edition.title });
    choose(format);
    fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: edition.id } });
    expect(screen.getByText('合并为一个文件。')).toBeVisible();
    expect(screen.queryByText(/按画布分段/)).toBeNull();
    expect(screen.getAllByRole('combobox')).toHaveLength(format === 'html' ? 3 : 2);
    expect(screen.queryAllByRole('checkbox')).toHaveLength(format === 'html' ? 3 : 0);
    run();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    const request = calls.find((call) => call.method === 'POST')!;
    expect(request.url).toBe(format === 'html' ? '/api/export/album' : '/api/export/portable');
    expect(request.body).toEqual({
      episode_ids: ['ep-a', 'ep-b'],
      template_id: edition.id,
      title: '画册集',
      image_profile: 'auto',
      lettered: true,
      ...(format === 'html'
        ? { show_captions: true, deduplicate_captions: true, include_source_data: false }
        : { format }),
    });
    expect(readLook('a')).toBe('export-monograph');
    expect(readLook('b')).toBeNull();
  },
);

it.each(['html', 'zip'])(
  'can retain typeset lines as separate text in a batch %s',
  async (format) => {
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/album': htmlFile,
      'POST /api/export/portable': portableFile,
    });
    const close = mount();
    await screen.findByRole('option', { name: edition.title });
    choose(format);
    const captions = screen.getByRole('checkbox', { name: '包含旁白与台词' });
    const skip = () => screen.queryByRole('checkbox', { name: '跳过已排在图中的台词' });
    expect(skip()).toBeChecked();
    fireEvent.click(skip()!);
    fireEvent.click(captions);
    expect(skip()).toBeNull();
    fireEvent.click(captions);
    expect(skip()).not.toBeChecked();
    choose('pdf');
    expect(skip()).toBeNull();
    choose(format);
    expect(skip()).not.toBeChecked();
    run();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    const body = calls.find((call) => call.method === 'POST')?.body;
    expect(body).toMatchObject({ show_captions: true, deduplicate_captions: false });
    if (format === 'html') expect(body).toHaveProperty('include_source_data', false);
  },
);

it('does not attach invisible captions when a page template has no image viewer', async () => {
  const calls = mockFetch({
    ...routes(),
    'GET /api/album-templates': [{ ...edition, edition: { actions: [] } }],
    'POST /api/export/album': htmlFile,
  });
  const close = mount();
  await screen.findByRole('option', { name: edition.title });
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
    template_id: edition.id,
    show_captions: false,
    include_source_data: false,
  });
});

it('keeps author-disabled controls out of a batch while preserving delivery options', async () => {
  const calls = mockFetch({
    ...routes(),
    'GET /api/album-templates': [{ id: 'my-template', title: '原画', controls: [] }],
    'POST /api/export/album': htmlFile,
  });
  const close = mount();
  await screen.findByRole('option', { name: '原画' });
  expect(screen.queryByLabelText('创作者签名')).toBeNull();
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  const body = calls.find((call) => call.method === 'POST')?.body;
  expect(body).toMatchObject({
    template_id: 'my-template',
    show_captions: false,
    include_source_data: false,
    image_profile: 'auto',
  });
  expect(body).not.toHaveProperty('signature');
});

it('shares one saved edition across formats and clears it when exporting individual images', async () => {
  saveLook('a', edition.id);
  const calls = mockFetch({ ...routes(), 'POST /api/export/portable': portableFile });
  const close = mount([books[0]]);
  await screen.findByRole('option', { name: edition.title });
  const picker = () => screen.getAllByRole('combobox')[1];
  expect(picker()).toHaveValue(edition.id);
  choose('pdf');
  expect(picker()).toHaveValue(edition.id);
  fireEvent.change(picker(), { target: { value: '' } });
  expect(readLook('a')).toBe('export-monograph');
  fireEvent.change(picker(), { target: { value: edition.id } });
  expect(readLook('a')).toBe(edition.id);
  choose('zip');
  expect(picker()).toHaveValue(edition.id);
  fireEvent.change(picker(), { target: { value: '' } });
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((call) => call.method === 'POST')?.body).not.toHaveProperty('template_id');
});

it('waits for the current template definition before exporting a remembered edition', async () => {
  saveLook('a', edition.id);
  let resolve!: (value: unknown) => void;
  const templates = new Promise((done) => {
    resolve = done;
  });
  const calls = mockFetch({
    ...routes(),
    'GET /api/album-templates': () => templates,
    'POST /api/export/portable': portableFile,
  });
  const close = mount([books[0]]);
  choose('pdf');
  expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
  resolve([{ ...edition, edition: null }]);
  await waitFor(() => expect(screen.getByRole('button', { name: '导出' })).toBeEnabled());
  expect(screen.queryByRole('option', { name: edition.title })).toBeNull();
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((call) => call.method === 'POST')?.body).not.toHaveProperty('template_id');
});

const empty = { items: [], total: 0 };
const remaining = (count = 1) =>
  fireEvent.click(screen.getByRole('button', { name: `导出其余 ${count} 本` }));

it.each(['html', 'pdf', 'zip'])(
  'reviews a newly empty album before merging the remaining book into %s',
  async (format) => {
    const calls = mockFetch({
      ...routes(),
      'GET /api/series/b/episodes': empty,
      'POST /api/export/album': htmlFile,
      'POST /api/export/portable': portableFile,
    });
    const close = mount(
      books.map((b, i) => ({
        ...b,
        title: '同名',
        episode_count: 1,
        imported_episode_count: i === 0 ? 1 : 0,
      })),
    );
    await screen.findByRole('option', { name: '典藏画集' });
    choose(format);
    run();
    const warning = await screen.findByRole('alert');
    expect(warning).toHaveTextContent('分话目录有变化');
    expect(warning).toHaveFocus();
    expect(screen.getByText(/同名 · HTML 回导/)).toBeVisible();
    expect(screen.getByText('同名 · 暂无分话，跳过')).toBeVisible();
    expect(close).not.toHaveBeenCalled();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    remaining();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      expect.objectContaining({ episode_ids: ['ep-a'] }),
    ]);
    expect(useToasts.getState().items.at(-1)?.text).toBe('已导出 1 本画册');
  },
);

it.each([
  { before: [1], after: [1, 16] },
  { before: [1, 16], after: [1] },
  { before: [1, 2], after: [1, 16] },
])(
  'scrolls to book 16 when the skipped books change from $before to $after',
  async ({ before, after }) => {
    const selected = Array.from({ length: 16 }, (_, i) => ({
      ...books[0],
      id: `book-${i + 1}`,
      episode_count: before.includes(i + 1) ? 0 : 1,
    }));
    const calls = mockFetch({
      ...routes(),
      ...Object.fromEntries(
        selected.map(({ id }, i) => [
          `GET /api/series/${id}/episodes`,
          after.includes(i + 1) ? empty : page(id),
        ]),
      ),
    });
    mount(selected);
    await screen.findByRole('option', { name: '典藏画集' });
    const scrolled: number[] = [];
    screen.getAllByRole('listitem').forEach((row, i) => {
      row.scrollIntoView = () => scrolled.push(i + 1);
    });
    remaining(selected.length - before.length);
    const warning = await screen.findByRole('alert');
    expect(warning).toHaveTextContent('分话目录有变化');
    expect(warning).toHaveFocus();
    expect(scrolled).toEqual([16]);
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  },
);

it('checks the actual skipped books even if the number of empty books has not changed', async () => {
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/episodes': empty,
    'POST /api/export/album': htmlFile,
  });
  const close = mount([
    { ...books[0], episode_count: 1 },
    { ...books[1], episode_count: 0 },
  ]);
  await screen.findByRole('option', { name: '典藏画集' });
  expect(screen.getByText(/第二本 · 暂无分话/)).toBeVisible();
  remaining();
  expect(await screen.findByText(/第一本 · 暂无分话/)).toBeVisible();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
  remaining();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ episode_ids: ['ep-b'] });
});

it('can recheck an empty selection and still download all editable sources', async () => {
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/episodes': empty,
    'GET /api/series/b/episodes': empty,
    'GET /api/series/a/bundle': zipFile,
    'GET /api/series/b/bundle': zipFile,
  });
  const close = mount(books.map((b) => ({ ...b, episode_count: 0 })));
  await screen.findByRole('option', { name: '典藏画集' });
  expect(screen.getByRole('alert')).toHaveTextContent('选中的画册还没有分话');
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '刷新' })).toBeEnabled());
  expect(calls.filter((c) => c.url.includes('/episodes'))).toHaveLength(2);
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
  choose('source');
  expect(screen.queryByText(/暂无分话/)).toBeNull();
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.filter((c) => c.url.endsWith('/bundle'))).toHaveLength(2);
});

it('blocks a merge over 50 episodes without silently truncating or downloading', async () => {
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/episodes': {
      items: Array.from({ length: 50 }, (_, i) => ({ id: `ep-${i}` })),
      total: 50,
    },
    'POST /api/export/album': htmlFile,
  });
  const close = mount();
  await screen.findByRole('option', { name: '典藏画集' });
  run();
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
  expect(close).not.toHaveBeenCalled();
});

it('uses Monograph after a previously selected template is removed', async () => {
  saveLook('a', 'removed-template');
  const calls = mockFetch({
    ...routes(),
    'GET /api/album-templates': [
      { id: 'export-nocturne', title: '暗房放映', description: '' },
      { id: 'export-monograph', title: '典藏画集', description: '' },
    ],
    'POST /api/export/album': htmlFile,
  });
  const close = mount([books[0]]);
  await screen.findByRole('option', { name: '典藏画集' });
  expect(screen.getAllByRole('combobox')[1]).toHaveValue('export-monograph');
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.find((call) => call.url === '/api/export/album')?.body).toMatchObject({
    template_id: 'export-monograph',
  });
});

it.each(['source', 'kit'])(
  'names same-title %s downloads in the displayed order',
  async (format) => {
    const suffix = format === 'source' ? '.mio.zip' : '.mio-kit.zip';
    const file = () =>
      new Response('archive', {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('雨_信' + suffix)}`,
        },
      });
    const calls = mockFetch({
      ...routes(),
      'GET /api/series/a': { presets: [] },
      'GET /api/series/b': { presets: [] },
      'GET /api/series/a/bundle': file,
      'GET /api/series/b/bundle': file,
      'POST /api/creation-kits/export': file,
    });
    const close = mount(
      books.map((b, i) => ({
        ...b,
        title: '雨/信',
        episode_count: 1,
        imported_episode_count: i === 0 ? 1 : 0,
      })),
    );
    choose(format);
    expect(screen.getByText(/01 · HTML 回导 · 雨\/信/)).toBeVisible();
    expect(screen.getByText(/02 · 雨\/信/)).toBeVisible();
    run();
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    expect(downloads).toEqual(['01 · HTML 回导 · 雨_信' + suffix, '02 · 雨_信' + suffix]);
    if (format === 'kit') {
      for (const call of calls.filter((call) => call.method === 'POST')) {
        expect(call.body).not.toHaveProperty('title');
      }
    }
  },
);

it('leaves a single download unnumbered', async () => {
  mockFetch({ ...routes(), 'GET /api/series/a/bundle': zipFile });
  const close = mount([books[0]]);
  choose('source');
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(downloads).toEqual(['第一本.mio.zip']);
});

it('stops mid-batch, preserves completed downloads and ignores a late response after resume', async () => {
  const old = pendingResponse();
  const current = pendingResponse();
  let attempts = 0;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/bundle': zipFile,
    'GET /api/series/b/bundle': () => (++attempts === 1 ? old.pending : current.pending),
    'GET /api/series/c/bundle': zipFile,
  });
  const close = mount([...books, { ...books[0], id: 'c', title: '第三本' }]);
  choose('source');
  run();
  await waitFor(() => expect(attempts).toBe(1));
  stop();
  expect(screen.getByRole('status')).toHaveTextContent('已停止下载。 已导出 1 / 3 本。');
  expect(screen.getByText(/第二本/).closest('li')).toHaveFocus();
  expect(screen.queryByText('导出中…')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(downloads).toEqual(['01 · 第一本.mio.zip']);
  expect(calls.some((c) => c.url === '/api/series/c/bundle')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '继续导出 2 本' }));
  await waitFor(() => expect(attempts).toBe(2));
  await act(async () => old.resolve(new Response('late')));
  expect(screen.getByRole('button', { name: '停止下载' })).toBeEnabled();
  expect(downloads).toHaveLength(1);
  expect(close).not.toHaveBeenCalled();
  await act(async () => current.resolve(zipFile()));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(downloads).toEqual(['01 · 第一本.mio.zip', '02 · 第二本.mio.zip', '03 · 第三本.mio.zip']);
  expect(calls.filter((c) => c.url === '/api/series/a/bundle')).toHaveLength(1);
});

it('paces fast local downloads across stop and resume without repeating a file', async () => {
  const selected = Array.from({ length: 18 }, (_, i) => ({
    ...books[0],
    id: 'fast-' + i,
    title: '画册 ' + (i + 1),
  }));
  const calls = mockFetch({
    ...routes(),
    ...Object.fromEntries(selected.map(({ id }) => ['GET /api/series/' + id + '/bundle', zipFile])),
  });
  const close = mount(selected);
  choose('source');
  expect(screen.getByText(/允许下载多个文件/)).toBeInTheDocument();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    run();
    await advance(0);
    expect(downloads).toHaveLength(8);
    expect(calls.filter((call) => call.url.endsWith('/bundle'))).toHaveLength(8);
    stop();
    expect(screen.getByRole('status')).toHaveTextContent('8 / 18');
    fireEvent.click(screen.getByRole('button', { name: '继续导出 10 本' }));
    await advance(1000);
    expect(downloads).toHaveLength(8);
    await advance(200);
    expect(downloads).toHaveLength(16);
    expect(close).not.toHaveBeenCalled();
    await advance(1200);
    expect(downloads).toEqual(
      selected.map((book, i) => String(i + 1).padStart(2, '0') + ' · ' + book.title + '.mio.zip'),
    );
    expect(calls.filter((call) => call.url.endsWith('/bundle'))).toHaveLength(18);
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    vi.useRealTimers();
  }
});

it('can stop a pending kit lookup and change the selection without a late export', async () => {
  const presets = pendingResponse();
  const calls = mockFetch({ ...routes(), 'GET /api/series/a': () => presets.pending });
  mount();
  choose('kit');
  run();
  await waitFor(() => expect(calls.some((c) => c.url === '/api/series/a')).toBe(true));
  stop();
  fireEvent.click(screen.getByRole('checkbox', { name: '包含角色与画风预设' }));
  await act(async () => presets.resolve(Response.json({ presets: [] })));
  expect(screen.getByRole('button', { name: '导出' })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(calls.some((c) => c.method === 'POST' || c.url.includes('/series/b/'))).toBe(false);
});

it.each(['html', 'zip', 'pdf'])(
  'keeps a stopped %s merge open and discards the old file',
  async (format) => {
    const file = pendingResponse();
    const calls = mockFetch({
      ...routes(),
      'POST /api/export/album': () => file.pending,
      'POST /api/export/portable': () => file.pending,
    });
    const close = mount();
    await screen.findByRole('option', { name: edition.title });
    choose(format);
    run();
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    stop();
    await act(async () => file.resolve(new Response('late')));
    expect(screen.getByRole('status')).toHaveTextContent('已停止下载。');
    expect(screen.getByRole('button', { name: '导出' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(close).not.toHaveBeenCalled();
    expect(downloads).toHaveLength(0);
    expect(useToasts.getState().items).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('合集标题'), { target: { value: '新合集' } });
    expect(screen.queryByRole('status')).toBeNull();
  },
);

it('downloads source bundles directly and retries only unfinished albums after a partial failure', async () => {
  let attempts = 0;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/bundle': zipFile,
    'GET /api/series/b/bundle': () =>
      ++attempts === 1
        ? new Response(JSON.stringify({ detail: 'temporarily unavailable' }), { status: 503 })
        : zipFile(),
    'GET /api/series/c/bundle': zipFile,
  });
  const close = mount([...books, { ...books[0], id: 'c', title: '第三本' }]);
  choose('source');
  expect(screen.getAllByRole('combobox')).toHaveLength(1);
  run();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('temporarily unavailable');
  expect(alert.closest('li')).toHaveTextContent('第二本');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('2 / 3'));
  expect(alert.closest('li')).toHaveFocus();
  expect(screen.getAllByText('已导出')).toHaveLength(2);
  expect(close).not.toHaveBeenCalled();
  retry(1);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.filter((call) => call.url === '/api/series/a/bundle')).toHaveLength(1);
  expect(calls.filter((call) => call.url === '/api/series/b/bundle')).toHaveLength(2);
  expect(calls.filter((call) => call.url === '/api/series/c/bundle')).toHaveLength(1);
  expect(downloads).toEqual(['01 · 第一本.mio.zip', '03 · 第三本.mio.zip', '02 · 第二本.mio.zip']);
  expect(calls.some((call) => call.url.includes('/episodes'))).toBe(false);
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
});

it('keeps a successful HTTP response without an archive in the retry list', async () => {
  let attempts = 0;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/bundle': zipFile,
    'GET /api/series/b/bundle': () =>
      ++attempts === 1 ? { detail: 'gateway response' } : zipFile(),
  });
  const close = mount();
  choose('source');
  run();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('未收到所选格式的文件，请重试。');
  expect(alert.closest('li')).toHaveFocus();
  expect(downloads).toEqual(['01 · 第一本.mio.zip']);
  expect(close).not.toHaveBeenCalled();
  retry(1);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(downloads).toEqual(['01 · 第一本.mio.zip', '02 · 第二本.mio.zip']);
  expect(calls.filter((call) => call.url === '/api/series/a/bundle')).toHaveLength(1);
});

it('reports a gateway page without scrolling back to the previously skipped book', async () => {
  mockFetch({
    ...routes(),
    'GET /api/series/b/episodes': empty,
    'POST /api/export/album': () =>
      new Response('<main>Unavailable</main>', { headers: { 'content-type': 'text/html' } }),
  });
  const close = mount(books.map((book) => ({ ...book, episode_count: 1 })));
  choose('html');
  const skipped = screen.getAllByRole('listitem')[1];
  skipped.scrollIntoView = vi.fn();
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('分话目录有变化');
  expect(skipped.scrollIntoView).toHaveBeenCalledOnce();
  remaining();
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('未收到所选格式的文件');
  expect(error).toHaveFocus();
  expect(skipped.scrollIntoView).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  expect(downloads).toHaveLength(0);
});

it('shows each kit failure and narrows retries as albums recover', async () => {
  let attempts = 0;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/episodes': () => (++attempts < 3 ? { items: [], total: 0 } : page('ep-a')),
    'GET /api/series/a': { presets: [] },
    'GET /api/series/b': () =>
      attempts === 1
        ? new Response(JSON.stringify({ detail: '读取预设失败' }), { status: 503 })
        : { presets: [] },
    'POST /api/creation-kits/export': zipFile,
  });
  const close = mount();
  choose('kit');
  run();
  await screen.findByRole('button', { name: '重试失败的 2 本' });
  expect(screen.getByRole('status')).toHaveTextContent('0 / 2');
  expect(screen.getByText(/还没有分话/).closest('li')).toHaveTextContent('第一本');
  expect(screen.getByText(/还没有分话/).closest('li')).toHaveFocus();
  expect(screen.getByText('读取预设失败').closest('li')).toHaveTextContent('第二本');
  expect(calls.some((call) => call.url === '/api/series/a')).toBe(false);
  retry(2);
  await screen.findByRole('button', { name: '重试失败的 1 本' });
  expect(screen.getByRole('status')).toHaveTextContent('1 / 2');
  expect(screen.getByRole('alert').closest('li')).toHaveTextContent('第一本');
  expect(screen.getByRole('alert').closest('li')).toHaveFocus();
  expect(close).not.toHaveBeenCalled();
  retry(1);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.filter((call) => call.method === 'POST').map((call) => call.body)).toMatchObject([
    { series_id: 'b' },
    { series_id: 'a' },
  ]);
});

it('starts over when switching from a partial source export to a kit', async () => {
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a/bundle': zipFile,
    'GET /api/series/b/bundle': () => new Response(null, { status: 503 }),
    'POST /api/creation-kits/export': zipFile,
  });
  const close = mount();
  choose('source');
  run();
  await screen.findByRole('button', { name: '重试失败的 1 本' });
  choose('kit');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox'));
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2);
});

it('exports a separate creation kit for each album, including its presets and all paged storyboards', async () => {
  let pages = 0;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a': { presets: [{ id: 'preset-a' }] },
    'GET /api/series/b': { presets: [{ id: 'preset-b' }] },
    'GET /api/series/a/episodes': () =>
      ++pages === 1
        ? { items: [{ id: 'ep-a' }], total: 2 }
        : { items: [{ id: 'ep-a2' }], total: 2 },
    'POST /api/creation-kits/export': zipFile,
  });
  const close = mount([{ ...books[0], title: '信'.repeat(119) + '📮尾声' }, books[1]]);
  choose('kit');
  expect(screen.getAllByRole('combobox')).toHaveLength(1);
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(
    calls
      .filter((call) => call.method === 'POST')
      .map((call) => ({ url: call.url, body: call.body })),
  ).toEqual([
    {
      url: '/api/creation-kits/export',
      body: {
        series_id: 'a',
        episode_ids: ['ep-a', 'ep-a2'],
        preset_ids: ['preset-a'],
      },
    },
    {
      url: '/api/creation-kits/export',
      body: { series_id: 'b', episode_ids: ['ep-b'], preset_ids: ['preset-b'] },
    },
  ]);
});

it('excludes presets when unchecked and never needs to read them', async () => {
  const calls = mockFetch({ ...routes(), 'POST /api/creation-kits/export': zipFile });
  const close = mount();
  choose('kit');
  fireEvent.click(screen.getByRole('checkbox'));
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(
    calls
      .filter((call) => call.method === 'POST')
      .map((call) => (call.body as { preset_ids: string[] }).preset_ids),
  ).toEqual([[], []]);
  expect(calls.some((call) => /^\/api\/series\/[ab]$/.test(call.url))).toBe(false);
});

it('re-exports every kit with the new preset choice after a partial failure', async () => {
  let secondAttempts = 0;
  const calls = mockFetch({
    ...routes(),
    'GET /api/series/a': { presets: [{ id: 'preset-a' }] },
    'GET /api/series/b': { presets: [{ id: 'preset-b' }] },
    'POST /api/creation-kits/export': (body: unknown) =>
      (body as { series_id: string }).series_id === 'b' && ++secondAttempts === 1
        ? new Response(JSON.stringify({ detail: 'temporarily unavailable' }), { status: 503 })
        : zipFile(),
  });
  const close = mount();
  choose('kit');
  run();
  expect(await screen.findByRole('alert')).toHaveTextContent('temporarily unavailable');
  expect(screen.getByRole('status')).toHaveTextContent('1 / 2');
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  run();
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(
    calls
      .filter((call) => call.method === 'POST')
      .map((call) => {
        const body = call.body as { series_id: string; preset_ids: string[] };
        return { series_id: body.series_id, preset_ids: body.preset_ids };
      }),
  ).toEqual([
    { series_id: 'a', preset_ids: ['preset-a'] },
    { series_id: 'b', preset_ids: ['preset-b'] },
    { series_id: 'a', preset_ids: [] },
    { series_id: 'b', preset_ids: [] },
  ]);
});
