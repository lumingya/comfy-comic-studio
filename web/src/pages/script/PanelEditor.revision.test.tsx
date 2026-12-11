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

vi.mock('./GenerateStage', () => ({ GenerateStage: () => null }));
vi.mock('./parts', () => ({
  CastEditor: () => null,
  DialogueEditor: () => null,
  PromptPreview: () => null,
}));

afterEach(() => vi.unstubAllGlobals());

function mount(initial: Episode, respond: (body: unknown) => unknown) {
  useUI.setState({ inspectorOpen: false });
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  client.setQueryData(keys.episode(initial.id!), initial);
  function Editor() {
    const { data: value = initial } = useQuery({
      queryKey: keys.episode(initial.id!),
      queryFn: async () => initial,
      staleTime: Infinity,
    });
    return (
      <PanelEditor
        episode={value}
        panel={value.panels[0]}
        series={series}
        index={0}
        onDelete={async () => false}
      />
    );
  }
  const calls = mockFetch({ 'PATCH /api/episodes/ep_1/panels/p0': respond });
  render(
    <QueryClientProvider client={client}>
      <Editor />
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

describe('panel draft revision ownership', () => {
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
