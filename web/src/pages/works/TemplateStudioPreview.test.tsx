import { fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client';
import i18n from '../../i18n';
import { TemplateStudioPreview } from './TemplateStudioPreview';

const liveFrame = () => screen.getByTitle(i18n.t('reader.studio.livePreview'));
const fullFrame = () => screen.getByTitle(i18n.t('reader.studio.previewTitle'));

it('only exits for Escape from the currently focused full preview, including after a refresh', () => {
  const view = (html: string) => (
    <TemplateStudioPreview html={html} title="Draft" episodeId="ep_1" />
  );
  const { rerender } = render(view('<p>Before</p>'));
  const opener = screen.getByLabelText(i18n.t('reader.studio.readFullscreen'));
  fireEvent.click(opener);
  const dialog = screen.getByRole('dialog');
  const old = (fullFrame() as HTMLIFrameElement).contentWindow!;
  rerender(view('<p>After</p>'));
  const frame = fullFrame() as HTMLIFrameElement;
  const child = frame.contentWindow!;
  const enable = vi.spyOn(child, 'postMessage').mockImplementation(() => {});
  fireEvent.load(frame);
  expect(enable).toHaveBeenCalledExactlyOnceWith({ type: 'mio-reader-trial' }, '*');
  const escape = (source: Window) =>
    fireEvent(window, new MessageEvent('message', { source, data: { type: 'mio-reader-escape' } }));
  escape(child);
  expect(dialog).toHaveAttribute('open');
  frame.focus();
  escape(old);
  escape((liveFrame() as HTMLIFrameElement).contentWindow!);
  escape(window);
  expect(dialog).toHaveAttribute('open');
  escape(child);
  expect(dialog).not.toHaveAttribute('open');
  expect(opener).toHaveFocus();
  expect(liveFrame()).toHaveAttribute('srcdoc', '<p>After</p>');
});

it('keeps details for an invalid draft and closes to the studio status when the opener is disabled', () => {
  const statusRef = createRef<HTMLSpanElement>();
  const refetch = vi.fn(async () => undefined);
  const view = (error?: Error) => (
    <>
      <TemplateStudioPreview
        html={error ? undefined : '<p>A</p>'}
        title="Draft"
        episodeId="ep_1"
        problem={error ? { error, isPaused: false, isFetching: false, refetch } : undefined}
        statusRef={statusRef}
      />
      <span ref={statusRef} tabIndex={-1} />
    </>
  );
  const { rerender } = render(view());
  const opener = screen.getByLabelText(i18n.t('reader.studio.readFullscreen'));
  fireEvent.click(opener);
  const dialog = screen.getByRole('dialog');
  const trial = within(dialog);
  const close = trial.getByLabelText(i18n.t('reader.studio.closePreview'));
  close.focus();
  rerender(view(new ApiError('缺少图片字段', 422)));
  expect(trial.getByRole('alert')).toHaveTextContent('缺少图片字段');
  expect(trial.queryByRole('button', { name: i18n.t('reader.retryPreview') })).toBeNull();
  expect(close).toHaveFocus();
  expect(opener).toBeDisabled();
  fireEvent.click(close);
  expect(dialog).not.toHaveAttribute('open');
  expect(statusRef.current).toHaveFocus();
  expect(refetch).not.toHaveBeenCalled();
});

it('keeps focus in the dialog when automatic reconnection removes Retry without an HTML placeholder', () => {
  const problem = {
    error: new TypeError('Load failed'),
    isPaused: false,
    isFetching: false,
    refetch: vi.fn(async () => undefined),
  };
  const view = (html?: string, failed = false) => (
    <TemplateStudioPreview
      html={html}
      title="Draft"
      episodeId="ep_1"
      problem={failed ? problem : undefined}
    />
  );
  const { rerender } = render(view('<p>A</p>'));
  fireEvent.click(screen.getByLabelText(i18n.t('reader.studio.readFullscreen')));
  const dialog = screen.getByRole('dialog');
  const trial = within(dialog);
  rerender(view(undefined, true));
  expect(dialog).not.toHaveTextContent(i18n.t('reader.studio.livePreview'));
  trial.getByRole('button', { name: i18n.t('reader.retryPreview') }).focus();
  rerender(view());
  expect(trial.getByRole('status')).toHaveTextContent(i18n.t('reader.templatePreview.loading'));
  expect(dialog.querySelector('.album-preview-body')).toHaveFocus();
  rerender(view('<p>B</p>'));
  expect(fullFrame()).toHaveAttribute('srcdoc', '<p>B</p>');
  expect(dialog.querySelector('.album-preview-body')).toHaveFocus();
  expect(problem.refetch).not.toHaveBeenCalled();
});

it('replaces only the live iframe on new HTML, keeping editor focus and the mobile view', () => {
  const editor = (html: string) => (
    <>
      <input defaultValue="Draft" />
      <TemplateStudioPreview html={html} title="Draft" episodeId="ep_1" />
    </>
  );
  const { rerender } = render(editor('<p>A</p>'));
  const original = liveFrame();
  const mobile = screen.getByLabelText(i18n.t('reader.studio.device.mobile'));
  fireEvent.click(mobile);
  expect(liveFrame()).toBe(original);
  const input = screen.getByRole('textbox');
  input.focus();

  rerender(editor('<p>B</p>'));
  expect(original).not.toBeInTheDocument();
  expect(original).toHaveAttribute('srcdoc', '<p>A</p>');
  expect(liveFrame()).toHaveAttribute('srcdoc', '<p>B</p>');
  expect(liveFrame()).toHaveAttribute('sandbox', 'allow-scripts allow-popups');
  expect(input).toHaveFocus();
  expect(mobile).toBeInTheDocument();
  expect(mobile).toHaveAttribute('aria-pressed', 'true');
});

it('keeps both iframes on title edits and replaces both when the preview HTML arrives', () => {
  const preview = (title: string, html: string) => (
    <TemplateStudioPreview html={html} title={title} episodeId="ep_1" />
  );
  const { rerender } = render(preview('Draft', '<p>A</p>'));
  fireEvent.click(screen.getByLabelText(i18n.t('reader.studio.readFullscreen')));
  const dialog = screen.getByRole('dialog');
  const live = liveFrame();
  const full = fullFrame();

  rerender(preview('Edited', '<p>A</p>'));
  expect(liveFrame()).toBe(live);
  expect(fullFrame()).toBe(full);
  expect(dialog).toHaveAccessibleName('Edited');

  rerender(preview('Edited', '<p>B</p>'));
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(live).not.toBeInTheDocument();
  expect(full).not.toBeInTheDocument();
  expect(full).toHaveAttribute('srcdoc', '<p>A</p>');
  expect(liveFrame()).toHaveAttribute('srcdoc', '<p>B</p>');
  expect(fullFrame()).toHaveAttribute('srcdoc', '<p>B</p>');
  expect(fullFrame()).toHaveAttribute('sandbox', 'allow-scripts allow-popups');
});
