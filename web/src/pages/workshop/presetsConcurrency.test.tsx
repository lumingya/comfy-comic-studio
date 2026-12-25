import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Series } from '../../api/types';
import { workshopKey } from '../../api/workshop';
import * as dialogs from '../../components/confirm';
import * as notifications from '../../components/toast';
import { series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import { usePresetLibrary } from './presetsState';

function library(): Series {
  return {
    ...structuredClone(series),
    id: 'ws',
    kind: 'workshop',
    presets: [
      {
        id: 'first',
        title: 'Original title',
        groups: [],
        bindings: [],
        entries: [
          { id: 'hero', key: 'hero', value: 'Original hero', label: '', hint: '', group_id: null },
        ],
      },
    ],
  };
}

function editor(initial: Series) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(workshopKey, initial);
  return renderHook(({ workshop }) => usePresetLibrary(workshop), {
    initialProps: { workshop: initial },
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    ),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('preset library concurrency', () => {
  it('merges a new preset with a refresh that arrived while the name prompt was open', async () => {
    const initial = library();
    const refreshed = structuredClone(initial);
    refreshed.presets[0].title = 'Changed in another window';
    refreshed.presets.push({ ...refreshed.presets[0], id: 'second', title: 'New elsewhere' });
    const calls = mockFetch({
      'PATCH /api/series/ws': (body: unknown) => ({ ...refreshed, ...(body as object) }),
    });
    const view = editor(initial);
    let submit!: (value: string) => void;
    vi.spyOn(dialogs, 'promptText').mockImplementation(
      () => new Promise((resolve) => (submit = resolve)),
    );
    const adding = view.result.current.addPreset();
    view.rerender({ workshop: refreshed });
    await act(async () => {
      submit('Created here');
      await adding;
      await view.result.current.draft.flushAll();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({
      expected_presets: refreshed.presets,
      presets: [...refreshed.presets, { title: 'Created here' }],
    });
    expect(view.result.current.current?.title).toBe('Created here');
  });

  it.each(['other', 'target', 'gone', 'last'])(
    'rechecks the target after the library changes during deletion (%s)',
    async (change) => {
      const initial = library();
      initial.presets.push({ ...initial.presets[0], id: 'second', title: 'Second' });
      const refreshed = structuredClone(initial);
      if (change === 'other') {
        refreshed.presets[1].title = 'Updated second';
        refreshed.presets.unshift({ ...refreshed.presets[1], id: 'third', title: 'Added first' });
      } else if (change === 'target') refreshed.presets[0].entries[0].value = 'New hero';
      else if (change === 'gone') refreshed.presets.shift();
      else refreshed.presets.pop();
      const calls = mockFetch({
        'PATCH /api/series/ws': (body: unknown) => ({ ...refreshed, ...(body as object) }),
      });
      const view = editor(initial);
      const toast = vi.spyOn(notifications, 'toast').mockReturnValue(0);
      let submit!: (ok: boolean) => void;
      vi.spyOn(dialogs, 'confirm').mockImplementation(
        () => new Promise((resolve) => (submit = resolve)),
      );
      const removing = view.result.current.removePreset();
      view.rerender({ workshop: refreshed });
      await act(async () => {
        submit(true);
        await removing;
        await view.result.current.draft.flushAll();
      });
      if (change === 'other') {
        expect(calls).toHaveLength(1);
        expect(calls[0].body).toEqual({
          expected_presets: refreshed.presets,
          presets: [refreshed.presets[0], refreshed.presets[2]],
        });
        expect(view.result.current.current?.id).toBe('third');
      } else {
        expect(calls).toHaveLength(0);
        expect(view.result.current.presets).toEqual(refreshed.presets);
        expect(toast).toHaveBeenCalledOnce();
      }
    },
  );

  it('keeps a stale window draft and rejects it even after a background refresh', async () => {
    let stored = library();
    const initial = structuredClone(stored);
    const calls = mockFetch({
      'PATCH /api/series/ws': (body: unknown) => {
        const patch = body as { presets: Series['presets']; expected_presets: Series['presets'] };
        if (JSON.stringify(patch.expected_presets) !== JSON.stringify(stored.presets)) {
          return new Response(
            JSON.stringify({ detail: 'Presets changed elsewhere', kind: 'conflict' }),
            {
              status: 409,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        stored = { ...stored, presets: patch.presets };
        return stored;
      },
    });
    const first = editor(structuredClone(initial));
    const second = editor(structuredClone(initial));
    act(() => {
      first.result.current.update((preset) => ({ ...preset, title: 'First window title' }));
      second.result.current.update((preset) => ({
        ...preset,
        entries: [{ ...preset.entries[0], value: 'Unsaved second window hero' }],
      }));
    });
    await act(() => first.result.current.draft.flushAll());
    second.rerender({ workshop: structuredClone(stored) });
    await act(async () => {
      await expect(second.result.current.draft.flushAll()).rejects.toThrow(
        'Presets changed elsewhere',
      );
    });
    expect(stored.presets[0].title).toBe('First window title');
    expect(stored.presets[0].entries[0].value).toBe('Original hero');
    expect(second.result.current.current?.entries[0].value).toBe('Unsaved second window hero');
    expect(second.result.current.draft.state).toBe('error');
    expect(second.result.current.draft.busy()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toMatchObject({ expected_presets: initial.presets });
    act(() => second.result.current.draft.discard());
  });

  it('advances the baseline after successful saves and accepts a clean server refresh', async () => {
    let stored = library();
    const calls = mockFetch({
      'PATCH /api/series/ws': (body: unknown) => {
        const patch = body as { presets: Series['presets']; expected_presets: Series['presets'] };
        expect(patch.expected_presets).toEqual(stored.presets);
        stored = { ...stored, presets: patch.presets };
        return stored;
      },
    });
    const view = editor(structuredClone(stored));
    for (const title of ['First save', 'Second save']) {
      act(() => view.result.current.update((preset) => ({ ...preset, title })));
      await act(() => view.result.current.draft.flushAll());
    }
    stored = structuredClone(stored);
    stored.presets[0].title = 'Changed in another window while clean';
    view.rerender({ workshop: structuredClone(stored) });
    expect(view.result.current.current?.title).toBe(stored.presets[0].title);
    act(() => view.result.current.update((preset) => ({ ...preset, title: 'After refresh' })));
    await act(() => view.result.current.draft.flushAll());
    expect(stored.presets[0].title).toBe('After refresh');
    expect(calls).toHaveLength(3);
    expect(view.result.current.draft.busy()).toBe(false);
  });
});
