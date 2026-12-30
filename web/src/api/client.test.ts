import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch } from '../test/utils';
import { api, ApiError, assetUrl, data, download, downloadFile, downloadPost, raw } from './client';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('api client', () => {
  it('returns data for 2xx', async () => {
    mockFetch({ 'GET /api/series': [{ id: 's1', title: 'A' }] });
    const list = data(await api.GET('/api/series', {}));
    expect(list).toEqual([{ id: 's1', title: 'A' }]);
  });

  it('turns the server error envelope into ApiError', async () => {
    mockFetch({
      'GET /api/series/nope': new Response(
        JSON.stringify({ detail: '作品不存在', kind: 'not_found' }),
        { status: 404 },
      ),
    });
    const err = await api
      .GET('/api/series/{series_id}', { params: { path: { series_id: 'nope' } } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, kind: 'not_found', message: '作品不存在' });
  });

  it('flattens FastAPI validation errors', async () => {
    mockFetch({
      'POST /api/series': new Response(
        JSON.stringify({ detail: [{ loc: ['body', 'title'], msg: 'Field required' }] }),
        { status: 422 },
      ),
    });
    const err = await api.POST('/api/series', { body: { title: '' } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 422, kind: 'invalid', message: 'title: Field required' });
  });

  it('falls back to the status text for non-JSON errors', async () => {
    mockFetch({ 'GET /api/x': new Response('boom', { status: 502, statusText: 'Bad Gateway' }) });
    await expect(raw('/api/x')).rejects.toMatchObject({ status: 502, message: 'Bad Gateway' });
  });

  it('builds asset URLs with optional thumbnails', () => {
    expect(assetUrl('a1')).toBe('/api/assets/a1');
    expect(assetUrl('a1', 240)).toBe('/api/assets/a1?thumb=240&v=2');
  });

  it('hands completed files to the native downloader and cancels the header probe without buffering', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('雨后书店.pdf')}`,
        'X-Mio-Export': '{"profile":"publish"}',
      },
    });
    const blob = vi.spyOn(response, 'blob');
    const arrayBuffer = vi.spyOn(response, 'arrayBuffer');
    const clicks: { href: string; download: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicks.push({ href: this.href, download: this.download });
    });
    const calls = mockFetch({ 'GET /api/export/jobs/job_1/file': response });
    const result = await downloadFile('/api/export/jobs/job_1/file', 'fallback.pdf');
    expect(result.headers.get('X-Mio-Export')).toBe('{"profile":"publish"}');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(blob).not.toHaveBeenCalled();
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(clicks).toEqual([
      { href: `${window.location.origin}/api/export/jobs/job_1/file`, download: '雨后书店.pdf' },
    ]);
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it.each([
    "attachment; filename*=UTF-8''book.mio.zip",
    'attachment; filename="book.mio.zip"',
    'attachment; filename=book.mio.zip',
    "attachment; filename=generic.zip; filename*=UTF-8''book.mio.zip",
  ])('saves a small source ZIP from the first GET using %s', async (disposition) => {
    const createObjectURL = vi.fn(() => 'blob:source');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const response = new Response('PK12', {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': disposition,
        'Content-Length': '4',
      },
    });
    const calls = mockFetch({ 'GET /api/export/jobs/job_1/file': response });
    const clicks: string[][] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicks.push([this.href, this.download]);
    });
    await downloadFile('/api/export/jobs/job_1/file', '导出 · book');
    expect(calls).toHaveLength(1);
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ size: 4 }));
    expect(clicks).toEqual([['blob:source', 'book.mio.zip']]);
  });

  it('keeps large ZIP transfers in the browser downloader', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment',
        'Content-Length': String(16 * 1024 * 1024 + 1),
      },
    });
    const blob = vi.spyOn(response, 'blob');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    mockFetch({ 'GET /api/export/jobs/job_1/file': response });
    await downloadFile('/api/export/jobs/job_1/file', 'long.mio.zip');
    expect(cancel).toHaveBeenCalledOnce();
    expect(blob).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledOnce();
  });

  it.each([
    new Response('PK', {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment',
        'Content-Length': '4',
      },
    }),
    new Response(null, { status: 204 }),
    new Response('<html>unavailable</html>', { headers: { 'Content-Type': 'text/html' } }),
    new Response('', { headers: { 'Content-Length': '0', 'Content-Disposition': 'attachment' } }),
  ])('does not treat an empty or substituted response as an export', async (response) => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    mockFetch({ 'GET /api/export/jobs/job_1/file': response });
    await expect(downloadFile('/api/export/jobs/job_1/file', 'book.mio.zip')).rejects.toMatchObject(
      {
        kind: 'invalid_download',
      },
    );
    expect(click).not.toHaveBeenCalled();
  });

  it.each([
    [206, 'application/zip', 'attachment', '4'],
    [200, 'text/html', 'attachment', '4'],
    [200, 'application/zip', 'inline', '4'],
    [200, 'application/zip', 'attachment', '40'],
    [200, 'application/zip', 'attachment', '2'],
  ] as const)(
    'rejects an invalid archive (%s, %s, %s, %s bytes)',
    async (status, type, disposition, length) => {
      const file = new Response('data', {
        status,
        headers: {
          'Content-Type': type,
          'Content-Disposition': disposition,
          'Content-Length': length,
        },
      });
      mockFetch({ 'POST /api/kit': file });
      const click = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => undefined);
      await expect(
        downloadPost('/api/kit', {}, { fallback: 'kit.zip', mediaType: 'application/zip' }),
      ).rejects.toMatchObject({ kind: 'invalid_download' });
      expect(click).not.toHaveBeenCalled();
    },
  );

  it('uses decoded attachment bytes for a compressed transfer', async () => {
    mockFetch({
      'GET /api/source': new Response('source', {
        headers: {
          'Content-Type': 'Application/ZIP; version=1',
          'Content-Disposition': 'Attachment; filename="story.zip"',
          'Content-Length': '24',
          'Content-Encoding': 'gzip',
        },
      }),
    });
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() }),
    );
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    await download('/api/source', { fallback: 'file.zip', mediaType: 'application/zip' });
    expect(click).toHaveBeenCalledOnce();
  });

  it('does not offer an empty buffered file for saving', async () => {
    mockFetch({ 'POST /api/kit': new Response(null, { status: 204 }) });
    await expect(downloadPost('/api/kit', {}, 'kit.zip')).rejects.toMatchObject({
      kind: 'invalid_download',
    });
  });

  it('does not start a native download when the export file is missing', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    mockFetch({
      'GET /api/export/jobs/job_missing/file': new Response(
        JSON.stringify({ detail: '导出文件不存在' }),
        { status: 404 },
      ),
    });
    await expect(
      downloadFile('/api/export/jobs/job_missing/file', 'album.pdf'),
    ).rejects.toMatchObject({ status: 404, message: '导出文件不存在' });
    expect(click).not.toHaveBeenCalled();
  });

  it('does not start the native transfer if the caller closes while checking the file', async () => {
    const controller = new AbortController();
    const response = new Response(
      new ReadableStream({
        cancel() {
          controller.abort();
        },
      }),
    );
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    mockFetch({ 'GET /api/export/jobs/job_1/file': response });
    await expect(
      downloadFile('/api/export/jobs/job_1/file', 'album.pdf', controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(click).not.toHaveBeenCalled();
  });

  it('propagates cancellation signals through buffered GET and POST downloads', async () => {
    const controller = new AbortController();
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: vi.fn(() => 'blob:download'),
        revokeObjectURL: vi.fn(),
      }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response(new Blob(['archive']), {
        headers: { 'Content-Disposition': 'attachment; filename="archive.zip"' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await download('/api/source', 'source.zip', controller.signal);
    await downloadPost('/api/kit', { title: 'kit' }, 'kit.zip', controller.signal);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals).toEqual([controller.signal, controller.signal]);
  });

  it('does not save a buffered file when cancellation happens during body reading', async () => {
    const controller = new AbortController();
    let finishBlob!: (blob: Blob) => void;
    const response = new Response();
    vi.spyOn(response, 'blob').mockReturnValue(
      new Promise((resolve) => {
        finishBlob = resolve;
      }),
    );
    const createObjectURL = vi.fn(() => 'blob:download');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );

    const pending = downloadPost('/api/kit', {}, 'kit.zip', controller.signal);
    await vi.waitFor(() => expect(finishBlob).toBeDefined());
    controller.abort();
    finishBlob(new Blob(['archive']));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
});
