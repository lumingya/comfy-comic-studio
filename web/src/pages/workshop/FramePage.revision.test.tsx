import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Episode } from '../../api/types';
import type { AutosaveController } from '../../app/useAutoDraft';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { FramePage } from './FramePage';
import type { PromptSources } from './PromptSurface';

let ep: Episode;
let save: AutosaveController | null;
const registerSave = (controller: AutosaveController | null) => (save = controller);
vi.mock('../episode/EpisodePage', () => ({ useEpisodeContext: () => ({ episode: ep, series }) }));

function editor(sources: PromptSources = new Map()) {
  return (
    <FramePage
      panel={ep.panels[0]}
      index={0}
      count={ep.panels.length}
      applyNegative={() => {}}
      known={new Map([...sources].map(([key, list]) => [key, list.some((s) => !!s.value.trim())]))}
      sources={sources}
      used={new Map()}
      base=""
      onDuplicate={() => {}}
      onDelete={() => {}}
      busy={false}
      registerSave={registerSave}
      moveFrame={async () => {}}
    />
  );
}
const name = () => screen.getByRole('textbox', { name: '分幕名称' });
const edit = (value: string) => fireEvent.change(name(), { target: { value } });
const flush = async () => {
  let failure: unknown;
  await act(async () => {
    try {
      await save!.flush();
    } catch (error) {
      failure = error;
    }
  });
  if (failure) throw failure;
};

beforeEach(() => {
  ep = structuredClone(episode);
  ep.revision = 10;
  save = null;
});
afterEach(() => {
  act(() => save?.discard());
  vi.unstubAllGlobals();
});

describe('workshop frame revision protection', () => {
  it('keeps frame overrides and explicit blanks ahead of the same keys in the preset library', async () => {
    mockFetch({});
    ep.panels[0].overrides.raw_prompt = '{character} {outfit} {weather}';
    ep.panels[0].overrides.values = { $character: '闻舟，提着一盏船灯', $outfit: '' };
    const library: PromptSources = new Map([
      ['character', [{ title: '海风', value: 'nanami' }]],
      ['outfit', [{ title: '海风', value: 'white shirt' }]],
      ['weather', [{ title: '海风', value: 'drizzle' }]],
    ]);
    renderWithProviders(editor(library));
    expect(document.querySelector('mark[data-prompt-variable="outfit"]')).toHaveAttribute(
      'data-state',
      'empty',
    );
    expect(document.querySelector('mark[data-prompt-variable="weather"]')).toHaveAttribute(
      'data-state',
      'defined',
    );
    const input = document.getElementById('workshop-frame-negative')!;
    fireEvent.change(input, { target: { value: '{cha' } });
    const cast = await screen.findByRole('option', { name: /\{character\}/ });
    expect(cast).toHaveTextContent('闻舟，提着一盏船灯');
    expect(cast).toHaveTextContent('本幕');
    expect(cast).not.toHaveTextContent('nanami');
    fireEvent.change(input, { target: { value: '{out' } });
    const outfit = await screen.findByRole('option', { name: /\{outfit\}/ });
    expect(outfit).toHaveTextContent('本幕');
    expect(outfit).not.toHaveTextContent('white shirt');
    fireEvent.change(input, { target: { value: '{wea' } });
    expect(await screen.findByRole('option', { name: /\{weather\}/ })).toHaveTextContent('drizzle');
    expect(library.get('outfit')).toEqual([{ title: '海风', value: 'white shirt' }]);
  });

  it('waits for the episode lettering save before leaving the frame with a new edit', async () => {
    let finish!: (value: Episode) => void;
    const pending = new Promise<Episode>((resolve) => (finish = resolve));
    const calls = mockFetch({
      [`PATCH /api/episodes/${ep.id}`]: () => pending,
      [`PATCH /api/episodes/${ep.id}/panels/p0`]: { ...ep, revision: 12 },
    });
    renderWithProviders(editor());
    fireEvent.change(screen.getByRole('combobox', { name: '整话排字方式' }), {
      target: { value: 'local' },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(save!.busy()).toBe(true);
    edit('新分镜');
    await act(async () => {
      const switching = save!.flush();
      await Promise.resolve();
      expect(calls).toHaveLength(1);
      finish({ ...ep, revision: 11, lettering_mode: 'local' });
      await switching;
    });
    expect(calls.map(({ body }) => body)).toEqual([
      { revision: 10, lettering_mode: 'local' },
      expect.objectContaining({
        revision: 11,
        changes: expect.objectContaining({ description: '新分镜' }),
      }),
    ]);
  });

  it('rejects a stale draft without losing edits or retrying with the remote revision', async () => {
    const calls = mockFetch({
      [`PATCH /api/episodes/${ep.id}/panels/p0`]: (body: unknown) => {
        const request = body as { revision: number | null; changes: object };
        if (request.revision !== null && request.revision !== ep.revision)
          return new Response(JSON.stringify({ detail: 'revision conflict' }), { status: 409 });
        return { ...ep, revision: ep.revision + 1 };
      },
    });
    const view = renderWithProviders(editor());
    edit('local draft');
    ep = {
      ...ep,
      revision: 11,
      panels: ep.panels.map((panel) => ({ ...panel, description: 'remote edit' })),
    };
    view.rerender(editor());

    await expect(flush()).rejects.toBeDefined();
    expect(calls.map((call) => call.body)).toEqual([
      expect.objectContaining({
        revision: 10,
        changes: expect.objectContaining({ description: 'local draft' }),
      }),
    ]);
    expect(name()).toHaveValue('local draft');
    expect(save!.busy()).toBe(true);

    view.rerender(editor());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 850)));
    expect(calls).toHaveLength(1);
    await expect(flush()).rejects.toBeDefined();
    expect(calls[1].body).toEqual(expect.objectContaining({ revision: 10 }));
    expect(name()).toHaveValue('local draft');
  });

  it('adopts remote revisions while clean and advances after its own successful saves', async () => {
    const calls = mockFetch({
      [`PATCH /api/episodes/${ep.id}/panels/p0`]: () => ({ ...ep, revision: ep.revision + 1 }),
    });
    const view = renderWithProviders(editor());
    ep = {
      ...ep,
      revision: 20,
      panels: ep.panels.map((panel) => ({ ...panel, description: 'remote edit' })),
    };
    view.rerender(editor());
    expect(name()).toHaveValue('remote edit');
    edit('first local edit');
    await flush();
    edit('second local edit');
    await flush();
    expect(calls.map((call) => (call.body as { revision: number }).revision)).toEqual([20, 21]);
  });

  it('keeps the successful response revision for edits made during an in-flight save', async () => {
    let finish!: (response: Episode) => void;
    const response = new Promise<Episode>((resolve) => (finish = resolve));
    const calls = mockFetch({ [`PATCH /api/episodes/${ep.id}/panels/p0`]: () => response });
    const view = renderWithProviders(editor());
    edit('first edit');
    let saving!: Promise<void>;
    act(() => {
      saving = save!.flush();
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    edit('newer edit');
    ep = { ...ep, revision: 99 };
    view.rerender(editor());
    await act(async () => {
      finish({ ...ep, revision: 11 });
      await saving;
    });
    expect(save!.busy()).toBe(true);
    await flush();
    expect(calls.map((call) => (call.body as { revision: number }).revision)).toEqual([10, 11]);
    expect(name()).toHaveValue('newer edit');
  });
});
