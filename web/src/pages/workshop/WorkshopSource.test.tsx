import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode, Series } from '../../api/types';
import { keys } from '../../api/keys';
import { workshopKey } from '../../api/workshop';
import { confirm } from '../../components/confirm';
import { useToasts } from '../../components/toast';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import { configProfile } from '../../test/configuration';
import { blankBinding } from './bindingRules';
import PresetsTab from './PresetsTab';
import { StoryBody, StoryIndex, StoryTab } from './WorkshopPage';
import { KitSourceSelect } from './workshopSource';

vi.mock('../../components/confirm', () => ({
  confirm: vi.fn().mockResolvedValue(false),
  promptText: vi.fn().mockResolvedValue(null),
}));

const preset = (id: string, value: string) => ({
  id,
  title: `${id} preset`,
  groups: [],
  bindings: [],
  entries: [
    { id: `${id}_entry`, key: 'hero', label: 'Hero prompt', value, hint: '', group_id: null },
  ],
});
let workshop: Series;
let kit: Series;
let board: Episode;

beforeEach(() => {
  localStorage.clear();
  vi.mocked(confirm).mockReset().mockResolvedValue(false);
  workshop = {
    ...structuredClone(series),
    id: 'ws',
    kind: 'workshop',
    title: 'My library',
    presets: [preset('local', 'local hero')],
  };
  kit = {
    ...structuredClone(series),
    id: 'kit',
    kind: 'kit',
    title: 'Rain kit',
    variables: { setting: 'kit setting' },
    presets: [preset('imported', 'kit hero')],
  };
  board = {
    ...structuredClone(episode),
    id: 'kit_board',
    series_id: 'kit',
    title: 'Kit story',
    base_prompt: 'kit base',
    synopsis: 'kit synopsis',
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const routes = (extra: Record<string, unknown> = {}) => ({
  'GET /api/workshop': () => workshop,
  'GET /api/creation-kits': () => [kit],
  'GET /api/series/kit': () => kit,
  'GET /api/series': [],
  'GET /api/profiles': [],
  'GET /api/series/ws/episodes': { items: [], total: 0 },
  'GET /api/series/kit/episodes': () => ({
    items: [{ id: board.id, title: board.title, panel_count: board.panels.length }],
    total: 1,
  }),
  'GET /api/episodes/kit_board': () => board,
  'PATCH /api/series/kit': (body: unknown) => {
    kit = { ...kit, ...(body as object) };
    return kit;
  },
  'PATCH /api/episodes/kit_board': (body: unknown) => {
    if (
      'revision' in (body as object) &&
      (body as { revision?: number | null }).revision !== board.revision
    )
      return new Response(JSON.stringify({ detail: 'revision conflict' }), { status: 409 });
    board = { ...board, ...(body as object), revision: board.revision + 1 };
    return board;
  },
  'PATCH /api/episodes/kit_board/panels/p0': (body: unknown) => {
    if (
      'revision' in (body as object) &&
      (body as { revision?: number | null }).revision !== board.revision
    )
      return new Response(JSON.stringify({ detail: 'revision conflict' }), { status: 409 });
    board = {
      ...board,
      revision: board.revision + 1,
      panels: board.panels.map((p) =>
        p.id === 'p0' ? { ...p, ...(body as { changes: object }).changes } : p,
      ),
    };
    return board;
  },
  ...extra,
});

function mount(path = '/workshop/presets?kit=kit') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(workshopKey, workshop);
  const router = createMemoryRouter(
    [
      { path: '/workshop/presets', element: <PresetsTab /> },
      { path: '/workshop/story', element: <StoryIndex /> },
      {
        path: '/workshop/story/:episodeId',
        element: <StoryTab />,
        children: [{ index: true, element: <StoryBody /> }],
      },
      { path: '/workshop/assembly', element: <p>Assembly</p> },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, qc };
}

it('keeps workshop navigation available while the storyboard directory loads', async () => {
  let resolve!: () => void;
  const pending = new Promise<void>((done) => {
    resolve = done;
  });
  mockFetch(
    routes({
      'GET /api/series/kit/episodes': async () => {
        await pending;
        return { items: [{ id: board.id, title: board.title }], total: 1 };
      },
    }),
  );
  const { router } = mount('/workshop/story?kit=kit');
  const tab = await screen.findByRole('button', { name: '分镜工坊' });
  expect(tab).toHaveAttribute('aria-current', 'page');
  await userEvent.click(screen.getByRole('button', { name: '预设工坊' }));
  await screen.findByDisplayValue('kit hero');
  await act(async () => resolve());
  expect(router.state.location.pathname).toBe('/workshop/presets');
  expect(router.state.location.search).toBe('?kit=kit');
});

it('keeps namesakes distinct across source reordering and leaves other kit titles untouched', () => {
  const copy = { ...kit, id: 'kit_b', created_at: '2026-09-01T10:00:19' };
  const earlier = { ...kit, id: 'earlier', created_at: '2026-08-30T12:34:56' };
  const unique = { ...kit, id: 'other', title: 'Winter morning' };
  const clash = { ...kit, id: 'like_ws', title: '我的工坊' };
  const picker = (kits: Series[]) => (
    <KitSourceSelect
      kits={kits}
      value={copy.id}
      loading={false}
      disabled={false}
      onChange={vi.fn()}
    />
  );
  const view = render(picker([copy, unique, kit, earlier, clash]));
  const label = (id: string) => view.container.querySelector(`option[value="${id}"]`)!.textContent!;
  expect(label(kit.id)).toMatch(/^#1 · .*10:00.*Rain kit$/);
  expect(label(copy.id)).toMatch(/^#2 · .*10:00.*Rain kit$/);
  expect(label(earlier.id)).toMatch(/12:34.*Rain kit$/);
  expect(label(unique.id)).toBe(unique.title);
  expect(label(clash.id)).not.toBe(label(''));
  const selected = label(copy.id);
  view.rerender(picker([earlier, { ...kit, updated_at: '2026-12-28T10:00:00' }, copy]));
  expect(label(copy.id)).toBe(selected);
  expect(screen.getByRole('combobox')).toHaveValue(copy.id);
  expect(screen.getByRole('combobox')).toHaveAttribute('title', selected);
  view.rerender(picker([copy]));
  expect(label(copy.id)).toBe(copy.title);
});

it.each(['renamed', 'replaced', 'unrelated'])(
  'uses the inline editor from the preset context menu and checks the target after a %s refresh',
  async (change) => {
    const calls = mockFetch(routes());
    const { qc } = mount();
    await screen.findByLabelText('Hero prompt');
    fireEvent.contextMenu(document.querySelector('.assembly-workshop')!);
    fireEvent.click(await screen.findByText('重命名…'));
    const input = await screen.findByLabelText('预设名称');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'Local title' } });
    const refreshed = structuredClone(kit);
    refreshed.presets[0].entries[0].value = 'Fresh value';
    if (change === 'renamed') refreshed.presets[0].title = 'Remote title';
    if (change === 'replaced') refreshed.presets = [preset('replacement', 'Fresh value')];
    act(() => {
      qc.setQueryData(keys.series('kit'), refreshed);
    });
    await screen.findByDisplayValue('Fresh value');
    if (change !== 'replaced') fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByLabelText('预设名称')).not.toBeInTheDocument());
    if (change === 'unrelated') {
      await waitFor(() => expect(kit.presets[0].title).toBe('Local title'));
      expect(kit.presets[0].entries[0].value).toBe('Fresh value');
    } else {
      expect(screen.getByRole('option', { name: refreshed.presets[0].title })).toBeInTheDocument();
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    }
  },
);

