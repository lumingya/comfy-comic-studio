import { useState } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import lightbox from '../../../../server/mio_server/album/runtime_lightbox.js?raw';
import runtime from '../../../../server/mio_server/album/runtime.js?raw';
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

function mountEdition(child: Window) {
  const doc = child.document;
  child.scrollTo = vi.fn();
  doc.body.dataset.layout = 'edition';
  doc.body.dataset.mioZoomEnabled = 'true';
  doc.body.innerHTML =
    '<article data-cc-book><div data-cc-pages>' +
    [1, 2]
      .map(
        (page) =>
          `<figure data-cc-frame><span data-mio-art><img hidden alt="${page}" ` +
          'src="data:image/png;base64,YXJ0">' +
          '<button data-ag-view data-mio-zoom></button></span></figure>',
      )
      .join('') +
    '</div></article>';
  new Function('window', 'document', lightbox + '\n' + runtime)(child, doc);
  const get = (selector: string) => doc.querySelector<HTMLElement>(selector)!;
  const escape = (options?: KeyboardEventInit) =>
    fireEvent.keyDown(doc.activeElement!, { key: 'Escape', ...options });
  const enable = (source: Window) => {
    const data = { type: 'mio-reader-trial' };
    child.dispatchEvent(new MessageEvent('message', { source, data }));
  };
  return { get, escape, enable };
}

it('keeps Escape local in a standalone album even if it receives a trial message', () => {
  renderWithProviders(<iframe title="Standalone" />);
  const child = (screen.getByTitle('Standalone') as HTMLIFrameElement).contentWindow!;
  Object.defineProperty(child, 'parent', { value: child });
  const { escape, enable } = mountEdition(child);
  const send = vi.spyOn(child, 'postMessage').mockImplementation(() => {});
  enable(child);
  expect(escape()).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it('leaves Escape to the reader until its parent explicitly enables a trial', () => {
  renderWithProviders(<iframe title="Embedded" />);
  const child = (screen.getByTitle('Embedded') as HTMLIFrameElement).contentWindow!;
  const { escape, enable } = mountEdition(child);
  const send = vi.spyOn(child.parent, 'postMessage').mockImplementation(() => {});
  expect(escape()).toBe(true);
  enable(child);
  expect(escape()).toBe(true);
  enable(child.parent);
  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'isComposing', 'repeat']) {
    expect(escape({ [modifier]: true })).toBe(true);
  }
  child.document.addEventListener('keydown', (event) => event.preventDefault(), {
    capture: true,
    once: true,
  });
  escape();
  expect(send).not.toHaveBeenCalled();
  expect(escape()).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'mio-reader-escape' }, '*');
});

it('closes local overlays first, then exits the focused trial at the final page', async () => {
  mockFetch({ 'POST /api/export/album': () => new Response('<p>Trial</p>') });
  function Preview() {
    const [open, setOpen] = useState(false);
    const common = { episodeId: 'escape', templateId: 'edition', draft, lettered: true };
    return (
      <>
        <button onClick={() => setOpen(true)}>Try</button>
        <AlbumPreviewFrame {...common} title="Reader" kind="reader" srcDoc="Reader" />
        {open && (
          <ExportPreviewDialog {...common} open title="Trial" onClose={() => setOpen(false)} />
        )}
      </>
    );
  }
  renderWithProviders(<Preview />);
  const opener = screen.getByRole('button', { name: 'Try' });
  const reader = (screen.getByTitle('Reader') as HTMLIFrameElement).contentWindow!;
  const resume = vi.spyOn(reader, 'postMessage').mockImplementation(() => {});
  opener.focus();
  fireEvent.click(opener);
  const title = i18n.t('reader.templatePreview.frameTitle');
  const frame = (await screen.findByTitle(title)) as HTMLIFrameElement;
  const child = frame.contentWindow!;
  const { get, escape } = mountEdition(child);
  // jsdom does not set MessageEvent.source for cross-window postMessage.
  const relay = (source: Window, data: unknown) =>
    fireEvent(window, new MessageEvent('message', { source, data }));
  vi.spyOn(child, 'postMessage').mockImplementation((data) => {
    child.dispatchEvent(new MessageEvent('message', { source: child.parent, data }));
  });
  vi.spyOn(child.parent, 'postMessage').mockImplementation((data) => {
    relay(child, data);
  });
  fireEvent.load(frame);
  const request = { type: 'mio-reader-escape' };
  relay(child, request);
  frame.focus();
  relay(window, request);
  relay(reader, request);
  expect(frame).toHaveFocus();

  fireEvent.click(get('[aria-label="下一页"]'));
  expect(get('.mio-progress')).toHaveTextContent('2 / 2');
  fireEvent.click(get('[aria-controls="mio-reader-directory"]'));
  expect(get('.mio-tray')).not.toHaveAttribute('hidden');
  escape();
  expect(get('.mio-tray')).toHaveAttribute('hidden');
  fireEvent.click(get('[data-mio-zoom]'));
  expect(get('.cc-lightbox')).not.toHaveAttribute('hidden');
  escape();
  expect(get('.cc-lightbox')).toHaveAttribute('hidden');
  expect(frame).toHaveFocus();
  expect(resume).not.toHaveBeenCalled();
  escape();
  expect(screen.queryByTitle(title)).not.toBeInTheDocument();
  expect(opener).toHaveFocus();
  expect(resume).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: 'mio-reader-restore', frame: 1, framePoint: 'start' }),
    '*',
  );

  fireEvent.click(opener);
  const reopened = await screen.findByTitle(title);
  reopened.focus();
  relay(child, request);
  expect(reopened).toHaveFocus();
});

