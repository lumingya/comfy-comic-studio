import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAutosave } from './autosave';
import { toastError, useToasts } from '../components/toast';

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('useAutosave', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces edits and never runs two saves at once', async () => {
    let finishFirst = () => {};
    let value = 1;
    const seen: number[] = [];
    const save = vi.fn(() => {
      seen.push(value);
      return seen.length === 1 ? new Promise<void>((r) => (finishFirst = r)) : Promise.resolve();
    });
    const { result } = renderHook(() => useAutosave(save, 500));

    act(() => result.current.touch());
    act(() => result.current.touch());
    expect(result.current.state).toBe('pending');
    await act(async () => vi.advanceTimersByTime(499));
    expect(save).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('saving');

    value = 2; // edited while the first save is still running
    act(() => result.current.touch());
    await act(async () => vi.advanceTimersByTime(500));
    expect(save).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishFirst();
      await settle();
    });
    expect(seen).toEqual([1, 2]);
    expect(result.current.state).toBe('saved');
    expect(result.current.busy()).toBe(false);
  });

  it('keeps a failed save dirty so it is retried', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const { result } = renderHook(() => useAutosave(save, 100));
    act(() => result.current.touch());
    await act(async () => {
      await result.current.flush().catch(() => undefined);
    });
    expect(result.current.state).toBe('error');
    expect(result.current.busy()).toBe(true);
    await act(async () => {
      await result.current.flush();
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(result.current.state).toBe('saved');
  });

  it('withdraws only the recovered or discarded draft’s error, including after retries', async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('try later'))
      .mockResolvedValue(undefined);
    const editor = renderHook(() => useAutosave(save, null)).result;
    const other = renderHook(() =>
      useAutosave(async () => {
        throw new Error('offline');
      }, null),
    ).result;
    const messages = () => useToasts.getState().items.map((item) => item.text);
    const initial = messages();
    await act(async () => {
      editor.current.touch();
      other.current.touch();
      await other.current.flush().catch(toastError);
      await Promise.all([
        editor.current.flush().catch(toastError),
        editor.current.flush().catch(toastError),
      ]);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual([...initial, 'offline', 'offline']);
    await act(async () => {
      await editor.current.flush().catch(toastError);
    });
    expect(messages()).toEqual([...initial, 'offline', 'try later']);
    await act(async () => {
      await editor.current.flush();
    });
    expect(messages()).toEqual([...initial, 'offline']);
    act(() => other.current.discard());
    expect(messages()).toEqual(initial);
  });

  it('does not let an already queued timer retry a failed request', async () => {
    let rejectFirst!: (error: Error) => void;
    const save = vi.fn(() =>
      save.mock.calls.length === 1
        ? new Promise<void>((_, reject) => {
            rejectFirst = reject;
          })
        : Promise.resolve(),
    );
    const { result } = renderHook(() => useAutosave(save, 100));

    act(() => result.current.touch());
    await act(async () => vi.advanceTimersByTime(100));
    expect(save).toHaveBeenCalledTimes(1);
    act(() => result.current.touch());
    await act(async () => vi.advanceTimersByTime(100));

    await act(async () => {
      rejectFirst(new Error('conflict'));
      await Promise.resolve();
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('error');
    expect(result.current.busy()).toBe(true);
  });

  it('only flushes a failed editor on unmount if it received a newer edit', async () => {
    for (const changed of [false, true]) {
      const save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
      const editor = renderHook(() => useAutosave(save, null));
      act(() => editor.result.current.touch());
      await act(async () => {
        await editor.result.current.flush().catch(() => undefined);
      });
      expect(editor.result.current.busy()).toBe(true);
      if (changed) act(() => editor.result.current.touch());
      editor.unmount();
      await settle();
      expect(save).toHaveBeenCalledTimes(changed ? 2 : 1);
    }
  });

  it('flushes a pending edit on unmount and can discard one', async () => {
    const save = vi.fn(() => Promise.resolve());
    const first = renderHook(() => useAutosave(save, 500));
    act(() => first.result.current.touch());
    first.unmount();
    await settle();
    expect(save).toHaveBeenCalledTimes(1);

    const second = renderHook(() => useAutosave(save, 500));
    act(() => second.result.current.touch());
    act(() => second.result.current.discard());
    second.unmount();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(save).toHaveBeenCalledTimes(1);
  });
});
