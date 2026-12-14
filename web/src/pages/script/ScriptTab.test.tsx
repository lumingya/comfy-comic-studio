import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { flushEditors } from '../../app/useAutoDraft';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import ScriptTab from './ScriptTab';

vi.mock('./PanelEditor', () => ({ PanelEditor: () => null }));
vi.mock('../../app/useAutoDraft', () => ({ flushEditors: vi.fn() }));
vi.mock('../../extensions/hostSlots', () => ({ useHostSlotMenu: () => ({ items: [] }) }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function mount() {
  renderWithProviders(
    <Routes>
      <Route element={<Outlet context={{ series, episode }} />}>
        <Route path="/" element={<ScriptTab />} />
      </Route>
    </Routes>,
    '/?panel=p0',
  );
  return userEvent.setup();
}

it('returns focus to the script menu after closing text import', async () => {
  const user = mount();
  const trigger = screen.getByRole('button', { name: '剧本 · 更多' });
  await user.click(trigger);
  expect(screen.getByRole('menuitem', { name: '导入分格（JSON）' })).toBeVisible();
  expect(screen.queryByRole('menuitem', { name: '同步预设' })).toBeNull();
  await user.click(screen.getByRole('menuitem', { name: '从文本拆幕' }));
  const dialog = await screen.findByRole('dialog', { name: '从故事文本拆幕' });
  await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
});

it('keeps the selection when dismissing the batch menu and clears it on cancel', async () => {
  const user = mount();
  fireEvent.click(screen.getByText('01'), { ctrlKey: true });
  fireEvent.click(screen.getByText('第 2 格'), { ctrlKey: true });
  const trigger = screen.getByRole('button', { name: '已选 2 格 · 更多' });
  expect(screen.getByRole('button', { name: '批量编辑' })).toBeVisible();
  await user.click(trigger);
  expect(screen.getByRole('menuitem', { name: '出图 2 格' })).toBeVisible();
  expect(screen.getByRole('menuitem', { name: '导出 2 格（JSON）' })).toBeVisible();
  expect(screen.getByRole('menuitem', { name: '删除 2 格' })).toBeVisible();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.queryByText('已选 2 格')).toBeNull();
});

it('requires a successful draft save before opening batch preview', async () => {
  const calls = mockFetch({});
  const user = mount();
  const flush = vi.mocked(flushEditors);
  flush.mockRejectedValueOnce(new Error('save failed')).mockResolvedValueOnce(undefined);
  fireEvent.click(screen.getByText('01'), { ctrlKey: true });
  fireEvent.click(screen.getByText('第 2 格'), { ctrlKey: true });
  const trigger = screen.getByRole('button', { name: '批量编辑' });
  await user.click(trigger);
  expect(flush).toHaveBeenCalledOnce();
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.click(trigger);
  expect(await screen.findByRole('dialog', { name: '批量编辑 2 格' })).toBeVisible();
  expect(calls).toHaveLength(0);
});
