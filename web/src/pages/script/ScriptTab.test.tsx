import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { flushEditors } from '../../app/useAutoDraft';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import ScriptTab from './ScriptTab';

vi.mock('./PanelEditor', () => ({
  PanelEditor: ({ panel }: { panel: { description: string } }) => (
    <input aria-label="原稿标题" className="panel-title-input" defaultValue={panel.description} />
  ),
}));
vi.mock('../../app/useAutoDraft', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/useAutoDraft')>()),
  flushEditors: vi.fn(),
}));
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

it('searches selected text from the editor, jumps across panels and selects the correct match', async () => {
  const user = mount();
  const input = screen.getByRole('textbox', { name: '原稿标题' }) as HTMLInputElement;
  input.focus();
  input.setSelectionRange(0, 1);
  fireEvent.keyDown(input, { key: 'f', ctrlKey: true, isComposing: true });
  expect(flushEditors).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'f', ctrlKey: true });
  expect(await screen.findByRole('searchbox')).toHaveValue('第');
  expect(flushEditors).toHaveBeenCalledOnce();
  await user.click(screen.getByRole('button', { name: '前往第 2 格 · 画面描述' }));
  const next = screen.getByRole('textbox', { name: '原稿标题' }) as HTMLInputElement;
  await waitFor(() => expect(next).toHaveFocus());
  expect(next.value).toBe('第 2 格');
  expect([next.selectionStart, next.selectionEnd]).toEqual([0, 1]);
});

it('opens search from the script menu after the draft saves and restores focus on Escape', async () => {
  const user = mount();
  const trigger = screen.getByRole('button', { name: '剧本 · 更多' });
  vi.mocked(flushEditors).mockRejectedValueOnce(new Error('草稿尚未保存'));
  await user.click(trigger);
  await user.click(screen.getByRole('menuitem', { name: '查找与替换' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.click(trigger);
  await user.click(screen.getByRole('menuitem', { name: '查找与替换' }));
  await screen.findByRole('searchbox');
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
  expect(screen.getByRole('menuitem', { name: '复制 2 格' })).toBeVisible();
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

it('drains the draft once before inserting, and lets the author retry a failed save', async () => {
  const calls = mockFetch({
    'POST /api/episodes/ep_1/panels': {
      ...episode,
      revision: episode.revision + 1,
      panels: [...episode.panels, { ...episode.panels[0], id: 'inserted', order: 2 }],
    },
  });
  let finish!: () => void;
  const flush = vi.mocked(flushEditors);
  flush.mockRejectedValueOnce(new Error('failed')).mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const user = mount();
  const trigger = screen.getByRole('button', { name: '加一格' });
  await user.click(trigger);
  expect(flush).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(0);
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  expect(flush).toHaveBeenCalledTimes(2);
  expect(calls).toHaveLength(0);
  await act(async () => finish());
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0].body).toEqual({
    after: 'p0',
    panel: { description: '' },
    revision: episode.revision,
  });
});

it('sends a single ordered copy request and retains the selection on conflict', async () => {
  const calls = mockFetch({
    'POST /api/episodes/ep_1/panels/batch-duplicate': new Response(
      JSON.stringify({ detail: 'episode changed' }),
      { status: 409 },
    ),
  });
  const user = mount();
  fireEvent.click(screen.getByText('第 2 格'), { ctrlKey: true });
  fireEvent.click(screen.getByText('01'), { ctrlKey: true });
  await user.click(screen.getByRole('button', { name: '已选 2 格 · 更多' }));
  await user.click(screen.getByRole('menuitem', { name: '复制 2 格' }));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0].body).toEqual({ panel_ids: ['p0', 'p1'], revision: episode.revision });
  expect(flushEditors).toHaveBeenCalledOnce();
  expect(screen.getByText('已选 2 格')).toBeVisible();
});
