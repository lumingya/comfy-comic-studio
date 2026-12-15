import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { Episode } from '../../api/types';
import { flushEditors } from '../../app/useAutoDraft';
import { useToasts } from '../../components/toast';
import { episode } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { ScriptSearchDialog } from './ScriptSearchDialog';

vi.mock('../../app/useAutoDraft', () => ({ flushEditors: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
});

const path = 'POST /api/episodes/ep_1/panels/edit-text';
function draft() {
  const ep = structuredClone(episode);
  ep.panels[0].description = '小林来信';
  ep.panels[0].dialogues[0].text = '小林，等等我';
  ep.panels[0].overrides.raw_prompt = '{小林} 小林';
  ep.panels[1].description = '小林转身';
  return ep;
}
function mount(initial: Episode = draft(), selected: string[] = []) {
  const onClose = vi.fn();
  const onJump = vi.fn();
  const view = renderWithProviders(
    <ScriptSearchDialog
      initial={initial}
      selected={selected}
      initialQuery="小林"
      onClose={onClose}
      onJump={onJump}
    />,
  );
  const user = userEvent.setup();
  const enterReplacement = async () => {
    await user.click(screen.getByRole('button', { name: '替换' }));
    fireEvent.change(screen.getByLabelText('替换为'), { target: { value: '阿林' } });
  };
  return { user, enterReplacement, onClose, onJump, ...view };
}

it('finds locally in the selection, respects IME and jumps to the chosen original line', async () => {
  const calls = mockFetch({});
  const { user, onJump } = mount(draft(), ['p0']);
  const search = screen.getByRole('searchbox');
  await waitFor(() => expect(search).toHaveFocus());
  expect(screen.getByText('1 格 · 4 处匹配')).toBeVisible();
  await user.click(screen.getByLabelText('仅已选 1 格'));
  expect(screen.getByText('2 格 · 5 处匹配')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('查找范围'), 'dialogue');
  fireEvent.keyDown(search, { key: 'Enter', isComposing: true, keyCode: 229 });
  expect(onJump).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ panelId: 'p0', dialogueIndex: 0 }));
  expect(calls).toHaveLength(0);
});

it('submits only checked changes and offers an exact inverse even after the dialog unmounts', async () => {
  let revision = episode.revision;
  const calls = mockFetch({ [path]: () => ({ ...draft(), revision: ++revision }) });
  const { user, enterReplacement, onClose, unmount } = mount();
  await enterReplacement();
  expect(screen.getByText('{小林} 阿林')).toBeVisible();
  expect(screen.getByText('已锁定')).toBeVisible();
  await user.click(screen.getByLabelText('第 1 格 · 画面描述'));
  await user.click(screen.getByLabelText('第 1 格 · 正向提示词'));
  await user.click(screen.getByRole('button', { name: '替换 1 项' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  const item = {
    panel_id: 'p0',
    field: 'dialogue',
    dialogue_index: 0,
    before: '小林，等等我',
    after: '阿林，等等我',
  };
  expect(calls[0].body).toEqual({ revision: episode.revision, changes: [item] });
  unmount();
  const undo = useToasts.getState().items.at(-1)!.action!;
  expect(undo.label).toBe('撤销');
  act(() => {
    undo.onClick();
    undo.onClick();
  });
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1].body).toEqual({
    revision: episode.revision + 1,
    changes: [{ ...item, before: item.after, after: item.before }],
  });
});

it('keeps the search text on conflict and requires a fresh selection after refreshing', async () => {
  const updated = draft();
  updated.revision++;
  updated.panels[0].description = '小林收到新信';
  const calls = mockFetch({
    [path]: vi
      .fn()
      .mockReturnValueOnce(new Response(JSON.stringify({ detail: '版本过期' }), { status: 409 }))
      .mockReturnValue({ ...updated, revision: updated.revision + 1 }),
    'GET /api/episodes/ep_1': updated,
  });
  const { user, enterReplacement, onClose } = mount();
  await enterReplacement();
  await user.click(screen.getByRole('button', { name: '替换 3 项' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('版本过期');
  await user.click(screen.getByRole('button', { name: '刷新预览' }));
  expect(await screen.findByText('阿林收到新信')).toBeVisible();
  expect(screen.getByLabelText('替换为')).toHaveValue('阿林');
  expect(screen.getByRole('button', { name: '替换 0 项' })).toBeDisabled();
  await user.click(screen.getByLabelText('第 1 格 · 画面描述'));
  await user.click(screen.getByRole('button', { name: '替换 1 项' }));
  await waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2].body).toMatchObject({
    revision: updated.revision,
    changes: [{ before: '小林收到新信', after: '阿林收到新信' }],
  });
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

it('requires explicit deletion and preserves the review when saving a pending editor fails', async () => {
  const calls = mockFetch({});
  vi.mocked(flushEditors).mockRejectedValueOnce(new Error('保存失败'));
  const { user, onClose } = mount();
  await user.click(screen.getByRole('button', { name: '替换' }));
  expect(screen.getByRole('button', { name: '替换 0 项' })).toBeDisabled();
  await user.click(screen.getByLabelText('删除匹配文字'));
  await user.click(screen.getByRole('button', { name: '替换 3 项' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('保存失败');
  expect(onClose).not.toHaveBeenCalled();
  expect(calls).toHaveLength(0);
});

it('pages long scripts without losing checked results from other pages', async () => {
  const ep = draft();
  ep.panels = Array.from({ length: 120 }, (_, i) => ({
    ...ep.panels[0],
    id: 'panel' + i,
    order: i,
    dialogues: [],
    overrides: { ...ep.panels[0].overrides, raw_prompt: null },
  }));
  const { user, enterReplacement } = mount(ep);
  await enterReplacement();
  expect(screen.getAllByRole('listitem')).toHaveLength(24);
  await user.click(screen.getByLabelText('第 1 格 · 画面描述'));
  await user.click(screen.getByRole('button', { name: '下一页结果' }));
  await user.click(screen.getByLabelText('第 25 格 · 画面描述'));
  expect(screen.getByRole('button', { name: '替换 118 项' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: '取消全选' }));
  expect(screen.getByRole('button', { name: '替换 0 项' })).toBeDisabled();
});
