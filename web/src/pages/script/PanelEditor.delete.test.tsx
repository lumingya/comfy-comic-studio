import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import { useDeletePanel } from '../../api/series';
import type { Episode, Panel } from '../../api/types';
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

function mount() {
  let stored = structuredClone(episode);
  let finish!: (response: Response | Episode) => void;
  const deletion = new Promise<Response | Episode>((resolve) => (finish = resolve));
  const calls = mockFetch({
    'DELETE /api/episodes/ep_1/panels/p0': () => deletion,
    'PATCH /api/episodes/ep_1/panels/p0': (body: unknown) => {
      const { changes } = body as { changes: Partial<Panel> };
      stored = {
        ...stored,
        revision: stored.revision + 1,
        panels: stored.panels.map((p) => (p.id === 'p0' ? { ...p, ...changes } : p)),
      };
      return stored;
    },
  });
  useUI.setState({ inspectorOpen: false });
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  client.setQueryData(keys.episode(stored.id!), stored);
  function Editor() {
    const { data = stored } = useQuery({
      queryKey: keys.episode(stored.id!),
      queryFn: async () => stored,
      staleTime: Infinity,
    });
    const remove = useDeletePanel(stored.id!);
    const [selected, select] = useState('p0');
    const panel = data.panels.find((p) => p.id === selected);
    return (
      <>
        <button onClick={() => select('p0')}>first panel</button>
        <button onClick={() => select('p1')}>second panel</button>
        <button onClick={() => void remove.mutateAsync('p0').catch(() => undefined)}>
          delete from list
        </button>
        {panel ? (
          <PanelEditor
            key={panel.id}
            episode={data}
            panel={panel}
            series={series}
            index={0}
            onDelete={async (snapshot) => {
              try {
                await remove.mutateAsync(snapshot.id!);
                return true;
              } catch {
                return false;
              }
            }}
          />
        ) : null}
      </>
    );
  }
  const rendered = render(
    <QueryClientProvider client={client}>
      <Editor />
    </QueryClientProvider>,
  );
  return { calls, finish, current: () => stored, client, unmount: rendered.unmount };
}
const title = () => screen.getByLabelText(i18n.t('classic.editor.title'));
const save = () => fireEvent.keyDown(title(), { key: 's', ctrlKey: true });
async function remove() {
  const user = userEvent.setup();
  const name = `${i18n.t('script.panelNo', { n: 1 })} · ${i18n.t('common.more')}`;
  await user.click(screen.getByRole('button', { name }));
  await user.click(screen.getByRole('menuitem', { name: i18n.t('script.deletePanel') }));
}

it('retains the dirty draft after failed deletion and saves it before revisiting', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'keep this draft' } });
  await remove();
  await waitFor(() => expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true));
  await act(async () => {
    view.finish(new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }));
  });
  expect(document.querySelector('.save-state')).toHaveTextContent(i18n.t('canvas.unsaved'));
  expect(title()).toHaveValue('keep this draft');
  save();
  await waitFor(() => expect(view.current().panels[0].description).toBe('keep this draft'));
  fireEvent.click(screen.getByText('second panel'));
  fireEvent.click(screen.getByText('first panel'));
  expect(title()).toHaveValue('keep this draft');
});

it('gates saving during deletion and never patches a successfully deleted panel on unmount', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'delete this draft' } });
  await remove();
  await waitFor(() => expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true));
  save();
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  await act(async () => {
    view.finish({
      ...view.current(),
      revision: view.current().revision + 1,
      panels: view.current().panels.filter((p) => p.id !== 'p0'),
    });
  });
  await waitFor(() => expect(screen.queryByLabelText(i18n.t('classic.editor.title'))).toBeNull());
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
});

it('resumes a save queued during deletion when the DELETE fails', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'queued draft' } });
  await remove();
  await waitFor(() => expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true));
  save();
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  await act(async () => {
    view.finish(new Response(JSON.stringify({ detail: 'offline' }), { status: 503 }));
  });
  await waitFor(() => expect(view.current().panels[0].description).toBe('queued draft'));
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
});

it('gates unmount cleanup while deletion is pending without requiring a pre-delete save', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'pending deletion draft' } });
  await remove();
  await waitFor(() => expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true));
  fireEvent.click(screen.getByText('second panel'));
  await act(async () => {
    await Promise.resolve();
  });
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
  await act(async () => {
    view.finish({
      ...view.current(),
      revision: view.current().revision + 1,
      panels: view.current().panels.filter((p) => p.id !== 'p0'),
    });
  });
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
});

it('does not flush a dirty editor unmounted by a successful deletion from the list', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'removed from list' } });
  fireEvent.click(screen.getByText('delete from list'));
  await waitFor(() => expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true));
  await act(async () => {
    view.finish({
      ...view.current(),
      revision: view.current().revision + 1,
      panels: view.current().panels.filter((p) => p.id !== 'p0'),
    });
  });
  await waitFor(() => expect(screen.queryByLabelText(i18n.t('classic.editor.title'))).toBeNull());
  expect(
    view.client.getQueryData<Episode>(keys.episode('ep_1'))?.panels.some((p) => p.id === 'p0'),
  ).toBe(false);
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
});

it('still flushes on unmount when the episode query cache is missing', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'save without cache' } });
  act(() => view.client.removeQueries({ queryKey: keys.episode('ep_1'), exact: true }));
  expect(view.client.getQueryData(keys.episode('ep_1'))).toBeUndefined();
  view.unmount();
  await waitFor(() => expect(view.current().panels[0].description).toBe('save without cache'));
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
});