it('keeps the current image without imposing the previous mode when changing the opening layout', () => {
  const frame = (initialView: 'single' | 'double' | 'template') => (
    <AlbumPreviewFrame
      episodeId="change-mode"
      templateId="generic"
      title="Reader"
      srcDoc="<p>Book</p>"
      kind="reader"
      initialView={initialView}
    />
  );
  const view = renderWithProviders(frame('single'));
  const reader = () => screen.getByTitle('Reader') as HTMLIFrameElement;
  const first = reader();
  report(first.contentWindow!, { frame: 3, framePoint: 0.63, mode: 'single', spread: 3, y: 542 });
  view.rerender(frame('double'));
  expect(reader()).not.toBe(first);
  const second = vi.spyOn(reader().contentWindow!, 'postMessage').mockImplementation(() => {});
  report(reader().contentWindow!, { mode: 'double', spread: 0, frame: 0 });
  fireEvent.load(reader());
  expect(second).toHaveBeenCalledExactlyOnceWith(
    { type: 'mio-reader-restore', frame: 3, framePoint: 0.63, spread: 0, y: 0 },
    '*',
  );
  report(reader().contentWindow!, { mode: 'double', spread: 7, y: 112 });
  view.rerender(frame('template'));
  const third = vi.spyOn(reader().contentWindow!, 'postMessage').mockImplementation(() => {});
  fireEvent.load(reader());
  expect(third).not.toHaveBeenCalled();
});

it.each(['single', 'template'] as const)(
  'reopens a trial in the chosen %s layout at the image reached in temporary double mode',
  (initialView) => {
    const props = {
      episodeId: 'reopen-' + initialView,
      templateId: 'generic',
      initialView,
      srcDoc: '<p>Art</p>',
    };
    const preview = (open: boolean) => (
      <>
        <AlbumPreviewFrame {...props} kind="reader" title="Reader" />
        {open && <AlbumPreviewFrame {...props} kind="trial" title="Trial" />}
      </>
    );
    const view = renderWithProviders(preview(true));
    const child = (title: string) => (screen.getByTitle(title) as HTMLIFrameElement).contentWindow!;
    const parentPost = vi.spyOn(child('Reader'), 'postMessage').mockImplementation(() => {});
    report(child('Trial'), { mode: 'double', frame: 4, spread: 2, y: 170 });
    view.rerender(preview(false));
    const restored = { type: 'mio-reader-restore', frame: 4, framePoint: 'start', y: 0, spread: 0 };
    expect(parentPost).toHaveBeenCalledExactlyOnceWith({ ...restored, mode: initialView }, '*');
    view.rerender(preview(true));
    const trialPost = vi.spyOn(child('Trial'), 'postMessage').mockImplementation(() => {});
    fireEvent.load(screen.getByTitle('Trial'));
    expect(trialPost).toHaveBeenCalledExactlyOnceWith(restored, '*');
  },
);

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
