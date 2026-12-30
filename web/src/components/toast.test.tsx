import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissErrorToast, toast, toastError, Toaster, useToasts } from './toast';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => {
    for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
  });
  vi.useRealTimers();
});

function showUndo() {
  const undo = vi.fn();
  render(
    <>
      <Toaster />
      <button>Outside</button>
    </>,
  );
  act(() => {
    toast('Panel deleted', { action: { label: 'Undo', onClick: undo } });
  });
  return { undo, item: screen.getByText('Panel deleted').closest('.toast')! };
}

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const focus = (name: string) => act(() => screen.getByRole('button', { name }).focus());
const expectPresent = () => expect(screen.getByText('Panel deleted')).toBeInTheDocument();
const expectDismissed = () => expect(screen.queryByText('Panel deleted')).not.toBeInTheDocument();

describe('error notices', () => {
  it('shares a visible error across its callers without merging unrelated failures', () => {
    const first = new Error('offline');
    const second = new Error('offline');
    const ids = () => useToasts.getState().items.map((item) => item.id);
    toastError(first);
    toastError(first);
    toastError(second);
    expect(ids()).toHaveLength(2);
    const other = ids()[1];
    dismissErrorToast(first);
    expect(ids()).toEqual([other]);
    toastError(first);
    expect(ids()).toHaveLength(2);
    advance(7000);
    expect(ids()).toEqual([]);
    toastError(first);
    expect(ids()).toHaveLength(1);
  });
});

describe('consecutive notices', () => {
  it('keeps the original error and one dismissible confirmation across repeated copies', () => {
    const failure = new Error('Save failed');
    toastError(failure);
    const id = toast('Copied');
    for (let i = 0; i < 4; i++) expect(toast('Copied')).toBe(id);
    expect(useToasts.getState().items).toMatchObject([
      { kind: 'error', text: failure.message },
      { kind: 'info', text: 'Copied', id },
    ]);
    useToasts.getState().dismiss(id);
    expect(useToasts.getState().items).toHaveLength(1);
    dismissErrorToast(failure);
    expect(useToasts.getState().items).toHaveLength(0);
    expect(toast('Copied')).not.toBe(id);
  });

  it('refreshes the running timer from the latest call without extending earlier notices', () => {
    toast('Saved');
    const id = toast('Copied');
    advance(3400);
    expect(toast('Copied', { duration: 1000 })).toBe(id);
    advance(999);
    expect(useToasts.getState().items).toMatchObject([{ id, duration: 1000 }]);
    advance(1);
    expect(useToasts.getState().items).toHaveLength(0);
  });

  it('keeps separate actions and nonconsecutive plain notices with matching text', () => {
    const first = vi.fn();
    const second = vi.fn();
    render(<Toaster />);
    act(() => {
      toast('Deleted');
      toast('Deleted', { action: { label: 'Undo', onClick: first } });
      toast('Deleted', { action: { label: 'Undo', onClick: second } });
      toast('Deleted');
    });
    const [undoFirst, undoSecond] = screen.getAllByRole('button', { name: 'Undo' });
    fireEvent.click(undoSecond);
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    fireEvent.click(undoFirst);
    expect(first).toHaveBeenCalledOnce();
    expect(screen.getAllByText('Deleted')).toHaveLength(2);
  });

  it('preserves focus and the paused timer when a held confirmation repeats', () => {
    render(<Toaster />);
    act(() => {
      toast('Copied');
    });
    const close = screen.getByRole('button', { name: '关闭' });
    focus('关闭');
    act(() => {
      toast('Copied');
    });
    advance(4000);
    expect(close).toHaveFocus();
    act(() => close.blur());
    advance(2499);
    expect(close).toBeInTheDocument();
    advance(1);
    expect(close).not.toBeInTheDocument();
  });
});

describe('toast keyboard and pointer timing', () => {
  it('resumes a held notice when it moves to another dialog', async () => {
    const { item } = showUndo();
    fireEvent.mouseEnter(item);
    const dialog = document.createElement('div');
    dialog.className = 'dialog-frame';
    try {
      await act(async () => document.body.append(dialog));
      expect(dialog).toContainElement(screen.getByText('Panel deleted'));
      advance(2499);
      expectPresent();
      advance(1);
      expectDismissed();
    } finally {
      dialog.remove();
    }
  });

  it('preserves the default action timeout when there is no interaction', () => {
    showUndo();
    advance(5999);
    expectPresent();
    advance(1);
    expectDismissed();
  });

  it('keeps a keyboard-focused action available until it is activated', () => {
    const { undo } = showUndo();
    focus('Undo');
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();

    advance(7000);
    expectPresent();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledOnce();
    expectDismissed();
  });

  it('does not resume while focus moves between its buttons, then resumes on leaving', () => {
    showUndo();
    focus('Undo');
    focus('关闭');
    expect(screen.getByRole('button', { name: '关闭' })).toHaveFocus();
    advance(7000);
    expectPresent();

    focus('Outside');
    expect(screen.getByRole('button', { name: 'Outside' })).toHaveFocus();
    advance(2499);
    expectPresent();
    advance(1);
    expectDismissed();
  });

  it('keeps the timer paused when the pointer leaves a focused toast', () => {
    const { item } = showUndo();
    fireEvent.mouseEnter(item);
    focus('Undo');
    fireEvent.mouseLeave(item);
    advance(7000);
    expectPresent();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();

    focus('关闭');
    focus('Outside');
    advance(2500);
    expectDismissed();
  });

  it('keeps the timer paused when focus leaves a hovered toast', () => {
    const { item } = showUndo();
    fireEvent.mouseEnter(item);
    focus('Undo');
    focus('关闭');
    focus('Outside');
    advance(7000);
    expectPresent();

    fireEvent.mouseLeave(item);
    advance(2499);
    expectPresent();
    advance(1);
    expectDismissed();
  });
});
