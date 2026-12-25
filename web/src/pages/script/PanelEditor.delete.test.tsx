import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import type { Episode, Panel } from '../../api/types';
import { useUI } from '../../app/ui-store';
import { useToasts } from '../../components/toast';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import { PanelEditor } from './PanelEditor';
import { MemoryRouter } from 'react-router-dom';
import { useScriptRender } from './useScriptRender';
import { usePanelDeletion } from './usePanelDeletion';

vi.mock('./GenerateStage', () => ({ GenerateStage: () => null }));
vi.mock('./parts', () => ({
  CastEditor: () => null,
  DialogueEditor: () => null,
  PromptPreview: () => null,
}));
afterEach(() => {
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
  vi.unstubAllGlobals();
});

function mount(failSave = false) {
  let stored = structuredClone(episode);
  let finish!: (response: Response | Episode) => void;
  const deletion = new Promise<Response | Episode>((resolve) => (finish = resolve));
  const calls = mockFetch({
    'POST /api/episodes/ep_1/panels/batch-delete': () => deletion,
    'POST /api/episodes/ep_1/panels/undo-delete': () => ({
      ...stored,
      revision: stored.revision + 2,
    }),
    'PATCH /api/episodes/ep_1/panels/p0': (body: unknown) => {
      if (failSave) return Response.json({ detail: 'save offline' }, { status: 503 });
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
    const [selected, select] = useState<string | null>('p0');
    const { removeSelected } = usePanelDeletion({
      episode: data,
      activeId: selected,
      select,
      clear: () => {},
    });
    const render = useScriptRender(data);
    const panel = data.panels.find((p) => p.id === selected);
    return (
      <>
        <button onClick={() => select('p0')}>first panel</button>
        <button onClick={() => select('p1')}>second panel</button>
        <button onClick={() => void removeSelected(['p0'])}>delete from list</button>
        {panel ? (
          <PanelEditor
            render={render}
            key={panel.id}
            episode={data}
            panel={panel}
            series={series}
            index={0}
            onDelete={() => void removeSelected([panel.id])}
            onDuplicate={() => {}}
          />
        ) : null}
      </>
    );
  }
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Editor />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { calls, finish, current: () => stored, client, unmount: rendered.unmount };
}
const title = () => screen.getByLabelText(i18n.t('classic.editor.title'));
async function remove() {
  const user = userEvent.setup();
  const name = `${i18n.t('script.panelNo', { n: 1 })} · ${i18n.t('common.more')}`;
  await user.click(screen.getByRole('button', { name }));
  await user.click(screen.getByRole('menuitem', { name: i18n.t('script.deletePanel') }));
}

it('saves the last edit before deleting and uses that revision even before a rerender', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'keep this draft' } });
  await remove();
  await waitFor(() => expect(view.calls.some((c) => c.url.endsWith('batch-delete'))).toBe(true));
  expect(view.calls.filter((c) => c.method !== 'GET').map((c) => c.method)).toEqual([
    'PATCH',
    'POST',
  ]);
  expect(view.calls.find((c) => c.url.endsWith('batch-delete'))?.body).toEqual({
    panel_ids: ['p0'],
    revision: episode.revision + 1,
  });
  await act(async () => {
    view.finish(Response.json({ detail: 'offline' }, { status: 503 }));
  });
  expect(title()).toHaveValue('keep this draft');
  fireEvent.click(screen.getByText('second panel'));
  fireEvent.click(screen.getByText('first panel'));
  expect(title()).toHaveValue('keep this draft');
  expect(useToasts.getState().items.some((item) => item.action)).toBe(false);
});

it('blocks deletion on a failed save and leaves the text editable', async () => {
  const view = mount(true);
  fireEvent.change(title(), { target: { value: 'still here' } });
  await remove();
  await waitFor(() =>
    expect(useToasts.getState().items.some((item) => item.text === 'save offline')).toBe(true),
  );
  expect(title()).toHaveValue('still here');
  expect(view.calls.some((call) => call.method === 'POST')).toBe(false);
});

it('coalesces repeated list actions and restores the same panel in a single write', async () => {
  const view = mount();
  fireEvent.change(title(), { target: { value: 'Revised' } });
  const button = screen.getByText('delete from list');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(view.calls.some((c) => c.url.endsWith('batch-delete'))).toBe(true));
  const saved = view.current();
  await act(async () => {
    view.finish({ ...saved, revision: saved.revision + 1, panels: saved.panels.slice(1) });
  });
  await waitFor(() => expect(title()).toHaveValue(saved.panels[1].description));
  const undo = useToasts.getState().items.find((i) => i.action)!;
  act(() => undo.action!.onClick());
  await waitFor(() => expect(title()).toHaveValue('Revised'));
  expect(view.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
    { panel_ids: ['p0'], revision: saved.revision },
    { panel_ids: ['p0'], deletion_revision: saved.revision + 1 },
  ]);
  expect(view.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  expect(view.client.getQueryData<Episode>(keys.episode(saved.id))?.panels).toEqual(saved.panels);
});

it('can undo after leaving the editor without moving the new page', async () => {
  const view = mount();
  fireEvent.click(screen.getByText('delete from list'));
  await waitFor(() => expect(view.calls.some((c) => c.url.endsWith('batch-delete'))).toBe(true));
  const saved = view.current();
  await act(async () => {
    view.finish({ ...saved, revision: saved.revision + 1, panels: saved.panels.slice(1) });
  });
  const undo = useToasts.getState().items.find((i) => i.action)!;
  view.unmount();
  view.client.setQueryData(keys.episode('elsewhere'), { id: 'elsewhere', revision: 0 });
  act(() => undo.action!.onClick());
  await waitFor(() =>
    expect(view.client.getQueryData<Episode>(keys.episode(saved.id))?.panels).toHaveLength(2),
  );
  expect(view.client.getQueryData(keys.episode('elsewhere'))).toEqual({
    id: 'elsewhere',
    revision: 0,
  });
  expect(view.calls.at(-1)?.url).toBe('/api/episodes/ep_1/panels/undo-delete');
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
