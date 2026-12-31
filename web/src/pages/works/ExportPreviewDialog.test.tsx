import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { ExportPreviewDialog } from './ExportPreviewDialog';
import type { ExportDraft } from './presentation';

const draft: ExportDraft = {
  themeColor: '',
  border: 0,
  signature: '',
  captions: true,
  deduplicateCaptions: true,
  prompts: false,
  includeSourceData: true,
  profile: 'auto',
  preset: 'webtoon',
  quality: 'q90',
};

function Trial() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>全屏试读</button>
      {open && (
        <ExportPreviewDialog
          open
          onClose={() => setOpen(false)}
          episodeId="episode"
          templateId="folio"
          lettered
          draft={draft}
          title="试读"
        />
      )}
    </>
  );
}

function openTrial() {
  renderWithProviders(<Trial />);
  const opener = screen.getByRole('button', { name: '全屏试读' });
  opener.focus();
  fireEvent.click(opener);
  return { opener, dialog: screen.getByRole('dialog') };
}

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

it('explains an offline trial and resumes once without moving focus from Close', async () => {
  onlineManager.setOnline(false);
  const calls = mockFetch({ 'POST /api/export/album': () => new Response('<p>Online</p>') });
  openTrial();
  expect(screen.getByRole('status')).toHaveTextContent('恢复连接后将自动预览');
  expect(screen.queryByRole('button', { name: '重试预览' })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();

  const close = screen.getByRole('button', { name: '关闭试读' });
  close.focus();
  act(() => onlineManager.setOnline(true));
  expect(await screen.findByTitle('画册全屏试读')).toHaveAttribute('srcdoc', '<p>Online</p>');
  expect(screen.queryByRole('status')).toBeNull();
  expect(close).toHaveFocus();
  expect(calls).toHaveLength(1);
});

it('keeps keyboard focus in the trial through repeated retries and restores it on Escape', async () => {
  const user = userEvent.setup();
  let attempts = 0;
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const calls = mockFetch({
    'POST /api/export/album': () => {
      if (++attempts === 1) throw new TypeError('Failed to fetch');
      if (attempts === 2) return new Response('{"detail":"试读服务繁忙"}', { status: 503 });
      return pending;
    },
  });
  const { opener, dialog } = openTrial();
  const stage = dialog.querySelector('.album-preview-body');
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('预览连接中断');
  expect(alert).not.toHaveTextContent('Failed to fetch');

  screen.getByRole('button', { name: '重试预览' }).focus();
  await user.keyboard('{Enter}');
  await screen.findByText(/试读服务繁忙/);
  expect(stage).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: '重试预览' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('status')).toHaveTextContent('正在载入试读');
  expect(stage).toHaveFocus();
  finish(new Response('<p>Restored</p>'));
  expect(await screen.findByTitle('画册全屏试读')).toHaveAttribute('srcdoc', '<p>Restored</p>');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(stage).toHaveFocus();
  expect(calls).toHaveLength(3);
  expect(calls[0].body).toMatchObject({ include_source_data: false, image_profile: 'preview' });
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[2]).toEqual(calls[0]);

  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(dialog).not.toBeInTheDocument();
  expect(opener).toHaveFocus();
});

it('retains focus when automatic reconnection removes a focused retry button', async () => {
  let attempts = 0;
  mockFetch({
    'POST /api/export/album': () => {
      if (++attempts === 1) throw new TypeError('Load failed');
      return new Response('<p>Resumed</p>');
    },
  });
  const { dialog } = openTrial();
  const retry = await screen.findByRole('button', { name: '重试预览' });
  retry.focus();
  act(() => onlineManager.setOnline(false));
  act(() => onlineManager.setOnline(true));
  await screen.findByTitle('画册全屏试读');
  expect(dialog.querySelector('.album-preview-body')).toHaveFocus();
  expect(attempts).toBe(2);
});

it('keeps validation details visible without offering to repeat an invalid trial', async () => {
  mockFetch({
    'POST /api/export/album': () => new Response('{"detail":"缺少图片字段"}', { status: 422 }),
  });
  openTrial();
  expect(await screen.findByRole('alert')).toHaveTextContent('缺少图片字段');
  expect(screen.queryByRole('button', { name: '重试预览' })).toBeNull();
});
