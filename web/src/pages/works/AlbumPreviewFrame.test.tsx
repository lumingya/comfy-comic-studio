import { fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/utils';
import i18n from '../../i18n';
import { AlbumPreviewFrame } from './AlbumPreviewFrame';
import { ExportPreviewDialog } from './ExportPreviewDialog';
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

const report = (source: Window, position: object) => {
  window.dispatchEvent(
    new MessageEvent('message', {
      source,
      data: { type: 'mio-reader-state', ...position },
    }),
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('opens at the live position, turns the trial only and resumes the final page on close', async () => {
  mockFetch({ 'POST /api/export/album': () => new Response('<p>Art</p>') });
  function Preview({ open }: { open: boolean }) {
    const common = { episodeId: 'live', templateId: 'edition', draft, lettered: true };
    return (
      <>
        <TemplatePreview {...common} />
        {open && <ExportPreviewDialog {...common} title="Test" open onClose={() => {}} />}
      </>
    );
  }
  const view = renderWithProviders(<Preview open={false} />);
  const reader = (await screen.findByTitle(i18n.t('reader.previewTitle'))) as HTMLIFrameElement;
  const readerPost = vi.spyOn(reader.contentWindow!, 'postMessage').mockImplementation(() => {});
  const start = { frame: 8, spread: 0, framePoint: 0.63, mode: 'template', y: 2071 };
  report(reader.contentWindow!, start);
  view.rerender(<Preview open />);
  const trial = (await screen.findByTitle(
    i18n.t('reader.templatePreview.frameTitle'),
  )) as HTMLIFrameElement;
  const trialPost = vi.spyOn(trial.contentWindow!, 'postMessage').mockImplementation(() => {});
  report(reader.contentWindow!, { frame: 0 });
  fireEvent.load(trial);
  expect(trialPost).toHaveBeenLastCalledWith({ type: 'mio-reader-restore', ...start }, '*');

  const close = screen.getByRole('button', { name: i18n.t('reader.templatePreview.close') });
  trialPost.mockClear();
  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'isComposing']) {
    expect(fireEvent.keyDown(close, { key: 'ArrowLeft', [modifier]: true })).toBe(true);
  }
  expect(trialPost).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(close, { key: 'ArrowLeft' })).toBe(false);
  expect(fireEvent.keyDown(close, { key: 'ArrowRight' })).toBe(false);
  expect(trialPost.mock.calls).toEqual([
    [{ type: 'mio-reader-turn', direction: -1 }, '*'],
    [{ type: 'mio-reader-turn', direction: 1 }, '*'],
  ]);
  const finish = { frame: 5, spread: 2, mode: 'double', y: 12, readingDirection: 'rtl' };
  const sender = trial.contentWindow!;
  report(sender, finish);
  report(window, { frame: 7 });
  report(reader.contentWindow!, { frame: 1 });
  expect(readerPost).not.toHaveBeenCalled();
  view.rerender(<Preview open={false} />);
  expect(readerPost).toHaveBeenCalledExactlyOnceWith(
    { type: 'mio-reader-restore', ...finish },
    '*',
  );
  report(sender, { frame: 0 });
  fireEvent.load(reader);
  expect(readerPost).toHaveBeenLastCalledWith({ type: 'mio-reader-restore', ...finish }, '*');
});

it.each([
  ['another', 'scene'],
  ['serial', 'different'],
])('isolates trial positions by episode and template (%s, %s)', (episodeId, templateId) => {
  const subject = { episodeId: 'serial', templateId: 'scene', srcDoc: '<p>Art</p>' };
  const preview = (open: boolean) => (
    <>
      <AlbumPreviewFrame {...subject} kind="reader" title="Reader" />
      {open && (
        <AlbumPreviewFrame
          kind="trial"
          title="Trial"
          srcDoc="Scene"
          episodeId={episodeId}
          templateId={templateId}
        />
      )}
    </>
  );
  const view = renderWithProviders(preview(false));
  const main = screen.getByTitle('Reader') as HTMLIFrameElement;
  const mainPost = vi.spyOn(main.contentWindow!, 'postMessage').mockImplementation(() => {});
  report(main.contentWindow!, { frame: 3 });
  view.rerender(preview(true));
  const other = screen.getByTitle('Trial') as HTMLIFrameElement;
  const otherPost = vi.spyOn(other.contentWindow!, 'postMessage').mockImplementation(() => {});
  fireEvent.load(other);
  expect(otherPost).not.toHaveBeenCalled();
  report(other.contentWindow!, { frame: 5 });
  view.rerender(preview(false));
  expect(mainPost).not.toHaveBeenCalled();
  fireEvent.load(main);
  expect(mainPost).toHaveBeenLastCalledWith(
    { type: 'mio-reader-restore', frame: 3, y: 0, spread: 0 },
    '*',
  );
});
