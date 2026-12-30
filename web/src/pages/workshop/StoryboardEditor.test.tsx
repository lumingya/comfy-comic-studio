import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { configSummary } from '../../test/configuration';
import { workflowLoras } from '../../test/workflowLoras';
import type { Episode } from '../../api/types';
import { confirm } from '../../components/confirm';
import { useToasts } from '../../components/toast';
import StoryboardEditor from './StoryboardEditor';
const toasts = () => useToasts.getState().items.map((i) => i.text);
let ep: Episode;
vi.mock('../../components/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }));
vi.mock('../episode/EpisodePage', () => ({ useEpisodeContext: () => ({ episode: ep, series }) }));
beforeEach(() => {
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
  ep = structuredClone(episode);
  ep.id = 'sb_test';
  for (const panel of ep.panels) panel.overrides.raw_prompt = '';
  vi.mocked(confirm).mockClear();
});
afterEach(() => {
  const measure = HTMLElement.prototype.getBoundingClientRect;
  if (vi.isMockFunction(measure)) measure.mockRestore();
  vi.unstubAllGlobals();
});
const prompt = () => document.getElementById('workshop-frame-prompt') as HTMLTextAreaElement;
const negative = () => document.getElementById('workshop-frame-negative') as HTMLTextAreaElement;
const rows = () => [
  ...document.querySelectorAll<HTMLButtonElement>('.workshop-frames-list [data-selection-id]'),
];
function start(fail = false, routes: Parameters<typeof mockFetch>[0] = {}) {
  const calls = mockFetch({
    'GET /api/workshop': series,
    'PATCH /api/episodes/sb_test/panels/p0': (body: unknown) => {
      if (fail) return new Response(JSON.stringify({ detail: 'offline' }), { status: 503 });
      const changes = (body as { changes: object }).changes;
      ep = {
        ...ep,
        revision: ep.revision + 1,
        panels: ep.panels.map((p) => (p.id === 'p0' ? { ...p, ...changes } : p)),
      };
      return ep;
    },
    ...routes,
  });
  renderWithProviders(<StoryboardEditor />);
  return calls;
}
describe('storyboard editing recovery', () => {
  it('opens the current frame actions by keyboard and returns focus on Escape', async () => {
    start();
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: '第 1 幕 · 更多' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const menu = within(await screen.findByRole('menu'));
    expect(menu.getByRole('menuitem', { name: '分幕前移' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(menu.getByRole('menuitem', { name: '分幕后移' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(menu.getByRole('menuitem', { name: '复制分幕' })).toBeInTheDocument();
    expect(menu.getByRole('menuitem', { name: '删除分幕' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('saves a workflow-specific scene LoRA and can restore task inheritance', async () => {
    ep.panels[0].overrides.slot_overrides = { model: 'manual.safetensors' };
    const calls = start(false, {
      'GET /api/workflows': [configSummary],
      'GET /api/workflows/wf_demo/loras': workflowLoras,
    });
    fireEvent.click(screen.getByText('此幕画面参数'));
    fireEvent.click(screen.getByText('本幕的 LoRA'));
    const workflow = await screen.findByRole('combobox', { name: '覆写适用的工作流' });
    await waitFor(() => expect(workflow).toBeEnabled());
    fireEvent.change(workflow, { target: { value: 'wf_demo' } });
    const toggle = await screen.findByRole('combobox', { name: 'ink.safetensors' });
    expect(toggle).toHaveValue('inherit');
    fireEvent.change(toggle, { target: { value: 'on' } });
    const strength = screen.getByRole('spinbutton', { name: 'ink.safetensors 模型强度' });
    fireEvent.change(strength, { target: { value: '0.8' } });
    fireEvent.change(strength, { target: { value: '0.65' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(ep.panels[0].overrides.slot_overrides).toEqual({
        model: 'manual.safetensors',
        workflow_id: 'wf_demo',
        groups: [
          {
            key: 'group',
            loras: [{ key: 'ink', name: 'ink.safetensors', enabled: true, strength: 0.65 }],
          },
        ],
      }),
    );
    expect(ep.panels[1].overrides.slot_overrides).toEqual({});
    fireEvent.change(toggle, { target: { value: 'inherit' } });
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(ep.panels[0].overrides.slot_overrides).toEqual({ model: 'manual.safetensors' }),
    );
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(2);
  });

  it('keeps the frame list beside the prompt at tablet width and stacks on phones', () => {
    vi.stubGlobal('innerWidth', 768);
    start();
    const editor = document.querySelector('.workshop-editor')!;
    Object.defineProperty(editor, 'clientWidth', { value: 520 });
    fireEvent(window, new Event('resize'));
    expect(editor).not.toHaveAttribute('data-stacked');
    expect(screen.getByRole('separator')).toHaveAttribute('aria-valuenow', '166');
    vi.stubGlobal('innerWidth', 760);
    fireEvent(window, new Event('resize'));
    expect(editor).toHaveAttribute('data-stacked');
    expect(screen.queryByRole('separator')).toBeNull();
  });

  it('resizes the frame list without changing the active frame or saving story content', () => {
    const calls = start();
    const handle = screen.getByRole('separator');
    const before = Number(handle.getAttribute('aria-valuenow'));
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(handle).toHaveAttribute('aria-valuenow', String(before + 10));
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    fireEvent.keyDown(handle, { key: 'Enter' });
  });
  it('saves prompt and negative from one coherent draft instead of overwriting the previous override', async () => {
    const calls = start();
    fireEvent.change(prompt(), { target: { value: 'new prompt' } });
    fireEvent.change(negative(), { target: { value: 'new negative' } });
    fireEvent.blur(negative());
    await waitFor(() => expect(ep.panels[0].overrides.raw_negative).toBe('new negative'));
    expect(ep.panels[0].overrides.raw_prompt).toBe('new prompt');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });
  it('searches and edits the active prompt pair without switching an imported frame to raw mode', async () => {
    ep.panels[0].dialogues = [];
    ep.panels[1].dialogues = [];
    Object.assign(ep.panels[0].overrides, {
      raw_prompt: null,
      raw_negative: 'inactive text',
      append_prompt: 'yellow umbrella',
      negative_prompt: '{fog} far away',
    });
    ep.base_prompt = 'starting template';
    start();
    expect(prompt()).toHaveValue('yellow umbrella');
    expect(negative()).toHaveValue('{fog} far away');
    expect(screen.queryByRole('button', { name: '插入起手模板' })).toBeNull();
    const filter = screen.getByRole('combobox', { name: '筛选分幕' });
    const query = screen.getByRole('searchbox', { name: '搜索分幕…' });
    fireEvent.change(filter, { target: { value: 'empty' } });
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p1']);
    fireEvent.change(filter, { target: { value: 'variables' } });
    fireEvent.change(query, { target: { value: 'far away' } });
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p0']);
    fireEvent.change(query, { target: { value: 'inactive text' } });
    expect(rows()).toHaveLength(0);
    fireEvent.change(prompt(), { target: { value: 'red umbrella' } });
    fireEvent.change(negative(), { target: { value: 'new negative' } });
    fireEvent.blur(negative());
    await waitFor(() =>
      expect(ep.panels[0].overrides).toMatchObject({
        raw_prompt: null,
        raw_negative: 'inactive text',
        append_prompt: 'red umbrella',
        negative_prompt: 'new negative',
      }),
    );
  });
  it('flushes the last keystroke before switching frames', async () => {
    start();
    fireEvent.change(prompt(), { target: { value: 'last keystroke' } });
    fireEvent.click(rows()[1]);
    await waitFor(() =>
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p1'),
    );
    expect(ep.panels[0].overrides.raw_prompt).toBe('last keystroke');
  });
  it('stays on the original frame with its input when saving fails', async () => {
    const calls = start(true);
    fireEvent.change(prompt(), { target: { value: 'keep me' } });
    fireEvent.click(rows()[1]);
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'PATCH').length).toBeGreaterThan(0),
    );
    await screen.findByText(/保存失败/);
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');
    expect(prompt()).toHaveValue('keep me');
  });
  it('reports one failed request on blur and frame switch and retries the retained draft in place', async () => {
    let fail!: (response: Response) => void;
    const request = new Promise<Response>((resolve) => {
      fail = resolve;
    });
    let attempts = 0;
    start(false, {
      'PATCH /api/episodes/sb_test/panels/p0': (body: unknown) => {
        if (++attempts === 1) return request;
        const changes = (body as { changes: object }).changes;
        ep = {
          ...ep,
          revision: ep.revision + 1,
          panels: ep.panels.map((p) => (p.id === 'p0' ? { ...p, ...changes } : p)),
        };
        return ep;
      },
    });
    const user = userEvent.setup();
    prompt().focus();
    fireEvent.change(prompt(), { target: { value: 'still here' } });
    await user.click(rows()[1]);
    await act(async () => {
      fail(new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }));
    });
    const retry = await screen.findByRole('button', { name: '重试' });
    expect(attempts).toBe(1);
    expect(toasts()).toEqual(['offline']);
    expect(prompt()).toHaveValue('still here');
    expect(screen.getByText('保存失败')).toBeInTheDocument();
    await user.click(retry);
    await waitFor(() => expect(toasts()).toEqual([]));
    expect(attempts).toBe(2);
    expect(ep.panels[0].overrides.raw_prompt).toBe('still here');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });
  it('switches with the narrow editor controls, saving first and returning to the current result', async () => {
    ep.panels[0].description = 'Rain';
    ep.panels[1].description = 'Sunset';
    ep.panels.push({
      ...structuredClone(ep.panels[1]),
      id: 'p2',
      order: 2,
      description: 'Rain stops',
    });
    const calls = start();
    document.querySelector('.workshop-editor')?.setAttribute('data-stacked', 'true');
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索分幕…' }), {
      target: { value: 'Rain' },
    });
    expect(screen.getByLabelText('上一幕')).toBeDisabled();
    fireEvent.change(prompt(), { target: { value: 'after the rain' } });
    fireEvent.click(screen.getByLabelText('下一幕，切到第 3 幕'));
    const back = await screen.findByLabelText('第 3 幕，共 3 幕，返回筛选结果');
    expect(back).toHaveFocus();
    expect(screen.getByLabelText('下一幕')).toBeDisabled();
    expect(ep.panels[0].overrides.raw_prompt).toBe('after the rain');
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    fireEvent.click(back);
    expect(rows()[1]).toHaveFocus();
    fireEvent.click(screen.getByLabelText('上一幕，切到第 1 幕'));
    await waitFor(() => expect(prompt()).toHaveValue('after the rain'));
  });
  it('continues in order when the current frame no longer matches the filter', async () => {
    ep.panels = ['Rain one', 'Rain two', 'Sun', 'Rain three', 'Rain four'].map(
      (description, order) => ({
        ...structuredClone(ep.panels[0]),
        id: 'p' + order,
        order,
        description,
      }),
    );
    start();
    fireEvent.click(rows()[2]);
    await screen.findByLabelText('第 3 幕，共 5 幕，返回分幕列表');
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索分幕…' }), {
      target: { value: 'Rain' },
    });
    expect(screen.getByText('正在编辑第 3 幕 · 不在筛选结果中')).toBeInTheDocument();
    expect(screen.getByLabelText('上一幕，切到第 2 幕')).toBeEnabled();
    expect(screen.getByLabelText('下一幕，切到第 4 幕')).toBeEnabled();
    fireEvent.keyDown(prompt(), { key: 'Enter', ctrlKey: true });
    await screen.findByLabelText('第 4 幕，共 5 幕，返回筛选结果');
    expect(prompt()).toHaveFocus();
    expect(screen.queryByText(/不在筛选结果中/)).not.toBeInTheDocument();
  });
  it('reveals the hidden frame without replacing the editor or submitting its draft', () => {
    ep.panels[1].description = '重逢';
    ep.panels[1].overrides.raw_prompt = '{weather}';
    const calls = start();
    const name = screen.getByLabelText('分幕名称');
    const field = prompt();
    const search = screen.getByRole('searchbox', { name: '搜索分幕…' });
    const filter = screen.getByLabelText('筛选分幕');
    expect(screen.queryByText(/不在筛选结果中/)).not.toBeInTheDocument();
    search.focus();
    fireEvent.change(search, { target: { value: '重逢' } });
    fireEvent.change(filter, { target: { value: 'variables' } });
    expect(search).toHaveFocus();
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p1']);
    const title = within(name.closest<HTMLElement>('.workshop-page-title')!);
    const status = '正在编辑第 1 幕 · 不在筛选结果中';
    expect(title.getByRole('status')).toHaveTextContent(status);
    expect(name).toHaveAccessibleDescription(status);
    fireEvent.change(name, { target: { value: '风起的日常' } });
    fireEvent.change(field, { target: { value: 'wind over the sea' } });
    fireEvent.click(title.getByRole('button', { name: '回到当前幕' }));
    expect(search).toHaveValue('');
    expect(filter).toHaveValue('all');
    expect(rows()[0]).toHaveAttribute('aria-current', 'true');
    expect(rows()[0]).toHaveFocus();
    expect(screen.getByLabelText('分幕名称')).toBe(name);
    expect(name).toHaveValue('风起的日常');
    expect(prompt()).toBe(field);
    expect(field).toHaveValue('wind over the sea');
    expect(screen.queryByText(status)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '回到当前幕' })).not.toBeInTheDocument();
    expect(calls.some((call) => call.method !== 'GET')).toBe(false);
  });
  it('keeps typing in a blank frame that leaves the stacked results after saving', async () => {
    ep.panels[0].dialogues = [];
    const filled = structuredClone(ep);
    filled.revision += 1;
    filled.panels[0].overrides.raw_prompt = 'wind';
    mockFetch({
      'GET /api/workshop': series,
      'PATCH /api/episodes/sb_test/panels/p0': () => (ep = filled),
    });
    const { rerender } = renderWithProviders(<StoryboardEditor />);
    document.querySelector('.workshop-editor')?.setAttribute('data-stacked', 'true');
    const filter = screen.getByLabelText('筛选分幕');
    fireEvent.change(filter, { target: { value: 'empty' } });
    expect(rows()).toHaveLength(2);
    expect(screen.queryByText(/不在筛选结果中/)).not.toBeInTheDocument();
    const context = screen.getByText('正在编辑第 1 幕 · 匹配 1 / 2');
    const clear = screen.getByRole('button', { name: '清除筛选' });
    const field = prompt();
    field.focus();
    fireEvent.change(field, { target: { value: 'wind' } });
    fireEvent.keyDown(field, { key: 's', ctrlKey: true });
    await waitFor(() => expect(ep).toBe(filled));
    rerender(<StoryboardEditor />);
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p1']);
    expect(filter).toHaveValue('empty');
    expect(field).toHaveFocus();
    expect(field).toHaveValue('wind');
    expect(context).toHaveTextContent('正在编辑第 1 幕 · 不在筛选结果中');
    expect(screen.getByRole('button', { name: '回到当前幕' })).toBe(clear);
    expect(screen.getByLabelText('下一幕，切到第 2 幕')).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '回到当前幕' }));
    expect(rows()[0]).toHaveFocus();
    expect(screen.getByLabelText('第 1 幕，共 2 幕，返回分幕列表')).toBeInTheDocument();
    expect(prompt()).toBe(field);
  });
  it('keeps unsaved text on a failed step and releases navigation for another attempt', async () => {
    const calls = start(true);
    fireEvent.change(prompt(), { target: { value: 'draft' } });
    fireEvent.click(screen.getByLabelText('下一幕，切到第 2 幕'));
    await screen.findByText(/保存失败/);
    expect(prompt()).toHaveValue('draft');
    fireEvent.click(screen.getByLabelText('下一幕，切到第 2 幕'));
    await waitFor(() => expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(2));
    expect(prompt()).toHaveValue('draft');
  });
  it('filters visible frame rows without losing frames or changing the open editor', () => {
    ep.panels[0].description = 'Doorway';
    ep.panels[0].overrides.raw_prompt = '{character} waits';
    ep.panels[1].dialogues = [];
    ep.panels[1].overrides.raw_prompt = '';
    start();

    fireEvent.change(screen.getByRole('combobox', { name: '筛选分幕' }), {
      target: { value: 'empty' },
    });
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p1']);
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');

    fireEvent.change(screen.getByRole('combobox', { name: '筛选分幕' }), {
      target: { value: 'variables' },
    });
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p0']);
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索分幕…' }), {
      target: { value: 'doorway' },
    });
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p0']);

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索分幕…' }), {
      target: { value: 'no match' },
    });
    expect(screen.getByText('没有符合条件的分幕。')).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('button', { name: /^移动第/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索分幕…' }), {
      target: { value: '' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: '筛选分幕' }), {
      target: { value: 'all' },
    });
    expect(rows()).toHaveLength(2);
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');
  });
  it('keeps search keystrokes in search and advances within the visible frame list from the prompt', async () => {
    ep.panels[0].description = 'Street in rain';
    ep.panels[1].description = 'Inside';
    ep.panels.push({
      ...structuredClone(ep.panels[1]),
      id: 'p2',
      order: 2,
      description: 'Rain stops',
    });
    start();
    const search = screen.getByRole('searchbox', { name: '搜索分幕…' });
    search.focus();
    fireEvent.change(search, { target: { value: 'rain' } });
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p0', 'p2']);
    fireEvent.keyDown(search, { key: 'Enter', ctrlKey: true });
    expect(search).toHaveFocus();
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');

    prompt().focus();
    fireEvent.keyDown(prompt(), { key: 'Enter', ctrlKey: true });
    await waitFor(() =>
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p2'),
    );
    expect(prompt()).toHaveFocus();
  });
  it('counts and finds dialogue-only names across the whole story, including other speakers', async () => {
    const [speech] = ep.panels[0].dialogues;
    ep.panels[1].dialogues = [
      { ...speech, text: '{灯塔守望人 }，{灯塔守望人}，你可听见？' },
      { ...speech, kind: 'narration', text: '{{灯塔守望人}}' },
    ];
    start();
    const search = screen.getByRole('searchbox', { name: '搜索分幕…' });
    const filter = screen.getByLabelText('筛选分幕');
    fireEvent.change(search, { target: { value: '你可听见' } });
    fireEvent.change(filter, { target: { value: 'variables' } });
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p1']);
    fireEvent.change(filter, { target: { value: 'all' } });
    fireEvent.change(search, { target: { value: '' } });
    const field = screen.getByRole('textbox', { name: '台词 / 旁白' });
    field.focus();
    fireEvent.change(field, { target: { value: '回答我，{灯塔' } });
    const menu = await screen.findByRole('listbox', { name: '变量补全' });
    expect(menu).toHaveTextContent('{灯塔守望人}');
    expect(menu).toHaveTextContent('本故事已使用 2 次');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(field).toHaveValue('回答我，{灯塔守望人}');
    fireEvent.blur(field);
    await waitFor(() => expect(ep.panels[0].dialogues[0].text).toBe('回答我，{灯塔守望人}'));
    expect(ep.panels[1].dialogues[0].text).toContain('{灯塔守望人 }');
  });

  it('edits the caption it displays rather than creating a second, contradictory line', async () => {
    start();
    expect(screen.queryByLabelText('切换本幕台词或旁白')).toBeNull();
    const text = document.getElementById('workshop-frame-caption')!;
    fireEvent.change(text, { target: { value: 'new dialogue' } });
    fireEvent.blur(text);
    await waitFor(() => expect(ep.panels[0].dialogues[0].text).toBe('new dialogue'));
    expect(ep.panels[0].dialogues).toHaveLength(1);
    expect(ep.panels[0].dialogues[0].kind).toBe('speech');
  });
  it('reveals the matching line and keeps editing it after the matching text is replaced', async () => {
    const [speech] = ep.panels[0].dialogues;
    const narration = { ...speech, kind: 'narration' as const, speaker_id: null, text: 'Fog' };
    const thought = { ...speech, kind: 'thought' as const, bridge: true, text: 'Before low TIDE' };
    ep.panels[0].dialogues = [speech, narration, thought];
    const calls = start();
    const line = screen.getByLabelText('切换本幕台词或旁白');
    const field = screen.getByRole('textbox', { name: '台词 / 旁白' });
    expect(field).toHaveValue('Fog');
    expect(line).toHaveValue('1');
    expect(line).toHaveTextContent('3 / 3 · 心声 · 林夏 · 跨格 · Before low TIDE');
    fireEvent.change(line, { target: { value: '0' } });
    expect(field).toHaveValue(speech.text);
    const search = screen.getByRole('searchbox', { name: '搜索分幕…' });
    fireEvent.change(search, { target: { value: ' tide ' } });
    expect(field).toHaveValue(thought.text);
    expect(line).toHaveValue('2');
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
    fireEvent.change(field, { target: { value: 'Meet' } });
    expect(field).toHaveValue('Meet');
    fireEvent.change(field, { target: { value: 'Meet at dawn' } });
    fireEvent.blur(field);
    await waitFor(() =>
      expect(ep.panels[0].dialogues).toEqual([
        speech,
        narration,
        { ...thought, text: 'Meet at dawn' },
      ]),
    );
    expect(field).toHaveValue('Meet at dawn');
    fireEvent.change(search, { target: { value: '欢迎' } });
    expect(field).toHaveValue(speech.text);
    expect(line).toHaveValue('0');
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('clears and retypes a selected non-default line without changing its neighbours', async () => {
    const [speech] = ep.panels[0].dialogues;
    const middle = { ...speech, kind: 'thought' as const, bridge: true, text: 'Wait' };
    const end = { ...speech, kind: 'sfx' as const, speaker_id: null, text: 'Clink' };
    ep.panels[0].dialogues = [speech, middle, end];
    start();
    const line = screen.getByLabelText('切换本幕台词或旁白');
    const field = screen.getByRole('textbox', { name: '台词 / 旁白' });
    fireEvent.change(line, { target: { value: '1' } });
    field.focus();
    fireEvent.change(field, { target: { value: '' } });
    await waitFor(() => expect(ep.panels[0].dialogues).toEqual([speech, end]), { timeout: 3000 });
    expect(field).toHaveValue('');
    expect(line).toHaveValue('1');
    fireEvent.change(field, { target: { value: 'Again' } });
    fireEvent.blur(field);
    await waitFor(() =>
      expect(ep.panels[0].dialogues).toEqual([speech, { ...middle, text: 'Again' }, end]),
    );
    fireEvent.change(line, { target: { value: '2' } });
    expect(field).toHaveValue('Clink');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    await waitFor(() =>
      expect(ep.panels[0].dialogues).toEqual([speech, { ...middle, text: 'Again' }]),
    );
    expect(field).toHaveValue(speech.text);
    expect(line).toHaveValue('0');
  });

  it('keeps a cleared narration separate from speech across autosave and frame changes', async () => {
    const [speech] = ep.panels[0].dialogues;
    const narration = { kind: 'narration' as const, bridge: true, speaker_id: null, text: 'Rain' };
    ep.panels[0].dialogues = [speech, narration];
    const calls = start();
    const caption = () => document.getElementById('workshop-frame-caption')!;
    const field = caption();
    field.focus();
    expect(field).toHaveValue('Rain');
    fireEvent.change(field, { target: { value: '' } });
    expect(field).toHaveValue('');
    await waitFor(() => expect(ep.panels[0].dialogues).toEqual([speech]), { timeout: 3000 });
    expect(field).toHaveFocus();
    expect(field).toHaveValue('');
    fireEvent.change(field, { target: { value: 'The rain stopped.' } });
    fireEvent.blur(field);
    await waitFor(() =>
      expect(ep.panels[0].dialogues).toEqual([speech, { ...narration, text: 'The rain stopped.' }]),
    );
    fireEvent.click(rows()[1]);
    await waitFor(() => expect(caption()).not.toBe(field));
    fireEvent.click(rows()[0]);
    await waitFor(() => expect(caption()).toHaveValue('The rain stopped.'));
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(2);
  });

  it('keeps the speaker and bridge when retyping from an empty speech field', async () => {
    const speech = { ...ep.panels[0].dialogues[0], bridge: true };
    ep.panels[0].dialogues = [speech];
    start();
    const field = document.getElementById('workshop-frame-caption')!;
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.change(field, { target: { value: ' ' } });
    expect(field).toHaveValue(' ');
    fireEvent.change(field, { target: { value: 'Come in!' } });
    fireEvent.blur(field);
    await waitFor(() => expect(ep.panels[0].dialogues).toEqual([{ ...speech, text: 'Come in!' }]));
  });

  it('commits an intentional deletion on blur and lets the next edit target the remaining line', async () => {
    const [speech] = ep.panels[0].dialogues;
    ep.panels[0].dialogues.push({
      kind: 'narration',
      bridge: false,
      speaker_id: null,
      text: 'Fade out',
    });
    start();
    const field = document.getElementById('workshop-frame-caption')!;
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    await waitFor(() => expect(ep.panels[0].dialogues).toEqual([speech]));
    expect(field).toHaveValue(speech.text);
    fireEvent.change(field, { target: { value: 'Welcome back!' } });
    fireEvent.blur(field);
    await waitFor(() =>
      expect(ep.panels[0].dialogues).toEqual([{ ...speech, text: 'Welcome back!' }]),
    );
  });

  it('expands unsaved frame variables, leaving escaped braces plain and marking missing values', async () => {
    ep.panels[0].overrides.values = { $preview_label: '{description} near {scene}' };
    const calls = start();
    fireEvent.change(screen.getByRole('textbox', { name: '分幕名称' }), {
      target: { value: 'The doorway' },
    });
    fireEvent.change(prompt(), {
      target: { value: '{preview_label}, {{escaped}}, {unknown}' },
    });
    fireEvent.change(negative(), { target: { value: 'Avoid {character}' } });
    fireEvent.change(document.getElementById('workshop-frame-caption')!, {
      target: { value: 'We arrived at {scene}.' },
    });
    const summary = screen.getByText('变量展开预览');
    const preview = within(summary.closest('details')!);
    fireEvent.click(summary);
    expect(await preview.findByText(/The doorway near convenience store/)).toHaveTextContent(
      'The doorway near convenience store, {escaped}, {unknown}',
    );
    expect(preview.getByText('{unknown}', { selector: 'mark' })).toHaveAttribute(
      'title',
      '当前分镜没有定义此变量',
    );
    expect(preview.getByText('{character}', { selector: 'mark' })).toHaveAttribute(
      'title',
      '此变量在当前分镜中没有值',
    );
    expect(preview.queryByText('{escaped}', { selector: 'mark' })).not.toBeInTheDocument();
    expect(preview.getByText('We arrived at convenience store.')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });
  it('shows the actual preview apart from diagnostics, and targets the repeated name when editing a cycle', async () => {
    ep.panels[0].overrides.values = {
      $name: '{recipient}',
      $recipient: '{name}',
      $seal: '',
    };
    const calls = start();
    fireEvent.change(prompt(), { target: { value: 'To {name}! Mark: {seal}.' } });
    const summary = screen.getByText('变量展开预览');
    const preview = within(summary.closest('details')!);
    fireEvent.click(summary);
    expect(await preview.findByText('To {recipient}! Mark: .')).toBeInTheDocument();
    expect(preview.getByText('空值')).toBeInTheDocument();
    expect(preview.getByText('循环引用')).toBeInTheDocument();
    const fix = preview.getByRole('button', { name: '修改本幕的 {name}' });
    expect(fix).toHaveAccessibleDescription('循环引用 · name → recipient → name');
    fireEvent.click(fix);
    const modal = within(await screen.findByRole('dialog'));
    expect(modal.getByRole('textbox')).toHaveValue('{recipient}');
    fireEvent.click(modal.getByRole('button', { name: '取消' }));
    expect(calls).toHaveLength(0);
  });

  it('gives frame right-click a temporary target and supports range selection plus Escape', () => {
    start();
    fireEvent.contextMenu(rows()[1]);
    expect(rows()[1]).toHaveClass('is-context');
    expect(rows()[1]).not.toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(rows()[1]).toHaveFocus();
    expect(rows()[1]).not.toHaveClass('is-context');
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.click(rows()[1], { shiftKey: true });
    expect(rows().filter((r) => r.getAttribute('aria-selected') === 'true')).toHaveLength(2);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(rows().filter((r) => r.getAttribute('aria-selected') === 'true')).toHaveLength(0);
  });
});

describe('sorting storyboard frames', () => {
  const orderUrl = '/api/episodes/sb_test/panels/reorder';
  const routes = {
    [`POST ${orderUrl}`]: (body: unknown) => {
      const { order } = body as { order: string[] };
      ep = {
        ...ep,
        panels: ep.panels.map((panel) => ({ ...panel, order: order.indexOf(panel.id!) })),
      };
      return ep;
    },
  };

  async function liftFirstFrame() {
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (!this.matches('.workshop-frame-row')) return getRect.call(this);
      const index = [...this.parentElement!.querySelectorAll('.workshop-frame-row')].indexOf(this);
      return new DOMRect(0, index * 52, 200, 46);
    });
    const handle = screen.getByRole('button', { name: /^移动第 1 幕/ });
    handle.focus();
    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    // The sensor waits one task before listening on the document to avoid handling pickup twice.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(handle).toHaveAttribute('aria-pressed', 'true');
    return handle;
  }

  it('persists a keyboard drop after flushing the draft, keeping the editor on the same frame', async () => {
    const calls = start(false, routes);
    fireEvent.change(prompt(), { target: { value: 'save before reordering' } });
    const handle = await liftFirstFrame();
    fireEvent.keyDown(handle, { key: 'ArrowDown', code: 'ArrowDown' });
    await screen.findByText('当前位置为第 2 幕。');
    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    await waitFor(() => expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p1', 'p0']));
    expect(calls.map((call) => call.url)).toEqual(['/api/episodes/sb_test/panels/p0', orderUrl]);
    expect(calls[1].body).toEqual({ order: ['p1', 'p0'], revision: episode.revision + 1 });
    expect(ep.panels[0].overrides.raw_prompt).toBe('save before reordering');
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');
    expect(handle).toHaveFocus();
  });

  it('cancels a keyboard drag without clearing the current multiselection or writing the order', async () => {
    const calls = start(false, routes);
    fireEvent.click(rows()[1], { ctrlKey: true });
    const handle = await liftFirstFrame();
    fireEvent.keyDown(handle, { key: 'ArrowDown', code: 'ArrowDown' });
    await screen.findByText('当前位置为第 2 幕。');
    fireEvent.keyDown(handle, { key: 'Escape', code: 'Escape' });
    await screen.findByText('已取消移动。');
    expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
    expect(calls).toHaveLength(0);
  });

  it('leaves the order and draft available for retry when saving fails before a drop', async () => {
    const calls = start(true, routes);
    fireEvent.change(prompt(), { target: { value: 'pending change' } });
    const handle = await liftFirstFrame();
    fireEvent.keyDown(handle, { key: 'ArrowDown', code: 'ArrowDown' });
    await screen.findByText('当前位置为第 2 幕。');
    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    await screen.findByText(/保存失败/);
    expect(calls.every((call) => call.url !== orderUrl)).toBe(true);
    expect(rows().map((row) => row.dataset.selectionId)).toEqual(['p0', 'p1']);
    expect(prompt()).toHaveValue('pending change');
  });
});

