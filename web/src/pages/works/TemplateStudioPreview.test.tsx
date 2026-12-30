import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import i18n from '../../i18n';
import { TemplateStudioPreview } from './TemplateStudioPreview';

const liveFrame = () => screen.getByTitle(i18n.t('reader.studio.livePreview'));
const fullFrame = () => screen.getByTitle(i18n.t('reader.studio.previewTitle'));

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
