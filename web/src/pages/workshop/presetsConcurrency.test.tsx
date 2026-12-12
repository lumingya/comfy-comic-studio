import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Series } from '../../api/types';
import { workshopKey } from '../../api/workshop';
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

afterEach(() => vi.unstubAllGlobals());

describe('preset library concurrency', () => {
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