describe('preset bindings during library refresh', () => {
  const original = { ...blankBinding(), node_id: '12', value: 'original' };
  const added = { ...blankBinding(), node_id: '24', value: 'other' };
  beforeEach(() => {
    kit.presets[0].bindings = [original];
  });

  it.each(['edit', 'delete'])(
    'follows the original row after an insertion during %s',
    async (action) => {
      const calls = mockFetch(routes());
      const { qc } = mount();
      let finish!: (ok: boolean) => void;
      vi.mocked(confirm).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      const name = action === 'edit' ? '编辑绑定 12 · lora_name' : '删除绑定 12 · lora_name';
      fireEvent.click(await screen.findByRole('button', { name }));
      if (action === 'edit')
        fireEvent.change(screen.getByLabelText('值'), { target: { value: 'local' } });

      const refreshed = structuredClone(kit);
      refreshed.presets[0].bindings.unshift(added);
      act(() => {
        qc.setQueryData(keys.series('kit'), refreshed);
      });
      await screen.findByText('24 · lora_name');
      if (action === 'edit') fireEvent.click(screen.getByRole('button', { name: '保存绑定' }));
      else await act(async () => finish(true));
      await waitFor(() =>
        expect(kit.presets[0].bindings).toEqual(
          action === 'edit' ? [added, { ...original, value: 'local' }] : [added],
        ),
      );
      expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
        { expected_presets: refreshed.presets, presets: kit.presets },
      ]);
    },
  );

  it.each(['changed', 'removed', 'replaced', 'empty'])(
    'keeps input available for copying and blocks stale writes when the target is %s',
    async (change) => {
      const calls = mockFetch(routes());
      const { qc } = mount();
      const name = change === 'replaced' ? '添加节点绑定' : '编辑绑定 12 · lora_name';
      fireEvent.click(await screen.findByRole('button', { name }));
      if (change === 'replaced')
        fireEvent.change(screen.getByLabelText('节点 ID'), { target: { value: '42' } });
      fireEvent.change(screen.getByLabelText('值'), { target: { value: 'my draft' } });
      const refreshed = structuredClone(kit);
      if (change === 'changed') refreshed.presets[0].bindings[0].value = 'changed remotely';
      else if (change === 'removed') refreshed.presets[0].bindings = [];
      else if (change === 'replaced') refreshed.presets = [preset('other', 'another hero')];
      else refreshed.presets = [];
      act(() => {
        qc.setQueryData(keys.series('kit'), refreshed);
      });
      expect(await screen.findByRole('alert')).toHaveTextContent('请复制需要保留的内容');
      expect(screen.getByLabelText('值')).toHaveValue('my draft');
      expect(screen.getByRole('button', { name: '保存绑定' })).toBeDisabled();
      fireEvent.submit(screen.getByLabelText('值').closest('form')!);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    },
  );

  it('does not delete a remotely changed binding after confirmation', async () => {
    const calls = mockFetch(routes());
    const { qc } = mount();
    let finish!: (ok: boolean) => void;
    vi.mocked(confirm).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    fireEvent.click(await screen.findByRole('button', { name: '删除绑定 12 · lora_name' }));
    const refreshed = structuredClone(kit);
    refreshed.presets[0].bindings[0].value = 'remote';
    act(() => {
      qc.setQueryData(keys.series('kit'), refreshed);
    });
    await screen.findByText(/固定值 → remote/);
    await act(async () => finish(true));
    expect(screen.getByText(/固定值 → remote/)).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  });
});

