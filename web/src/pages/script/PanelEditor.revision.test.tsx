import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import type { Episode } from '../../api/types';
import { useUI } from '../../app/ui-store';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import { PanelEditor } from './PanelEditor';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ConfirmHost } from '../../components/confirm';
import { useScriptRender } from './useScriptRender';

vi.mock('./GenerateStage', () => ({ GenerateStage: () => null }));
vi.mock('./parts', () => ({
  CastEditor: () => null,
  DialogueEditor: () => null,
  PromptPreview: () => null,
}));

afterEach(() => vi.unstubAllGlobals());

function mount(
  initial: Episode,
  respond: (body: unknown) => unknown,
  extraRoutes: Record<string, unknown> = {},
) {
  useUI.setState({ inspectorOpen: false });
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  client.setQueryData(keys.episode(initial.id!), initial);
  function Editor() {
    const { data: value = initial } = useQuery({
      queryKey: keys.episode(initial.id!),
      queryFn: async () => initial,
      staleTime: Infinity,
    });
    const location = useLocation();
    const render = useScriptRender(value);
    return (
      <>
        <output>{location.pathname + location.search}</output>
        <PanelEditor
          render={render}
          episode={value}
          panel={value.panels[0]}
          series={series}
          index={0}
          onDelete={async () => false}
          onDuplicate={() => {}}
        />
      </>
    );
  }
  const calls = mockFetch({ 'PATCH /api/episodes/ep_1/panels/p0': respond, ...extraRoutes });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Editor />
        <ConfirmHost />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    calls,
    receive(next: Episode) {
      act(() => {
        client.setQueryData(keys.episode(initial.id!), next);
      });
    },
  };
}

const title = () => screen.getByLabelText(i18n.t('classic.editor.title'));
const save = () => fireEvent.keyDown(title(), { key: 's', ctrlKey: true });

describe('active authored prompts', () => {
  const negative = () => screen.getByLabelText(i18n.t('classic.editor.negative'));
  const full = () => screen.getByRole('button', { name: '完整提示词' });
  const append = () => screen.getByRole('button', { name: '追加到自动标签' });

  it('shows full-mode negatives even with an empty positive and saves to the compiled field', async () => {
    const initial = structuredClone(episode);
    Object.assign(initial.panels[0].overrides, {
      raw_prompt: '',
      raw_negative: 'rain, {抑制词}',
      negative_prompt: 'inactive',
    });
    const { calls } = mount(initial, () => ({ ...initial, revision: initial.revision + 1 }));
    expect(full()).toHaveAttribute('aria-pressed', 'true');
    expect(negative()).toHaveValue('rain, {抑制词}');
    expect(negative().closest('details')).toHaveAttribute('open');
    expect(screen.getByText(/未定义：抑制词/)).toBeVisible();
    fireEvent.change(negative(), { target: { value: 'haze' } });
    save();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({
      changes: { overrides: { raw_prompt: '', raw_negative: 'haze', negative_prompt: 'inactive' } },
    });
  });

  it('moves the prompt pair together through mode switches and edits the current negative', async () => {
    const initial = structuredClone(episode);
    Object.assign(initial.panels[0].overrides, {
      append_prompt: 'postbox',
      negative_prompt: 'snow',
    });
    const { calls } = mount(initial, () => ({ ...initial, revision: initial.revision + 1 }));
    fireEvent.click(full());
    expect(negative()).toHaveValue('snow');
    fireEvent.change(negative(), { target: { value: 'mist' } });
    fireEvent.click(append());
    expect(negative()).toHaveValue('mist');
    fireEvent.change(negative(), { target: { value: 'glare' } });
    save();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({
      changes: {
        overrides: {
          raw_prompt: null,
          raw_negative: null,
          append_prompt: 'postbox',
          negative_prompt: 'glare',
        },
      },
    });
  });

  it('keeps two separately authored negative drafts when switching modes', async () => {
    const initial = structuredClone(episode);
    Object.assign(initial.panels[0].overrides, {
      raw_prompt: 'postbox',
      raw_negative: 'snow',
      negative_prompt: 'fog',
    });
    const { calls } = mount(initial, () => ({ ...initial, revision: initial.revision + 1 }));
    fireEvent.click(append());
    expect(negative()).toHaveValue('fog');
    fireEvent.change(negative(), { target: { value: 'haze' } });
    fireEvent.click(full());
    expect(negative()).toHaveValue('snow');
    fireEvent.change(negative(), { target: { value: '' } });
    save();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({
      changes: {
        overrides: { raw_prompt: 'postbox', raw_negative: null, negative_prompt: 'haze' },
      },
    });
  });
});