describe('adding frames (legacy workshop-add-frame / batchFramesModal)', () => {
  const routes = () => ({
    'GET /api/workshop': series,
    'POST /api/episodes/sb_test/panels': (body: unknown) => {
      const { panel } = body as { panel: { description: string } };
      ep = {
        ...ep,
        panels: [...ep.panels, { ...ep.panels[0], id: 'p_new', order: 99, ...panel }],
      };
      return ep;
    },
    'POST /api/episodes/sb_test/panels/import': (body: unknown) => {
      const { panels } = body as { panels: { description: string }[] };
      ep = {
        ...ep,
        panels: [
          ...ep.panels,
          ...panels.map((p, i) => ({ ...ep.panels[0], id: `p_b${i}`, order: 10 + i, ...p })),
        ],
      };
      return ep;
    },
    'PATCH /api/episodes/sb_test': (body: unknown) => {
      ep = { ...ep, ...(body as object) };
      return ep;
    },
  });

  async function additionButton(kind: 'single' | 'batch') {
    if (kind === 'single') return screen.getByRole('button', { name: '新增分幕' });
    fireEvent.click(screen.getByRole('button', { name: '批量新增…' }));
    const dialog = await screen.findByRole('dialog', { name: '批量新增分幕' });
    fireEvent.change(document.getElementById('batch-frames-count')!, { target: { value: '2' } });
    return within(dialog).getByRole('button', { name: '新增分幕' });
  }

  it('reveals a new blank frame on phones and only clears the incompatible search', async () => {
    ep.panels[0].dialogues = [];
    mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    document.querySelector('.workshop-editor')?.setAttribute('data-stacked', 'true');
    const search = screen.getByRole('searchbox', { name: '搜索分幕…' });
    const filter = screen.getByLabelText('筛选分幕');
    fireEvent.change(search, { target: { value: '港口' } });
    fireEvent.change(filter, { target: { value: 'empty' } });
    fireEvent.click(await additionButton('single'));
    await waitFor(() => expect(rows().at(-1)).toHaveAttribute('data-selection-id', 'p_new'));
    expect(rows().at(-1)).toHaveAttribute('aria-current', 'true');
    expect(filter).toHaveValue('empty');
    expect(search).toHaveValue('');
    expect(screen.getByLabelText('第 3 幕，共 3 幕，返回筛选结果')).toHaveFocus();
    expect(prompt()).not.toHaveFocus();
  });

  it('opens the first imported frame for typing and preserves its matching search', async () => {
    mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    const search = screen.getByRole('searchbox', { name: '搜索分幕…' });
    const filter = screen.getByLabelText('筛选分幕');
    fireEvent.change(search, { target: { value: '灯塔' } });
    fireEvent.change(filter, { target: { value: 'empty' } });
    const submit = await additionButton('batch');
    fireEvent.change(document.getElementById('batch-frames-pattern')!, {
      target: { value: '灯塔 {n}' },
    });
    fireEvent.change(document.getElementById('batch-frames-base')!, {
      target: { value: 'a lighthouse' },
    });
    fireEvent.click(submit);
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows()[0]).toHaveAttribute('data-selection-id', 'p_b0');
    expect(rows()[0]).toHaveAttribute('aria-current', 'true');
    expect(filter).toHaveValue('all');
    expect(search).toHaveValue('灯塔');
    expect(prompt()).toHaveFocus();
    expect(prompt()).toHaveValue('a lighthouse');
  });

  it('clears empty search results without switching frames or submitting a draft', async () => {
    const calls = start();
    const search = screen.getByRole('searchbox', { name: '搜索分幕…' });
    const filter = screen.getByLabelText('筛选分幕');
    fireEvent.change(search, { target: { value: '灯塔' } });
    fireEvent.change(filter, { target: { value: 'variables' } });
    expect(rows()).toHaveLength(0);
    expect(screen.getByText('正在编辑第 1 幕 · 不在筛选结果中')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.queryByText(/不在筛选结果中/)).not.toBeInTheDocument();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toHaveAttribute('aria-current', 'true');
    expect(document.querySelector('.workshop-frames-list')).toHaveFocus();
    expect(search).toHaveValue('');
    expect(filter).toHaveValue('all');
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  it('「新增分幕」 appends a blank 「第 N 幕」 at the end, even with an earlier frame open', async () => {
    const calls = mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    fireEvent.click(screen.getByRole('button', { name: '新增分幕' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toMatchObject({
      after: null,
      revision: episode.revision,
      panel: { description: '第 3 幕', overrides: { raw_prompt: '' } },
    });
  });

  it('prefills the common prompt start, appends the batch and remembers the template', async () => {
    ep.panels = ep.panels.map((p, i) => ({
      ...p,
      overrides: { ...p.overrides, raw_prompt: `{character}, {style}, shot ${i}` },
    }));
    const calls = mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    fireEvent.click(screen.getByRole('button', { name: '批量新增…' }));
    const dialog = await screen.findByRole('dialog', { name: '批量新增分幕' });
    expect(dialog).toHaveTextContent('最多还可新增 510 幕。');
    expect(document.getElementById('batch-frames-base')).toHaveValue('{character}, {style}, ');
    expect(dialog).toHaveTextContent('已按现有分幕的共同开头预填。');
    fireEvent.change(document.getElementById('batch-frames-count')!, { target: { value: '2' } });
    fireEvent.change(document.getElementById('batch-frames-pattern')!, {
      target: { value: '镜头 {n}' },
    });
    fireEvent.click(screen.getByRole('button', { name: '新增分幕' }));
    await waitFor(() => expect(ep.base_prompt).toBe('{character}, {style}, '));
    const imported = calls.find((c) => c.url.endsWith('/panels/import'))!;
    expect(imported.body).toEqual({
      after: null,
      revision: episode.revision,
      panels: [
        { description: '镜头 3', overrides: { raw_prompt: '{character}, {style}, ' } },
        { description: '镜头 4', overrides: { raw_prompt: '{character}, {style}, ' } },
      ],
    });
    await waitFor(() => expect(toasts()).toContain('已新增 2 个分幕'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps an imported batch complete when saving its starter template fails', async () => {
    const calls = mockFetch({
      ...routes(),
      'PATCH /api/episodes/sb_test': () =>
        new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }),
    });
    renderWithProviders(<StoryboardEditor />);
    const submit = await additionButton('batch');
    fireEvent.change(document.getElementById('batch-frames-base')!, {
      target: { value: 'new starter template' },
    });
    fireEvent.click(document.getElementById('batch-frames-remember')!);
    fireEvent.click(submit);

    await waitFor(() => expect(toasts()).toContain('分幕已新增，但起手模板未保存。'));
    expect(toasts()).toContain('已新增 2 个分幕');
    expect(ep.panels).toHaveLength(4);
    expect(ep.base_prompt ?? '').toBe('');
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p_b0');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(calls.filter((call) => call.url.endsWith('/panels/import'))).toHaveLength(1);
  });

  it.each(['success', 'failure'] as const)(
    'keeps the batch modal locked until a delayed starter template save settles with %s',
    async (outcome) => {
      let finish!: (value: Episode | Response) => void;
      let saved!: Episode;
      const calls = mockFetch({
        ...routes(),
        'PATCH /api/episodes/sb_test': (body: unknown) =>
          new Promise<Episode | Response>((resolve) => {
            saved = { ...structuredClone(ep), ...(body as object) };
            finish = resolve;
          }),
      });
      renderWithProviders(<StoryboardEditor />);
      const submit = await additionButton('batch');
      const dialog = screen.getByRole('dialog', { name: '批量新增分幕' });
      fireEvent.change(document.getElementById('batch-frames-base')!, {
        target: { value: 'new starter template' },
      });
      fireEvent.click(document.getElementById('batch-frames-remember')!);
      fireEvent.click(submit);

      await waitFor(() => expect(finish).toBeDefined());
      expect(ep.panels).toHaveLength(4);
      expect(submit).toBeDisabled();
      expect(dialog).toBeInTheDocument();
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');
      fireEvent.submit(document.getElementById('batch-frames-form')!);
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
      fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
      expect(dialog).toBeInTheDocument();
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');
      expect(toasts()).not.toContain('已新增 2 个分幕');

      await act(async () => {
        if (outcome === 'success') {
          ep = saved;
          finish(saved);
        } else {
          finish(new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }));
        }
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute(
        'data-editor-key',
        'p_b0',
      );
      expect(ep.panels).toHaveLength(4);
      expect(calls.filter((call) => call.url.endsWith('/panels/import'))).toHaveLength(1);
      expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
      expect(toasts()).toContain('已新增 2 个分幕');
      if (outcome === 'failure') expect(toasts()).toContain('分幕已新增，但起手模板未保存。');
    },
  );

  it.each(['single', 'batch'] as const)(
    'blocks repeated %s additions while the current draft is still saving',
    async (kind) => {
      let finish!: (value: Episode) => void;
      let changes!: Partial<Episode['panels'][number]>;
      const calls = start(false, {
        ...routes(),
        'PATCH /api/episodes/sb_test/panels/p0': (body: unknown) =>
          new Promise<Episode>((resolve) => {
            changes = (body as { changes: typeof changes }).changes;
            finish = resolve;
          }),
      });
      fireEvent.change(prompt(), { target: { value: 'save before adding' } });
      const submit = await additionButton(kind);
      fireEvent.click(submit);
      fireEvent.click(submit);
      await waitFor(() => expect(finish).toBeDefined());
      expect(submit).toBeDisabled();
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);

      await act(async () => {
        ep = {
          ...ep,
          panels: ep.panels.map((panel) => (panel.id === 'p0' ? { ...panel, ...changes } : panel)),
        };
        finish(ep);
      });
      await waitFor(() => expect(ep.panels).toHaveLength(kind === 'single' ? 3 : 4));
      if (kind === 'single') await waitFor(() => expect(submit).toBeEnabled());
      else await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
      expect(ep.panels[0].overrides.raw_prompt).toBe('save before adding');
    },
  );

  it.each(['single', 'batch'] as const)(
    'allows a %s addition to be retried after the current draft fails to save',
    async (kind) => {
      let fail = true;
      const calls = start(false, {
        ...routes(),
        'PATCH /api/episodes/sb_test/panels/p0': (body: unknown) => {
          if (fail) return new Response(JSON.stringify({ detail: 'offline' }), { status: 503 });
          const changes = (body as { changes: object }).changes;
          ep = {
            ...ep,
            panels: ep.panels.map((panel) =>
              panel.id === 'p0' ? { ...panel, ...changes } : panel,
            ),
          };
          return ep;
        },
      });
      fireEvent.change(prompt(), { target: { value: 'keep until saved' } });
      const submit = await additionButton(kind);
      fireEvent.click(submit);
      await waitFor(() => expect(toasts()).toContain('offline'));
      expect(submit).toBeEnabled();
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);

      fail = false;
      fireEvent.click(submit);
      await waitFor(() => expect(ep.panels).toHaveLength(kind === 'single' ? 3 : 4));
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
      expect(ep.panels[0].overrides.raw_prompt).toBe('keep until saved');
    },
  );

  it('refuses a count beyond the frames left', async () => {
    mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    fireEvent.click(screen.getByRole('button', { name: '批量新增…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(document.getElementById('batch-frames-count')!, { target: { value: '600' } });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('最多还可新增 510 幕。');
    expect(within(dialog).getByRole('button', { name: '新增分幕' })).toBeDisabled();
  });
});

describe('负向「应用到所有分幕」', () => {
  it('saves the open frame first, then applies the typed negative to every frame', async () => {
    ep.panels[1].overrides.raw_prompt = null;
    ep.panels[1].overrides.raw_negative = 'inactive';
    const calls = start(false, {
      'POST /api/episodes/sb_test/panels/batch': () => ep,
    });
    fireEvent.change(prompt(), { target: { value: 'typed prompt' } });
    fireEvent.change(negative(), { target: { value: 'blurry' } });
    const button = screen.getByRole('button', { name: '应用到所有分幕' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(toasts()).toContain('负向提示词已应用到 2 个分幕'));
    expect(calls.map((call) => call.method)).toEqual(['PATCH', 'POST']);
    expect(calls[1].body).toEqual({
      panel_ids: ['p1'],
      revision: episode.revision + 1,
      changes: {},
      append_text: {},
      prompt_edit: { mode: 'replace', negative: 'blurry' },
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(ep.panels[0].overrides.raw_prompt).toBe('typed prompt');
  });
  it('counts existing active negatives before clearing them and respects cancel', async () => {
    ep.panels[1].overrides.raw_prompt = null;
    ep.panels[1].overrides.negative_prompt = 'do not lose this';
    vi.mocked(confirm).mockResolvedValueOnce(false);
    const calls = start();
    fireEvent.click(screen.getByRole('button', { name: '应用到所有分幕' }));
    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '清空 1 幕的负向提示词？',
          danger: true,
        }),
      ),
    );
    expect(calls).toHaveLength(0);
  });
  it('skips a redundant batch when all active negatives already agree', async () => {
    const calls = start();
    fireEvent.click(screen.getByRole('button', { name: '应用到所有分幕' }));
    await waitFor(() => expect(toasts()).toContain('所有分幕的负向提示词已经相同。'));
    expect(calls).toHaveLength(0);
  });
});

describe('bulk delete (legacy workshop-frame-delete-bulk)', () => {
  let before: Episode;
  const routes = () => ({
    'GET /api/workshop': series,
    'POST /api/episodes/sb_test/panels/batch-delete': (body: unknown) => {
      const { panel_ids } = body as { panel_ids: string[] };
      before = structuredClone(ep);
      ep = {
        ...ep,
        revision: ep.revision + 1,
        panels: ep.panels.filter((p) => !panel_ids.includes(p.id!)),
      };
      return ep;
    },
    'POST /api/episodes/sb_test/panels/undo-delete': () => {
      ep = { ...before, revision: ep.revision + 1 };
      return ep;
    },
  });

  function filteredBoard() {
    ep.panels = ['Wind at dawn', 'Sunset', 'Wind at dusk', 'Snow'].map((description, order) => ({
      ...structuredClone(ep.panels[0]),
      id: 'p' + order,
      order,
      description,
      dialogues: [],
    }));
    ep.panels[0].overrides.raw_prompt = '{traveller}';
    const calls = start(false, routes());
    const search = (value: string) =>
      fireEvent.change(screen.getByRole('searchbox', { name: '搜索分幕…' }), { target: { value } });
    const selected = () =>
      rows()
        .filter((row) => row.getAttribute('aria-selected'))
        .map((row) => row.dataset.selectionId);
    return { calls, search, selected };
  }

  it('uses visible frames for range selection and confirms their original positions', async () => {
    const { calls, search, selected } = filteredBoard();
    search('wind');
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.click(rows()[1], { shiftKey: true });
    expect(selected()).toEqual(['p0', 'p2']);
    fireEvent.contextMenu(rows()[1]);
    expect(screen.getByText('删除选中的 2 幕…')).toBeInTheDocument();
    fireEvent.click(screen.getByText('删除选中的 2 幕…'));
    await waitFor(() => expect(toasts()).toContain('已删除 2 幕分镜'));
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '删除选中的 2 幕？',
        description: expect.stringContaining('第 1、3 幕。'),
      }),
    );
    expect(calls.find((call) => call.url.endsWith('batch-delete'))?.body).toMatchObject({
      panel_ids: ['p0', 'p2'],
    });
    expect(ep.panels.map((panel) => panel.id)).toEqual(['p1', 'p3']);
  });

  it('limits Ctrl+A, the menu and empty selection to results, dropping hidden selections', () => {
    const { search, selected } = filteredBoard();
    search('wind');
    fireEvent.keyDown(rows()[0], { key: 'a', ctrlKey: true });
    expect(screen.getByText('已选择 2 项')).toBeInTheDocument();
    fireEvent.contextMenu(rows()[1]);
    fireEvent.click(screen.getByText('只选空白分幕'));
    expect(screen.getByText('已选择 1 项')).toBeInTheDocument();
    expect(selected()).toEqual(['p2']);
    fireEvent.contextMenu(rows()[1]);
    fireEvent.click(screen.getByText('全选筛选结果（2 幕）'));
    expect(selected()).toEqual(['p0', 'p2']);
    search('dusk');
    expect(screen.getByText('已选择 1 项')).toBeInTheDocument();
    search('');
    expect(selected()).toEqual(['p2']);
    fireEvent.change(screen.getByRole('combobox', { name: '筛选分幕' }), {
      target: { value: 'variables' },
    });
    fireEvent.keyDown(rows()[0], { key: 'a', metaKey: true });
    expect(screen.getByText('已选择 1 项')).toBeInTheDocument();
    expect(selected()).toEqual(['p0']);
    search('nothing');
    const list = document.querySelector('.workshop-frames-list')!;
    fireEvent.keyDown(list, { key: 'a', ctrlKey: true });
    fireEvent.keyDown(list, { key: 'Delete' });
    expect(screen.queryByText(/已选择/)).not.toBeInTheDocument();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('refuses to delete every frame', async () => {
    const calls = mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.click(rows()[1], { shiftKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    await waitFor(() => expect(toasts()).toContain('分镜至少保留一幕。'));
    expect(calls.some((c) => c.url.includes('batch-delete'))).toBe(false);
  });

  it('can be undone: the frames come back where they were', async () => {
    const calls = mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    await waitFor(() => expect(toasts()).toContain('已删除 1 幕分镜'));
    const undo = useToasts.getState().items.find((i) => i.text === '已删除 1 幕分镜')!;
    act(() => undo.action!.onClick());
    await waitFor(() => expect(ep.panels.map((p) => p.id)).toEqual(['p0', 'p1']));
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      { panel_ids: ['p0'], revision: before.revision },
      { panel_ids: ['p0'], deletion_revision: before.revision + 1 },
    ]);
  });

  it('restores the last edit saved immediately before deleting a frame', async () => {
    const calls = mockFetch({
      ...routes(),
      'PATCH /api/episodes/sb_test/panels/p0': (body: unknown) => {
        const changes = (body as { changes: object }).changes;
        ep = {
          ...ep,
          revision: ep.revision + 1,
          panels: ep.panels.map((p) => (p.id === 'p0' ? { ...p, ...changes } : p)),
        };
        return ep;
      },
    });
    renderWithProviders(<StoryboardEditor />);
    fireEvent.change(prompt(), { target: { value: 'last edit before deletion' } });
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    await waitFor(() => expect(ep.panels).toHaveLength(1));
    await waitFor(() => expect(toasts()).toContain('已删除 1 幕分镜'));
    const undo = useToasts.getState().items.find((i) => i.text === '已删除 1 幕分镜')!;
    act(() => undo.action!.onClick());
    await waitFor(() => expect(ep.panels).toHaveLength(2));
    expect(calls.find((c) => c.url.endsWith('/panels/batch-delete'))?.body).toEqual({
      panel_ids: ['p0'],
      revision: episode.revision + 1,
    });
    expect(ep.panels.find((p) => p.id === 'p0')?.overrides.raw_prompt).toBe(
      'last edit before deletion',
    );
  });

  it('shares the keep-one rule and deletion undo in the frame action menu', async () => {
    const user = userEvent.setup();
    const calls = mockFetch(routes());
    renderWithProviders(<StoryboardEditor />);
    await user.click(screen.getByRole('button', { name: '第 1 幕 · 更多' }));
    await user.click(await screen.findByRole('menuitem', { name: '删除分幕' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: '第 1 幕 · 更多' }));
    expect(await screen.findByRole('menuitem', { name: '删除分幕' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.keyboard('{Escape}');
    const undo = useToasts.getState().items.find((i) => i.text === '已删除 1 幕分镜')!;
    act(() => undo.action!.onClick());
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(calls.map((c) => c.method)).not.toContain('DELETE');
  });

  it('keeps the frame and its draft if saving the undo snapshot fails', async () => {
    const calls = mockFetch({
      ...routes(),
      'PATCH /api/episodes/sb_test/panels/p0': () =>
        new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }),
    });
    renderWithProviders(<StoryboardEditor />);
    fireEvent.change(prompt(), { target: { value: 'unsaved edit' } });
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    await screen.findByText(/保存失败/);
    expect(calls.some((c) => c.url.endsWith('/panels/batch-delete'))).toBe(false);
    expect(ep.panels).toHaveLength(2);
    expect(prompt()).toHaveValue('unsaved edit');
  });
});

describe('copying frames', () => {
  const url = '/api/episodes/sb_test/panels/batch-duplicate';
  const routes = {
    [`POST ${url}`]: (body: unknown) => {
      const { panel_ids: ids } = body as { panel_ids: string[] };
      const copies = ep.panels
        .filter((p) => ids.includes(p.id))
        .map((panel, i) => ({
          ...panel,
          id: 'copy_' + panel.id,
          order: ep.panels.length + i,
          locked: false,
        }));
      ep = { ...ep, revision: ep.revision + 1, panels: [...ep.panels, ...copies] };
      return ep;
    },
  };
  it('saves the active draft before copying all selected frames once in story order', async () => {
    const calls = start(false, routes);
    fireEvent.change(prompt(), { target: { value: 'last edits' } });
    fireEvent.click(rows()[1], { ctrlKey: true });
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.contextMenu(rows()[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /复制所选分幕/ }));
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(calls.map((call) => call.url)).toEqual(['/api/episodes/sb_test/panels/p0', url]);
    expect(calls[1].body).toEqual({ panel_ids: ['p0', 'p1'], revision: episode.revision + 1 });
    expect(ep.panels[2].overrides.raw_prompt).toBe('last edits');
    expect(document.querySelector('[data-editor-key]')).toHaveAttribute('data-editor-key', 'p0');
  });

  it('opens the new frame when the copy comes from the active editor', async () => {
    const calls = start(false, routes);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '第 1 幕 · 更多' }));
    await user.click(screen.getByRole('menuitem', { name: '复制分幕' }));
    await waitFor(() =>
      expect(document.querySelector('[data-editor-key]')).toHaveAttribute(
        'data-editor-key',
        'copy_p0',
      ),
    );
    expect(calls[0].body).toEqual({ panel_ids: ['p0'], revision: episode.revision });
  });

  it('stops a copy if the saved draft contains a different frame order', async () => {
    const calls = start(false, {
      ...routes,
      'PATCH /api/episodes/sb_test/panels/p0': () => ({
        ...ep,
        revision: ep.revision + 1,
        panels: ep.panels.map((p, index) => ({ ...p, order: 1 - index })),
      }),
    });
    fireEvent.change(prompt(), { target: { value: 'last edits' } });
    fireEvent.contextMenu(rows()[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /复制这一幕/ }));
    await waitFor(() => expect(toasts()).toContain('分镜顺序已更新，请核对后重试。'));
    expect(calls.map((call) => call.method)).toEqual(['PATCH']);
    expect(rows()).toHaveLength(2);
  });
});

