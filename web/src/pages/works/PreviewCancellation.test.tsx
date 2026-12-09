import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test/utils';
import { ExportPreviewDialog } from './ExportPreviewDialog';
import { TemplateStudio } from './TemplateStudio';
import { PresentationDrawer } from './ExportDrawer';
import type { PresentationDrawerProps } from './exportTypes';
import i18n from '../../i18n';
import { TemplatePreview, type ExportDraft } from './presentation';

const draft: ExportDraft = {
  themeColor: '',
  border: 0,
  signature: '',
  captions: true,
  deduplicateCaptions: true,
  prompts: false,
  profile: 'auto',
  preset: 'webtoon',
  quality: 'q90',
};

afterEach(() => vi.unstubAllGlobals());

it.each(['dialog', 'reader', 'studio'] as const)(
  'aborts an abandoned %s album request',
  async (kind) => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        if (request.method === 'GET')
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: 'template',
                title: 'Template',
                description: '',
                author: '',
                version: '1',
                layout: 'gallery',
                options: {
                  accent: '#111111',
                  background: '#ffffff',
                  paper: '#ffffff',
                  text: '#000000',
                  width: 1080,
                  gap: 40,
                  radius: 8,
                  font: 'serif',
                },
                html: '<article>{{title}}</article>',
                assets: {},
              }),
              { headers: { 'Content-Type': 'application/json' } },
            ),
          );
        signals.push(request.signal);
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        });
      }),
    );
    const props = { episodeId: 'episode', templateId: 'template', lettered: true, draft };
    const view = renderWithProviders(
      kind === 'dialog' ? (
        <ExportPreviewDialog {...props} open onClose={() => undefined} title="Preview" />
      ) : kind === 'reader' ? (
        <TemplatePreview {...props} />
      ) : (
        <TemplateStudio
          templates={[]}
          initialId="template"
          preview={{ episodeId: 'episode', lettered: true, captions: true }}
          onSaved={() => undefined}
          onClose={() => undefined}
        />
      ),
    );
    await waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);
    view.unmount();
    await waitFor(() => expect(signals[0].aborted).toBe(true));
  },
);

it('closing the actual export drawer aborts its trial and reopening discards late results', async () => {
  const requests: { signal: AbortSignal; resolve: (value: Response) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      if (request.method === 'GET') return Promise.resolve(new Response('[]'));
      // Deliberately finish canceled responses late to check stale-data rejection too.
      return new Promise<Response>((resolve) => requests.push({ signal: request.signal, resolve }));
    }),
  );
  const props: PresentationDrawerProps = {
    open: true,
    onClose() {},
    templates: [],
    infos: [],
    look: 'template',
    native: 'native',
    onLook() {},
    draft,
    onDraft() {},
    layout: 'webtoon',
    onLayout() {},
    seriesId: 'series',
    episodes: [],
    episodeId: 'episode',
    title: 'Preview',
    lettered: true,
    onPlatform() {},
  };
  function Drawer({ open }: { open: boolean }) {
    return <PresentationDrawer {...props} open={open} />;
  }
  const view = renderWithProviders(<Drawer open />);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('reader.templatePreview.open') }));
  await waitFor(() => expect(requests).toHaveLength(1));
  view.rerender(<Drawer open={false} />);
  expect(document.querySelector('.album-preview-dialog')).toBeNull();
  await waitFor(() => expect(requests[0].signal.aborted).toBe(true));
  view.rerender(<Drawer open />);
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => requests[1].resolve(new Response('<p>LATEST</p>')));
  await waitFor(() =>
    expect(document.querySelector('iframe')).toHaveAttribute('srcdoc', '<p>LATEST</p>'),
  );
  await act(async () => requests[0].resolve(new Response('<p>STALE</p>')));
  expect(document.querySelector('iframe')).toHaveAttribute('srcdoc', '<p>LATEST</p>');
  fireEvent.click(screen.getByRole('button', { name: i18n.t('reader.templatePreview.close') }));
  expect(document.querySelector('.album-preview-dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('reader.templatePreview.open') }));
  await waitFor(() => expect(requests).toHaveLength(3));
  await act(async () => requests[2].resolve(new Response('<p>NEWEST</p>')));
  await waitFor(() =>
    expect(document.querySelector('iframe')).toHaveAttribute('srcdoc', '<p>NEWEST</p>'),
  );
});
