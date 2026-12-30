import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Series } from '../../api/types';
import { workshopKey } from '../../api/workshop';
import { series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import PresetsTab from './PresetsTab';

let workshop: Series;

beforeEach(() => {
  localStorage.clear();
  workshop = {
    ...structuredClone(series),
    id: 'ws',
    kind: 'workshop',
    presets: ['first', 'second'].map((id) => ({
      id,
      title: `${id} preset`,
      groups: [{ id: `${id}_group`, title: `${id} group` }],
      bindings: [],
      entries: ['hero', 'outfit'].map((key) => ({
        id: `${id}_${key}`,
        key,
        label: `${id} ${key}`,
        value: `${id} original ${key}`,
        hint: '',
        group_id: null,
      })),
    })),
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(route = '/workshop/presets') {
  const calls = mockFetch({
    'GET /api/workshop': () => workshop,
    'GET /api/creation-kits': [],
    'GET /api/series': [],
    'PATCH /api/series/ws': (body: unknown) => {
      workshop = { ...workshop, ...(body as object) };
      return workshop;
    },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(workshopKey, workshop);
  const router = createMemoryRouter([{ path: '/workshop/presets', element: <PresetsTab /> }], {
    initialEntries: [route],
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return calls;
}

describe('preset editing across library and variable controls', () => {
  it('surfaces blank variables in collapsed groups without exposing values or reordering the cards', async () => {
    const preset = workshop.presets[0];
    const visual = { id: 'visual', title: '画风与场景' };
    preset.groups.push(visual);
    const [hero, outfit] = preset.entries;
    const style = { ...outfit, group_id: visual.id, label: '画风', key: 'style' };
    preset.entries = [
      { ...hero, group_id: preset.groups[0].id, label: '主角 {hero}' },
      style,
      { ...style, id: 'prop', label: '道具', key: 'weapon', value: '  ', hint: '可留空。' },
      { ...style, id: 'extra', label: '', key: 'lora', value: '' },
    ];
    const calls = mount();
    const toggle = await screen.findByRole('button', { name: '展开「画风与场景」' });
    const summary = '道具 {weapon} · {lora} · 画风 {style}';
    expect(screen.getByTitle(summary).textContent).toBe(summary);
    expect(screen.getByText('3 个变量')).toBeVisible();
    expect(screen.getAllByRole('button', { name: '添加变量' })).toHaveLength(2);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(toggle);
    expect(screen.queryByTitle(summary)).toBeNull();
    expect(screen.getByTitle('主角 {hero}')).toBeVisible();
    const fields = screen.getAllByRole('textbox');
    expect(fields[0]).toHaveAccessibleName('画风');
    expect(fields[1]).toHaveAccessibleName('道具');
    expect(fields[2]).toHaveAccessibleName('lora');
    await userEvent.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTitle(summary)).toBeVisible();
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
  });

  it('keeps long summaries separate from group names and management controls', async () => {
    const preset = workshop.presets[0];
    const longName = '角色展示名'.repeat(25);
    preset.entries = preset.entries.map((entry, index) => ({
      ...entry,
      group_id: preset.groups[0].id,
      label: index ? entry.key : longName,
    }));
    mount();
    const toggle = await screen.findByRole('button', { name: '展开「first group」' });
    const summary = `${longName} {hero} · {outfit}`;
    expect(screen.getByTitle(summary).textContent).toBe(summary);
    await userEvent.click(screen.getByRole('button', { name: '分组管理' }));
    await userEvent.click(screen.getByRole('menuitem', { name: '编辑分组' }));
    expect(screen.getByRole('textbox', { name: '分组名称' })).toHaveValue('first group');
    expect(screen.getByRole('button', { name: '删除分组' })).toBeVisible();
    expect(toggle).toHaveAccessibleName('展开「first group」');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTitle(summary)).toBeVisible();
  });

  it('reveals a variable added to a closed group and selects its placeholder key', async () => {
    mount();
    await userEvent.click(await screen.findByRole('button', { name: '添加变量' }));
    expect(screen.getByRole('button', { name: '收起「first group」' })).toBeInTheDocument();
    const key = screen.getByRole('textbox', { name: '变量名' }) as HTMLInputElement;
    expect(key).toHaveFocus();
    expect(key.value.slice(key.selectionStart!, key.selectionEnd!)).toBe('var3');
    await userEvent.keyboard('weather{Enter}');
    await waitFor(() => expect(workshop.presets[0].entries.at(-1)?.key).toBe('weather'));
    expect(workshop.presets[0].entries.at(-1)?.group_id).toBe('first_group');
  });

  it('keeps library and group tools together and saves a preset title directly from the selector', async () => {
    const calls = mount();
    await userEvent.click(await screen.findByRole('button', { name: '预设库' }));
    expect(screen.getByRole('menuitem', { name: /导入预设/ })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: '重命名' }));
    const name = screen.getByRole('textbox', { name: '预设名称' });
    fireEvent.change(name, { target: { value: '  旅行节拍  ' } });
    fireEvent.keyDown(name, { key: 's', ctrlKey: true });
    await waitFor(() => expect(workshop.presets[0].title).toBe('旅行节拍'));
    await screen.findByText('已保存');
    expect(name).toHaveFocus();
    expect(name).toHaveValue('  旅行节拍  ');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);

    fireEvent.change(name, { target: { value: '放弃的名字' } });
    await userEvent.keyboard('{Escape}');
    expect(screen.getByLabelText('当前预设')).toHaveValue('first');
    expect(screen.getByRole('option', { name: '旅行节拍' })).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: '重命名' }));
    fireEvent.change(screen.getByRole('textbox', { name: '预设名称' }), {
      target: { value: '旅行节拍 · 草稿' },
    });
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('option', { name: '旅行节拍 · 草稿' });
    expect(screen.getByRole('button', { name: '重命名' })).toHaveFocus();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
  });

  it('isolates copied metadata by preset even when entry IDs match and never writes an untouched field', async () => {
    const original = structuredClone(workshop.presets[0]);
    workshop.presets[1] = { ...structuredClone(original), id: 'second', title: 'Copy' };
    const calls = mount();
    const select = await screen.findByLabelText('当前预设');
    fireEvent.change(select, { target: { value: 'second' } });
    const open = () =>
      fireEvent.click(screen.getAllByRole('button', { name: /编辑名称、变量/ })[0]);
    open();
    const name = screen.getByLabelText('显示名称');
    fireEvent.change(name, { target: { value: 'Only in the copy' } });
    fireEvent.blur(name);
    await waitFor(() => expect(workshop.presets[1].entries[0].label).toBe('Only in the copy'));
    fireEvent.change(select, { target: { value: 'first' } });
    expect(screen.queryByLabelText('显示名称')).toBeNull();
    open();
    const restored = screen.getByLabelText('显示名称');
    expect(restored).toHaveValue('first hero');
    await userEvent.click(restored);
    await userEvent.tab();
    expect(workshop.presets[0]).toEqual(original);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('checks keys before saving, cancels invalid edits, and normalizes a committed key', async () => {
    const calls = mount();
    fireEvent.click((await screen.findAllByRole('button', { name: /编辑名称、变量/ }))[0]);
    const key = screen.getByLabelText('变量名');
    await userEvent.click(key);
    for (const value of ['{outfit}', '  {} ', '界'.repeat(65)]) {
      fireEvent.change(key, { target: { value } });
      fireEvent.keyDown(key, { key: 'Enter' });
      expect(key).toHaveAttribute('aria-invalid', 'true');
      expect(key).toHaveFocus();
      fireEvent.keyDown(key, { key: 'Escape' });
      expect(key).toHaveValue('hero');
    }
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    fireEvent.change(key, { target: { value: ' {海 风} ' } });
    fireEvent.keyDown(key, { key: 'Enter', isComposing: true });
    expect(key).toHaveFocus();
    fireEvent.keyDown(key, { key: 'Enter' });
    await waitFor(() => expect(workshop.presets[0].entries[0].key).toBe('海风'));
    expect(key).toHaveValue('海风');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('flushes the active metadata field with Ctrl+S and ignores an IME save shortcut', async () => {
    const calls = mount();
    fireEvent.click((await screen.findAllByRole('button', { name: /编辑名称、变量/ }))[0]);
    const name = screen.getByLabelText('显示名称');
    fireEvent.change(name, { target: { value: '  导航员  ' } });
    expect(fireEvent.keyDown(name, { key: 's', ctrlKey: true, isComposing: true })).toBe(true);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    expect(fireEvent.keyDown(name, { key: 's', ctrlKey: true })).toBe(false);
    await waitFor(() => expect(workshop.presets[0].entries[0].label).toBe('导航员'));
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('opens the library and saves edits when browser storage cannot be read', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    const calls = mount();
    fireEvent.change(await screen.findByLabelText('first hero'), {
      target: { value: 'saved without browser storage' },
    });
    fireEvent.click(screen.getByRole('button', { name: '添加变量' }));
    await waitFor(() =>
      expect(workshop.presets[0].entries[0].value).toBe('saved without browser storage'),
    );
    expect(workshop.presets[0].entries).toHaveLength(3);
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('keeps the selected preset editable and saved when browser storage writes fail', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is full', 'QuotaExceededError');
    });
    const calls = mount();
    fireEvent.change(await screen.findByLabelText('当前预设'), { target: { value: 'second' } });
    fireEvent.change(screen.getByLabelText('second hero'), {
      target: { value: 'saved second hero' },
    });
    fireEvent.click(screen.getByRole('button', { name: '添加变量' }));
    await waitFor(() => expect(workshop.presets[1].entries[0].value).toBe('saved second hero'));
    expect(screen.getByLabelText('当前预设')).toHaveValue('second');
    expect(workshop.presets[0].entries).toHaveLength(2);
    expect(workshop.presets[1].entries).toHaveLength(3);
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('creates and selects a preset from the new-preset link when storage writes fail', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    const calls = mount('/workshop/presets?new=1');
    await waitFor(() => expect(workshop.presets).toHaveLength(3));
    const created = workshop.presets[2];
    expect(screen.getByLabelText('当前预设')).toHaveValue(created.id);
    expect(screen.getByLabelText('角色名 / 提示词')).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('keeps rapid field edits when moving selected variables, and preserves the other preset', async () => {
    const untouched = structuredClone(workshop.presets[1]);
    const calls = mount();
    fireEvent.change(await screen.findByLabelText('first hero'), {
      target: { value: 'new hero' },
    });
    fireEvent.change(screen.getByLabelText('first outfit'), {
      target: { value: 'new outfit' },
    });
    fireEvent.click(screen.getByLabelText('选择 first hero'));
    fireEvent.click(screen.getByLabelText('选择 first outfit'));
    fireEvent.change(screen.getByLabelText('目标分组'), { target: { value: 'first_group' } });
    fireEvent.click(screen.getByRole('button', { name: '移动' }));
    await waitFor(() =>
      expect(workshop.presets[0].entries.map((entry) => [entry.value, entry.group_id])).toEqual([
        ['new hero', 'first_group'],
        ['new outfit', 'first_group'],
      ]),
    );
    expect(workshop.presets[1]).toEqual(untouched);
    expect(screen.queryByRole('toolbar', { name: '已选变量操作' })).toBeNull();
    expect(screen.getByTitle('first hero {hero} · first outfit {outfit}')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '展开「first group」' }));
    expect(screen.getByLabelText('first hero')).toHaveValue('new hero');
    expect(screen.getByLabelText('first outfit')).toHaveValue('new outfit');
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('clears variable selection when switching presets and keeps Escape separate from a committed rename', async () => {
    const calls = mount();
    fireEvent.click(await screen.findByLabelText('选择 first hero'));
    expect(screen.getByRole('toolbar', { name: '已选变量操作' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('当前预设'), { target: { value: 'second' } });
    expect(screen.getByLabelText('second hero')).toHaveValue('second original hero');
    expect(screen.queryByRole('toolbar', { name: '已选变量操作' })).toBeNull();
    expect(localStorage.getItem('mio.workshop.preset.ws')).toBe('second');

    const more = screen.getByRole('button', { name: '预设更多操作' });
    await userEvent.click(more);
    await userEvent.click(screen.getByRole('menuitem', { name: '重命名' }));
    const nameInput = await screen.findByLabelText('预设名称');
    await waitFor(() => expect(nameInput).toHaveFocus());
    fireEvent.change(nameInput, { target: { value: 'discard name' } });
    fireEvent.keyDown(nameInput, { key: 'Escape' });
    expect(screen.getByLabelText('当前预设')).toHaveValue('second');
    expect(more).toHaveFocus();
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);

    await userEvent.click(more);
    await userEvent.click(screen.getByRole('menuitem', { name: '重命名' }));
    const nameInput2 = await screen.findByLabelText('预设名称');
    fireEvent.change(nameInput2, { target: { value: 'Saved name' } });
    fireEvent.keyDown(nameInput2, { key: 'Enter' });
    await waitFor(() => expect(workshop.presets[1].title).toBe('Saved name'));
    expect(more).toHaveFocus();
    expect(workshop.presets[0].title).toBe('first preset');
  });
});