describe('starting templates and pending drafts', () => {
  it('fills mixed blank prompts in place, keeping their original modes', async () => {
    ep.base_prompt = 'starting template';
    ep.panels[1].overrides.raw_prompt = null;
    const calls = start(false, { 'POST /api/episodes/sb_test/panels/batch': () => ep });
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.click(rows()[1], { shiftKey: true });
    fireEvent.contextMenu(rows()[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: /为 2 幕空白提示词插入起手模板/ }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({
      panel_ids: ['p0', 'p1'],
      revision: ep.revision,
      changes: {},
      prompt_edit: { mode: 'replace', positive: 'starting template' },
    });
  });
  it('fills only prompts still empty after the active draft has been saved', async () => {
    ep.base_prompt = 'starting template';
    ep.panels[1].overrides.raw_prompt = null;
    const calls = mockFetch({
      'GET /api/workshop': series,
      'PATCH /api/episodes/sb_test/panels/p0': (body: unknown) => {
        const changes = (body as { changes: object }).changes;
        ep = {
          ...ep,
          panels: ep.panels.map((p) => (p.id === 'p0' ? { ...p, ...changes } : p)),
        };
        return ep;
      },
      'PATCH /api/episodes/sb_test/panels/p1': (body: unknown) => {
        const changes = (body as { changes: { overrides: object } }).changes;
        ep = {
          ...ep,
          panels: ep.panels.map((p) =>
            p.id === 'p1' ? { ...p, overrides: { ...p.overrides, ...changes.overrides } } : p,
          ),
        };
        return ep;
      },
      'POST /api/episodes/sb_test/panels/batch': (body: unknown) => {
        const { panel_ids, changes } = body as {
          panel_ids: string[];
          changes: { overrides: object };
        };
        ep = {
          ...ep,
          panels: ep.panels.map((p) =>
            panel_ids.includes(p.id!)
              ? { ...p, overrides: { ...p.overrides, ...changes.overrides } }
              : p,
          ),
        };
        return ep;
      },
    });
    renderWithProviders(<StoryboardEditor />);
    fireEvent.change(prompt(), { target: { value: 'newly written prompt' } });
    fireEvent.click(rows()[0], { ctrlKey: true });
    fireEvent.click(rows()[1], { shiftKey: true });
    fireEvent.contextMenu(rows()[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: /为 2 幕空白提示词插入起手模板/ }));
    await waitFor(() => expect(ep.panels[1].overrides.append_prompt).toBe('starting template'));
    expect(ep.panels[1].overrides.raw_prompt).toBeNull();
    expect(ep.panels[0].overrides.raw_prompt).toBe('newly written prompt');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
    expect(calls.some((c) => c.url.endsWith('/panels/batch'))).toBe(false);
  });
});
