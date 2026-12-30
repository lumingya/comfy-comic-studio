import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { toastError, useToasts } from '../../components/toast';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { StripReviewDialog } from './StripReviewDialog';

const originalCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

afterEach(() => {
  if (originalCommand) Object.defineProperty(document, 'execCommand', originalCommand);
  else Reflect.deleteProperty(document, 'execCommand');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
});

function renderConflict() {
  const latest = structuredClone(episode);
  latest.revision++;
  latest.strip.lettering[0].text = '另一端的台词';
  const draft = structuredClone(episode.strip);
  draft.lettering[0].source_text = '原始台词';
  draft.lettering[0].text = '换行后的台词';
  mockFetch({ 'GET /api/episodes/ep_1': latest });
  const onClose = vi.fn();
  const onResolved = vi.fn();
  renderWithProviders(
    <StripReviewDialog
      episode={episode}
      series={series}
      baseTakes={episode.takes}
      base={episode.strip}
      revision={episode.revision}
      draft={draft}
      onClose={onClose}
      onCloseAutoFocus={vi.fn()}
      onResolved={onResolved}
    />,
  );
  return { onClose, onResolved };
}

it('keeps the copy target, draft choice and existing error intact on repeated copies', async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, 'writeText');
  toastError(new Error('气泡避让暂时失败'));
  const notices = useToasts.getState().items;
  renderConflict();
  const mine = await screen.findByRole('radio', { name: /我的草稿/ });
  await user.click(mine);
  const name = '复制草稿中的第 1 个文字图层';
  const button = screen.getByRole('button', { name });
  const status = screen.getByRole('status');
  const icon = button.querySelector('svg')!;
  expect(status).toBeEmptyDOMElement();
  await user.click(button);
  expect(status).toHaveTextContent('已复制');
  expect(button.querySelector('svg')).not.toBe(icon);
  for (const attr of ['width', 'height']) {
    expect(button.querySelector('svg')).toHaveAttribute(attr, icon.getAttribute(attr));
  }
  await user.click(button);
  await user.keyboard('{Enter} ');
  expect(write.mock.calls).toEqual(Array(4).fill(['原始台词']));
  expect(screen.getByRole('button', { name })).toBe(button);
  expect(button).toHaveFocus();
  expect(button).toBeEnabled();
  expect(button).toHaveTextContent(/^复制$/);
  expect(mine).toBeChecked();
  expect(useToasts.getState().items).toBe(notices);
  await user.click(screen.getByRole('radio', { name: /最新稿/ }));
  expect(status).toBeEmptyDOMElement();
});

it('allows four denied copies and same-button retries without touching the save error', async () => {
  const user = userEvent.setup();
  const write = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
  const fallback = vi.fn(() => false);
  Object.defineProperty(document, 'execCommand', { configurable: true, value: fallback });
  toastError(new Error('合并保存失败，请保留草稿并重试。'));
  const notices = useToasts.getState().items;
  const { onClose, onResolved } = renderConflict();
  const button = await screen.findByRole('button', { name: '复制草稿中的第 1 个文字图层' });
  const mine = screen.getByRole('radio', { name: /我的草稿/ });
  const latest = screen.getByRole('radio', { name: /最新稿/ });
  const icon = button.querySelector('svg')!;
  for (let count = 1; count <= 4; count++) {
    await user.click(button);
    expect(write).toHaveBeenCalledTimes(count);
    expect(fallback).toHaveBeenCalledTimes(count);
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleDescription(/无法写入剪贴板.*手动复制/);
    expect(button).toHaveTextContent(/^复制$/);
    expect(screen.getByRole('alert').parentElement).toHaveTextContent('请选择要保留的内容');
    expect(mine).not.toBeChecked();
    expect(latest).not.toBeChecked();
    expect(useToasts.getState().items).toBe(notices);
  }
  for (const attr of ['width', 'height']) {
    expect(button.querySelector('svg')).toHaveAttribute(attr, icon.getAttribute(attr));
  }
  await user.tab();
  expect(mine).toHaveFocus();
  await user.keyboard('{ArrowRight}');
  expect(latest).toHaveFocus();
  expect(latest).toBeChecked();
  expect(screen.queryByRole('alert')).toBeNull();
  await user.click(button);
  expect(screen.getByRole('alert')).toBeVisible();
  write.mockResolvedValue(undefined);
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('已复制');
  await user.click(button);
  await user.keyboard(' ');
  expect(write.mock.calls).toEqual(Array(8).fill(['原始台词']));
  expect(latest).toBeChecked();
  expect(button).toHaveFocus();
  expect(button).not.toHaveAttribute('aria-describedby');
  expect(useToasts.getState().items).toBe(notices);
  expect(onClose).not.toHaveBeenCalled();
  expect(onResolved).not.toHaveBeenCalled();
});