describe('workshop creation-kit sources', () => {
  it.each(['workshop', 'kit'])(
    'retains an unsaved %s preset through a failed refresh and a manual retry',
    async (kind) => {
      const source = kind === 'kit' ? kit : workshop;
      const key = kind === 'kit' ? keys.series('kit') : workshopKey;
      const readUrl = kind === 'kit' ? '/api/series/kit' : '/api/workshop';
      let offline = false;
      const unavailable = () => Response.json({ detail: 'temporary outage' }, { status: 503 });
      const calls = mockFetch(
        routes({
          [`GET ${readUrl}`]: () => (offline ? unavailable() : source),
          [`PATCH /api/series/${source.id}`]: (body: unknown) =>
            offline ? unavailable() : { ...source, ...(body as object) },
        }),
      );
      const { qc } = mount(kind === 'kit' ? '/workshop/presets?kit=kit' : '/workshop/presets');
      const field = await screen.findByLabelText('Hero prompt');
      const writes = () => calls.filter((call) => call.method === 'PATCH');
      offline = true;
      fireEvent.change(field, { target: { value: 'Local hero draft' } });
      await screen.findByRole('button', { name: '保存' }, { timeout: 3000 });

      await act(() => qc.refetchQueries({ queryKey: key, exact: true }));
      const retry = await screen.findByRole('button', { name: '重试' });
      expect(screen.getByLabelText('Hero prompt')).toBe(field);
      expect(field).toHaveValue('Local hero draft');
      expect(writes()).toHaveLength(1);

      offline = false;
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByRole('button', { name: '重试' })).toBeNull());
      expect(field).toHaveValue('Local hero draft');
      fireEvent.click(screen.getByRole('button', { name: '保存' }));
      await screen.findByText('已保存');
      expect(writes()).toHaveLength(2);
      expect(writes()[1].url).toBe(`/api/series/${source.id}`);
      expect(writes()[1].body).toMatchObject({
        expected_presets: source.presets,
        presets: [{ entries: [{ value: 'Local hero draft' }] }],
      });
    },
  );

  it('offers all kit storyboards and retains the one opened beyond the first page', async () => {
    let page = 0;
    const calls = mockFetch(
      routes({
        'GET /api/series/kit/episodes': () => ({
          items: page++ ? [board] : [{ id: 'early', title: 'Earlier', panel_count: 2 }],
          total: 2,
        }),
      }),
    );
    mount('/workshop/story/kit_board?kit=kit');
    await screen.findByRole('option', { name: /Earlier/ });
    const select = document.getElementById('workshop-story-select')!;
    expect(select).toHaveValue('kit_board');
    expect(select.querySelectorAll('option')).toHaveLength(2);
    expect(calls.some((call) => call.url.includes('offset=1'))).toBe(true);
  });

  it('keeps library transfer actions together and opens export for the current storyboard', async () => {
    mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '分镜库' }));
    expect(screen.getByRole('menuitem', { name: '导入分镜 JSON' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '导入创作套装' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: '导出…' }));
    expect(await screen.findByRole('dialog', { name: '导出分镜' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Kit story/ })).toBeChecked();
  });

  it('opens and saves a storyboard when browser preferences cannot be read or written', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    fireEvent.change(document.getElementById('workshop-outline')!, {
      target: { value: 'saved despite disabled browser storage' },
    });
    fireEvent.blur(document.getElementById('workshop-outline')!);
    await waitFor(() => expect(board.synopsis).toBe('saved despite disabled browser storage'));
    expect(screen.getByRole('textbox', { name: '分幕名称' })).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('keeps a migrated base prompt saved even when removing its browser copy fails', async () => {
    board.base_prompt = '';
    localStorage.setItem('mio.basePrompt.kit_board', 'remembered prompt');
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('Storage is disabled', 'SecurityError');
    });
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    await waitFor(() => expect(board.base_prompt).toBe('remembered prompt'));
    expect(document.getElementById('workshop-base-prompt')).toHaveValue('remembered prompt');
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('cancels a storyboard rename with Escape and returns focus without saving', async () => {
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    const trigger = await screen.findByRole('button', { name: '重命名' });
    fireEvent.click(trigger);
    const editor = screen.getByRole('textbox', { name: '分镜名称' });
    expect(editor).toHaveFocus();
    fireEvent.change(editor, { target: { value: 'Unsaved story title' } });
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: '分镜名称' })).toBeNull();
    expect(trigger).toHaveFocus();
    expect(board.title).toBe('Kit story');
    expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
  });

  it('keeps the name open while focus moves to Done and commits just once on double click', async () => {
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    await userEvent.click(await screen.findByRole('button', { name: '重命名' }));
    const title = screen.getByRole('textbox', { name: '分镜名称' });
    fireEvent.change(title, { target: { value: '  夜航  ' } });
    const done = screen.getByRole('button', { name: '完成' });
    await userEvent.tab();
    expect(done).toHaveFocus();
    expect(title).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    await userEvent.dblClick(done);
    await waitFor(() => expect(title).not.toBeInTheDocument());
    expect(board.title).toBe('夜航');
    expect(screen.getByRole('button', { name: '重命名' })).toHaveFocus();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('explains a blank name in place, respects composition, and cancels without writing', async () => {
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    fireEvent.click(await screen.findByRole('button', { name: '重命名' }));
    const title = screen.getByRole('textbox', { name: '分镜名称' });
    fireEvent.change(title, { target: { value: '  ' } });
    fireEvent.keyDown(title, { key: 'Enter', isComposing: true });
    expect(title).not.toHaveAttribute('aria-invalid');
    await userEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(title).toHaveFocus();
    expect(title).toHaveAccessibleDescription('名称不能为空。');
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(title).not.toBeInTheDocument();
    expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
  });

  it('opens the linked frame ahead of the remembered one and still allows changing frames', async () => {
    const key = 'mio.workshop.frame.kit_board';
    localStorage.setItem(key, JSON.stringify({ episodeId: board.id, panelId: 'p0', index: 0 }));
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?frame=p1&kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p1');
    expect(JSON.parse(localStorage.getItem(key)!).index).toBe(1);
    fireEvent.click(document.querySelector('[data-selection-id="p0"]')!);
    await waitFor(() =>
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0'),
    );
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('falls back to the remembered frame when the linked one was removed', async () => {
    localStorage.setItem(
      'mio.workshop.frame.kit_board',
      JSON.stringify({ episodeId: board.id, panelId: 'p1', index: 1 }),
    );
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit&frame=removed');
    await screen.findByDisplayValue('kit synopsis');
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p1');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('remembers a storyboard frame by ID across visits without storing its text', async () => {
    const calls = mockFetch(routes());
    const { router } = mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    fireEvent.click(document.querySelector('[data-selection-id="p1"]')!);
    await waitFor(() =>
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p1'),
    );
    const key = 'mio.workshop.frame.kit_board';
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      episodeId: board.id,
      panelId: 'p1',
      index: 1,
    });
    await act(() => router.navigate('/workshop/assembly'));
    board.panels[0].order = 1;
    board.panels[1].order = 0;
    await act(() => router.navigate('/workshop/story/kit_board?kit=kit'));
    await waitFor(() =>
      expect(document.querySelector('[data-selection-id="p1"]')).toHaveAttribute(
        'aria-current',
        'true',
      ),
    );
    await waitFor(() => expect(JSON.parse(localStorage.getItem(key)!).index).toBe(0));
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it.each([
    ['{invalid', 'p0'],
    [JSON.stringify({ episodeId: 'other', panelId: 'p1', index: 1 }), 'p0'],
    [JSON.stringify({ episodeId: 'kit_board', panelId: 'removed', index: 15 }), 'p1'],
  ])('safely resolves a missing or unrelated frame preference %s', async (saved, current) => {
    localStorage.setItem('mio.workshop.frame.kit_board', saved);
    mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', current);
  });

  it('reviews a focused negative prompt in one click and saves only that change', async () => {
    const user = userEvent.setup();
    board.panels[0].overrides.raw_prompt = 'harbour';
    const calls = mockFetch(
      routes({
        'PATCH /api/episodes/kit_board/draft': (body: unknown) => {
          const { changes } = body as { changes: { overrides: { raw_negative: string } } };
          board.panels[0].overrides.raw_negative = changes.overrides.raw_negative;
          board.revision++;
          return board;
        },
      }),
    );
    mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    const field = document.getElementById('workshop-frame-negative')!;
    // The other tab saves a new name and moves on to another frame.
    board.panels[0].description = '灯塔的来信';
    board.revision++;
    localStorage.setItem(
      'mio.workshop.frame.kit_board',
      JSON.stringify({ episodeId: board.id, panelId: 'p1', index: 1 }),
    );
    field.focus();
    fireEvent.change(field, { target: { value: 'black clouds' } });
    const open = await screen.findByRole('button', { name: '核对草稿' }, { timeout: 3000 });
    expect(field).toHaveFocus();
    expect(useToasts.getState().items.at(-1)?.text).toBe('本话已有新版本');
    await user.click(open);
    expect(await screen.findByRole('radio', { name: '负向提示词 · 我的草稿' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '负向提示词 · 最新稿' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(field).toHaveValue('black clouds');
    await waitFor(() => expect(open).toHaveFocus());
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '核对草稿' }));
    await screen.findByRole('radio', { name: '负向提示词 · 我的草稿' });
    fireEvent.click(screen.getByRole('button', { name: '保存所选内容' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('textbox', { name: '分幕名称' })).toHaveValue('灯塔的来信');
    await waitFor(() => expect(screen.getByRole('textbox', { name: '分幕名称' })).toHaveFocus());
    expect(document.getElementById('workshop-frame-negative')).toHaveValue('black clouds');
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
      expect.objectContaining({ revision: 3 }),
      { revision: 4, panel_id: 'p0', changes: { overrides: { raw_negative: 'black clouds' } } },
    ]);
    await user.click(screen.getByRole('button', { name: '预设工坊' }));
    await screen.findByDisplayValue('kit hero');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('keeps the review action available when the synopsis loses focus', async () => {
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    const outline = await screen.findByDisplayValue('kit synopsis');
    fireEvent.click(outline.closest('details')!.querySelector('summary')!);
    board.synopsis = 'remote outline';
    board.revision++;
    outline.focus();
    fireEvent.change(outline, { target: { value: 'my outline' } });
    fireEvent.keyDown(outline, { key: 's', ctrlKey: true });
    await userEvent.click(await screen.findByRole('button', { name: '核对草稿' }));
    expect(await screen.findByRole('radio', { name: '梗概 · 我的草稿' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: '保存所选内容' })).toBeDisabled();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('protects a conflicted frame on workshop navigation until discard is confirmed', async () => {
    const user = userEvent.setup();
    const calls = mockFetch(routes());
    const { router } = mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    const field = document.getElementById('workshop-frame-negative')!;
    board.panels[0].description = '灯火 · 清晨';
    board.revision++;
    field.focus();
    fireEvent.change(field, { target: { value: 'sea breeze' } });
    fireEvent.keyDown(field, { key: 's', ctrlKey: true });
    await screen.findByRole('button', { name: '核对草稿' });
    const presets = screen.getByRole('button', { name: '预设工坊' });
    await user.click(presets);
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(router.state.location.pathname).toBe('/workshop/story/kit_board');
    expect(field).toHaveValue('sea breeze');
    expect(screen.getByRole('button', { name: '核对草稿' })).toBeInTheDocument();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await user.click(presets);
    await screen.findByDisplayValue('kit hero');
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(board.panels[0].description).toBe('灯火 · 清晨');
    expect(board.panels[0].overrides.negative_prompt).toBe('');
    for (const call of calls.filter((c) => c.method === 'PATCH')) {
      expect(call.body).toMatchObject({ revision: 3 });
    }
  });

  it('waits for a frame save on workshop navigation without asking to discard', async () => {
    let finish!: () => void;
    const saving = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const calls = mockFetch(
      routes({
        'PATCH /api/episodes/kit_board/panels/p0': async () => {
          await saving;
          board.panels[0].description = 'saved before leaving';
          board.revision++;
          return board;
        },
      }),
    );
    const { router } = mount('/workshop/story/kit_board?kit=kit');
    const field = await screen.findByRole('textbox', { name: '分幕名称' });
    field.focus();
    fireEvent.change(field, { target: { value: 'saved before leaving' } });
    await userEvent.click(screen.getByRole('button', { name: '预设工坊' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(router.state.location.pathname).toBe('/workshop/story/kit_board');
    await act(async () => finish());
    await screen.findByDisplayValue('kit hero');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('keeps the edited frame through a draft review when browser storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    mockFetch(
      routes({
        'PATCH /api/episodes/kit_board/panels/p1': () =>
          new Response(JSON.stringify({ detail: 'revision conflict' }), { status: 409 }),
      }),
    );
    mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    fireEvent.click(document.querySelector('[data-selection-id="p1"]')!);
    await waitFor(() =>
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p1'),
    );
    const name = screen.getByRole('textbox', { name: '分幕名称' });
    fireEvent.change(name, { target: { value: 'my second frame' } });
    board.panels[1].description = 'latest second frame';
    board.revision++;
    fireEvent.blur(name);
    fireEvent.click(await screen.findByRole('button', { name: '核对草稿' }));
    fireEvent.click(await screen.findByRole('radio', { name: '画面描述 · 最新稿' }));
    fireEvent.click(screen.getByRole('button', { name: '采用最新稿' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('textbox', { name: '分幕名称' })).toHaveValue('latest second frame');
    await waitFor(() => expect(screen.getByRole('textbox', { name: '分幕名称' })).toHaveFocus());
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p1');
  });

  it('renames from the context menu through the same revision guard and keeps a conflicting title', async () => {
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    await screen.findByRole('button', { name: '重命名' });
    fireEvent.contextMenu(document.querySelector('.workshop-asset-head')!);
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名…' }));
    const editor = screen.getByRole('textbox', { name: '分镜名称' });
    expect(editor).toHaveFocus();
    fireEvent.change(editor, { target: { value: 'My title' } });
    const originalRevision = board.revision;
    board = { ...board, title: 'Newer title', revision: originalRevision + 1 };
    fireEvent.keyDown(editor, { key: 'Enter' });
    const review = await screen.findByRole('button', { name: '核对草稿' });
    expect(board.title).toBe('Newer title');
    expect(editor).toHaveValue('My title');
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
      { title: 'My title', revision: originalRevision },
    ]);
    fireEvent.click(review);
    fireEvent.click(await screen.findByRole('radio', { name: '标题 · 最新稿' }));
    fireEvent.click(screen.getByRole('button', { name: '采用最新稿' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.getElementById('workshop-story-select')).toHaveAttribute(
      'title',
      'Newer title',
    );
    await waitFor(() => expect(document.getElementById('workshop-story-select')).toHaveFocus());
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('saves pending title, synopsis and frame in order from the workshop shortcut', async () => {
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    fireEvent.click(await screen.findByRole('button', { name: '重命名' }));
    const title = screen.getByRole('textbox', { name: '分镜名称' });
    const outline = document.getElementById('workshop-outline')!;
    const frame = screen.getByRole('textbox', { name: '分幕名称' });
    const originalRevision = board.revision;
    fireEvent.change(title, { target: { value: 'Renamed' } });
    fireEvent.change(outline, { target: { value: 'New outline' } });
    fireEvent.change(frame, { target: { value: 'New frame' } });
    expect(fireEvent.keyDown(outline, { key: 's', ctrlKey: true, isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(outline, { key: 's', metaKey: true })).toBe(false);
    await waitFor(() => expect(board.panels[0].description).toBe('New frame'));
    expect(board.title).toBe('Renamed');
    expect(board.synopsis).toBe('New outline');
    expect(
      calls
        .filter((c) => c.method === 'PATCH')
        .map((c) => (c.body as { revision: number }).revision),
    ).toEqual([originalRevision, originalRevision + 1, originalRevision + 2]);
  });

  it('saves an inline title through Ctrl+S without moving focus or closing the field', async () => {
    const calls = mockFetch(routes());
    mount('/workshop/story/kit_board?kit=kit');
    fireEvent.click(await screen.findByRole('button', { name: '重命名' }));
    const title = screen.getByRole('textbox', { name: '分镜名称' });
    fireEvent.change(title, { target: { value: '   ' } });
    expect(fireEvent.keyDown(title, { key: 's', ctrlKey: true })).toBe(false);
    expect(title).toHaveAttribute('aria-invalid', 'true');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    fireEvent.change(title, { target: { value: '间章 · 试拍' } });
    expect(fireEvent.keyDown(title, { key: 's', ctrlKey: true })).toBe(false);
    await waitFor(() => expect(board.title).toBe('间章 · 试拍'));
    expect(title).toHaveFocus();
    expect(title).toBeInTheDocument();
    fireEvent.change(title, { target: { value: '放弃的名字' } });
    fireEvent.keyDown(title, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: '分镜名称' })).not.toBeInTheDocument();
    expect(board.title).toBe('间章 · 试拍');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('retries a failed title save from the page after blur, without taking other shortcuts', async () => {
    let attempts = 0;
    let finishSave!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    mockFetch(
      routes({
        'PATCH /api/episodes/kit_board': async (body: unknown) => {
          if (++attempts === 1)
            return new Response(JSON.stringify({ detail: 'offline' }), { status: 503 });
          await pending;
          board = { ...board, ...(body as object), revision: board.revision + 1 };
          return board;
        },
      }),
    );
    mount('/workshop/story/kit_board?kit=kit');
    fireEvent.click(await screen.findByRole('button', { name: '重命名' }));
    const title = screen.getByRole('textbox', { name: '分镜名称' });
    fireEvent.change(title, { target: { value: '晴朗的一天' } });
    act(() => title.blur());
    await screen.findByText('保存失败（Ctrl+S 重试）');
    expect(document.body).toHaveFocus();
    const save = { key: 's', ctrlKey: true };
    expect(fireEvent.keyDown(document.body, { ...save, isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { ...save, shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(screen.getByRole('searchbox', { name: '搜索分幕…' }), save)).toBe(
      true,
    );
    const modal = document.createElement('dialog');
    modal.open = true;
    document.body.append(modal);
    expect(fireEvent.keyDown(document.body, save)).toBe(true);
    modal.remove();
    expect(attempts).toBe(1);
    expect(fireEvent.keyDown(document.body, save)).toBe(false);
    await waitFor(() => expect(attempts).toBe(2));
    expect(fireEvent.keyDown(document.body, { ...save, repeat: true })).toBe(false);
    expect(fireEvent.keyDown(document.body, save)).toBe(false);
    finishSave();
    await waitFor(() => expect(board.title).toBe('晴朗的一天'));
    await waitFor(() => expect(screen.queryByText('保存失败（Ctrl+S 重试）')).toBeNull());
    expect(fireEvent.keyDown(document.body, save)).toBe(true);
    expect(attempts).toBe(2);
  });

  it('waits for a kit save before switching, preserves the default library and does not reuse the draft', async () => {
    let finish!: () => void;
    const calls = mockFetch(
      routes({
        'PATCH /api/series/kit': async (body: unknown) => {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          kit = { ...kit, ...(body as object) };
          return kit;
        },
      }),
    );
    const { router, qc } = mount();
    const input = await screen.findByLabelText('Hero prompt');
    fireEvent.change(input, { target: { value: 'edited kit hero' } });
    fireEvent.change(screen.getByLabelText('当前资料'), { target: { value: '' } });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(router.state.location.search).toBe('?kit=kit');
    expect(screen.getByLabelText('当前资料')).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(screen.getByLabelText('Hero prompt')).toHaveValue('local hero'));
    expect(qc.getQueryData(workshopKey)).toEqual(workshop);
    expect(qc.getQueryData<Series>(keys.series('kit'))?.presets[0].entries[0].value).toBe(
      'edited kit hero',
    );
    expect(calls.filter((call) => call.method === 'PATCH').map((call) => call.url)).toEqual([
      '/api/series/kit',
    ]);
    fireEvent.change(screen.getByLabelText('当前资料'), { target: { value: 'kit' } });
    await waitFor(() =>
      expect(screen.getByLabelText('Hero prompt')).toHaveValue('edited kit hero'),
    );
  });

  it('keeps a failed preset draft and source rather than falling back to the default workshop', async () => {
    const calls = mockFetch(
      routes({
        'PATCH /api/series/kit': () =>
          new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }),
      }),
    );
    const { router } = mount();
    fireEvent.change(await screen.findByLabelText('Hero prompt'), {
      target: { value: 'keep this' },
    });
    fireEvent.change(screen.getByLabelText('当前资料'), { target: { value: '' } });
    await screen.findByText('保存失败（Ctrl+S 重试）');
    expect(router.state.location.search).toBe('?kit=kit');
    expect(screen.getByLabelText('Hero prompt')).toHaveValue('keep this');
    expect(calls.some((call) => call.url === '/api/workshop')).toBe(false);
  });

  it('retains the kit query when adding a preset and isolates remembered selections by source', async () => {
    const calls = mockFetch(routes());
    const { router } = mount('/workshop/presets?kit=kit&new=1');
    await waitFor(() => expect(kit.presets).toHaveLength(2));
    expect(router.state.location.search).toBe('?kit=kit');
    expect(localStorage.getItem('mio.workshop.preset.kit')).toBe(kit.presets[1].id);
    expect(localStorage.getItem('mio.workshop.preset.ws')).toBeNull();
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('does not treat an unavailable or non-kit series as the default source', async () => {
    const calls = mockFetch(routes({ 'GET /api/series/kit': { ...kit, kind: 'album' } }));
    mount();
    await screen.findByText(/这份套装不存在或已移除，请选择其他资料。/);
    expect(screen.queryByLabelText('Hero prompt')).toBeNull();
    expect(screen.getByLabelText('当前资料')).toHaveValue('kit');
    expect(calls.some((call) => call.url === '/api/workshop' || call.method === 'PATCH')).toBe(
      false,
    );
  });

  it('flushes synopsis and the active frame together before switching source, preserving each target', async () => {
    const calls = mockFetch(routes());
    const { router } = mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    fireEvent.change(document.getElementById('workshop-outline')!, {
      target: { value: 'revised kit outline' },
    });
    fireEvent.change(document.getElementById('workshop-base-prompt')!, {
      target: { value: 'revised kit base' },
    });
    fireEvent.change(document.getElementById('workshop-frame-prompt')!, {
      target: { value: 'kit frame change' },
    });
    fireEvent.change(screen.getByLabelText('当前资料'), { target: { value: '' } });
    await waitFor(() =>
      expect(router.state.location.pathname + router.state.location.search).toBe('/workshop/story'),
    );
    expect(board.synopsis).toBe('revised kit outline');
    expect(board.base_prompt).toBe('revised kit base');
    expect(board.panels[0].overrides.append_prompt).toBe('kit frame change');
    expect(board.panels[0].overrides.raw_prompt).toBeNull();
    expect(calls.filter((call) => call.method === 'PATCH').map((call) => call.url)).toEqual([
      '/api/episodes/kit_board',
      '/api/episodes/kit_board/panels/p0',
    ]);
    expect(
      calls
        .filter((call) => call.method === 'PATCH')
        .map((call) => (call.body as { revision?: number }).revision),
    ).toEqual([board.revision - 2, board.revision - 1]);
  });

  it('blocks a search-only route change when the synopsis save fails, even with a frame editor mounted', async () => {
    mockFetch(
      routes({
        'PATCH /api/episodes/kit_board': () =>
          new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }),
      }),
    );
    const { router } = mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    fireEvent.change(document.getElementById('workshop-outline')!, {
      target: { value: 'keep outline' },
    });
    await act(() => router.navigate('/workshop/story/kit_board?kit=other'));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(router.state.location.search).toBe('?kit=kit');
    expect(document.getElementById('workshop-outline')).toHaveValue('keep outline');
  });

  it('uses the kit for prompt completion and keeps its source when moving to presets or assembly', async () => {
    workshop.variables = { local_only: 'not in the kit' };
    board.panels[0].overrides.raw_prompt = '{hero}, {setting}, {local_only}';
    mockFetch(routes());
    const { router } = mount('/workshop/story/kit_board?kit=kit');
    await screen.findByDisplayValue('kit synopsis');
    expect(document.querySelector('[data-prompt-variable="setting"]')).toHaveAttribute(
      'data-state',
      'defined',
    );
    expect(document.querySelector('[data-prompt-variable="local_only"]')).toHaveAttribute(
      'data-state',
      'unknown',
    );
    fireEvent.click(screen.getByRole('button', { name: '预设工坊' }));
    await screen.findByDisplayValue('kit hero');
    expect(router.state.location.search).toBe('?kit=kit');
    fireEvent.click(screen.getByRole('button', { name: '分镜工坊' }));
    await screen.findByDisplayValue('kit synopsis');
    fireEvent.click(screen.getByRole('button', { name: '创建生成任务' }));
    await screen.findByText('Assembly');
    expect(new URLSearchParams(router.state.location.search).get('kit')).toBe('kit');
    expect(new URLSearchParams(router.state.location.search).get('story')).toBe('kit_board');
  });

  it('submits independent preset preview to the kit API only after saving the current preset', async () => {
    const calls = mockFetch(
      routes({
        'GET /api/profiles': [configProfile],
        'GET /api/workflows': [],
        'GET /api/settings': { image_channels: [] },
        'POST /api/creation-kits/kit/preview-preset': { series, episode },
        'POST /api/workshop/queue/start': {},
      }),
    );
    const { router } = mount();
    fireEvent.change(await screen.findByLabelText('Hero prompt'), {
      target: { value: 'preview hero' },
    });
    fireEvent.click(screen.getByRole('button', { name: '独立试绘' }));
    expect(screen.getByLabelText('画面描述')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('画面描述'), { target: { value: '{hero}' } });
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: `profile:${configProfile.id}` },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '开始生成' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '开始生成' }));
    await waitFor(() => expect(calls.some((call) => call.url.endsWith('/queue/start'))).toBe(true));
    const mutations = calls.filter((call) => call.method !== 'GET');
    expect(mutations.map((call) => call.url)).toEqual([
      '/api/series/kit',
      '/api/creation-kits/kit/preview-preset',
      '/api/workshop/queue/start',
    ]);
    expect(mutations[1].body).toMatchObject({ preset_ids: ['imported'], prompt: '{hero}' });
    await screen.findByText('Assembly');
    expect(router.state.location.search).toBe('?kit=kit');
  });
});