describe('panel draft revision ownership', () => {
  it('opens the exact retained result on Ctrl+Enter instead of sending another request', async () => {
    const { calls } = mount(episode, vi.fn(), {
      'GET /api/episodes/ep_1/render-status': [
        {
          id: 'original',
          owner: 'ep_1',
          state: 'failed',
          items: [{ idx: 6, panel_id: 'p0', state: 'failed', save_pending: true }],
        },
      ],
    });
    fireEvent.keyDown(title(), { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(title(), { key: 'Enter', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: '第 1 幕有未完成的请求' });
    expect(dialog).toHaveTextContent('待保存');
    fireEvent.click(screen.getByRole('button', { name: '查看关联任务' }));
    await screen.findByText('/jobs?job=original&item=6');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('waits for the new lettering setting before saving more edits and generating', async () => {
    const initial = { ...structuredClone(episode), revision: 3 };
    let resolve!: (value: Episode) => void;
    const mode = new Promise<Episode>((done) => {
      resolve = done;
    });
    const stored = { ...initial, revision: 4, lettering_mode: 'local' as const };
    const { calls } = mount(initial, () => ({ ...stored, revision: 5 }), {
      'PATCH /api/episodes/ep_1': () => mode,
      'GET /api/episodes/ep_1/render-status': [],
      'POST /api/episodes/ep_1/render': { id: 'job' },
    });
    const whole = screen.getByRole('combobox', { name: '整话排字方式' });
    fireEvent.change(whole, { target: { value: 'local' } });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toEqual({ revision: 3, lettering_mode: 'local' });
    fireEvent.change(title(), { target: { value: 'new dialogue scene' } });
    fireEvent.keyDown(title(), { key: 'Enter', ctrlKey: true });
    await act(async () => {
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(calls).toHaveLength(1);
    await act(async () => resolve(stored));
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[1].body).toMatchObject({
      revision: 4,
      changes: { description: 'new dialogue scene' },
    });
    expect(calls[2].url).toBe('/api/episodes/ep_1/render-status');
    expect(calls[3].body).toMatchObject({ panel_ids: ['p0'], adopt_first: true });
    expect(calls[3].body).not.toHaveProperty('adopt_replace');
  });

  it('stops a queued generation if saving episode lettering fails', async () => {
    let resolve!: (value: Response) => void;
    const mode = new Promise<Response>((done) => {
      resolve = done;
    });
    const { calls } = mount(episode, vi.fn(), { 'PATCH /api/episodes/ep_1': () => mode });
    const whole = screen.getByRole('combobox', { name: '整话排字方式' });
    fireEvent.change(whole, { target: { value: 'local' } });
    await waitFor(() => expect(calls).toHaveLength(1));
    fireEvent.keyDown(title(), { key: 'Enter', ctrlKey: true });
    await act(async () => resolve(new Response('offline', { status: 503 })));
    await waitFor(() => expect(whole).toBeEnabled());
    expect(calls).toHaveLength(1);
  });

  it('keeps a dirty snapshot on its original revision and never silently retries a conflict', async () => {
    const initial = { ...structuredClone(episode), revision: 3 };
    const remote = {
      ...initial,
      revision: 4,
      panels: [{ ...initial.panels[0], lighting: 'remote lighting' }, ...initial.panels.slice(1)],
    };
    let stored = remote;
    const { calls, receive } = mount(initial, (body) => {
      const request = body as { revision: number; changes: object };
      if (request.revision !== stored.revision)
        return new Response(JSON.stringify({ detail: 'episode changed' }), { status: 409 });
      stored = {
        ...stored,
        revision: stored.revision! + 1,
        panels: [{ ...stored.panels[0], ...request.changes }, ...stored.panels.slice(1)],
      };
      return stored;
    });
    fireEvent.change(title(), { target: { value: 'local title' } });
    receive(remote);
    save();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({ revision: 3, changes: { description: 'local title' } });
    await waitFor(() => {
      expect(document.querySelector('.save-state')).toHaveClass('error');
      expect(document.querySelector('.save-state')).toHaveTextContent(i18n.t('common.saveFailed'));
    });
    save();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body).toMatchObject({ revision: 3 });
    expect(stored.panels[0].lighting).toBe('remote lighting');
    expect(stored.panels[0].description).toBe(initial.panels[0].description);
    expect(title()).toHaveValue('local title');
  });

  it('accepts a new revision while clean before starting a local edit', async () => {
    const initial = { ...structuredClone(episode), revision: 3 };
    const { calls, receive } = mount(initial, () => ({ ...initial, revision: 5 }));
    receive({
      ...initial,
      revision: 4,
      panels: [{ ...initial.panels[0], description: 'remote clean title' }],
    });
    await waitFor(() => expect(title()).toHaveValue('remote clean title'));
    fireEvent.change(title(), { target: { value: 'clean baseline edit' } });
    save();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).toMatchObject({ revision: 4 });
  });

  it('preserves edits made during saving and uses the returned revision for the next save', async () => {
    const initial = { ...structuredClone(episode), revision: 3 };
    let resolve!: (value: Episode) => void;
    const pending = new Promise<Episode>((done) => {
      resolve = done;
    });
    let first = true;
    const { calls } = mount(initial, (body) => {
      if (first) {
        first = false;
        return pending;
      }
      const { changes } = body as { changes: object };
      return { ...initial, revision: 5, panels: [{ ...initial.panels[0], ...changes }] };
    });
    fireEvent.change(title(), { target: { value: 'first edit' } });
    save();
    await waitFor(() => expect(calls).toHaveLength(1));
    fireEvent.change(title(), { target: { value: 'typed during saving' } });
    await act(async () => {
      resolve({
        ...initial,
        revision: 4,
        panels: [{ ...initial.panels[0], description: 'first edit' }],
      });
      await pending;
    });
    await waitFor(() => expect(document.querySelector('.save-state')).not.toHaveClass('saving'));
    expect(title()).toHaveValue('typed during saving');
    save();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body).toMatchObject({
      revision: 4,
      changes: { description: 'typed during saving' },
    });
    await waitFor(() =>
      expect(document.querySelector('.save-state')).toHaveTextContent(i18n.t('common.saved')),
    );
  });
});
