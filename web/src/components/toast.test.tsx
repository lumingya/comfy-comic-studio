import { act, fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissErrorToast, toast, toastError, Toaster, useToasts } from './toast';

const { readFileSync } = await vi.importActual<{
  readFileSync: (path: URL, encoding: 'utf8') => string;
}>('node:fs');
const moduleUrl = import.meta.url;
const overlayStyles = readFileSync(new URL('../styles/overlays.css', moduleUrl), 'utf8');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => {
    for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
  it('retains distinct failures and a held confirmation when ordinary notices overflow', () => {
    const held = toast('Reading');
    useToasts.getState().hold(held);
    for (let i = 0; i < 4; i++) toastError(new Error('Offline'));
    toast('First');
    toast('Second');
    render(
      <>
        <style>{overlayStyles}</style>
        <Toaster />
      </>,
    );
    expect(getComputedStyle(screen.getByRole('status')).overflow).toBe('auto');
    expect(useToasts.getState().items.map((item) => item.text)).toEqual([
      'Reading',
      'Offline',
      'Offline',
      'Offline',
      'Offline',
      'Second',
    ]);
    advance(7000);
    expect(useToasts.getState().items).toMatchObject([{ id: held }]);
  });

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

describe('embedded dialog notices', () => {
  // jsdom has no layout. Supply only the dimensions used to position the live toast stack.
  function showDialog(short: boolean) {
    vi.stubGlobal('innerHeight', short ? 320 : 900);
    let line = short ? 35 : 45;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('toasts')) {
        return Math.min(this.childElementCount * line, short ? 80 : 160);
      }
      if (this.classList.contains('dialog-frame')) {
        return short ? 272 : 480 + (this.querySelector<HTMLElement>('.toasts')?.offsetHeight ?? 0);
      }
      return 0;
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('toasts')) return new DOMRect(0, 148, 534, this.offsetHeight);
      const list = this.parentElement;
      if (!list || !this.classList.contains('toast')) return new DOMRect();
      const index = Array.from(list.children).indexOf(this);
      return new DOMRect(0, 148 + index * line - list.scrollTop, 534, line);
    });
    render(
      <>
        <style>{overlayStyles}</style>
        {createPortal(
          <div role="dialog" className="dialog-frame">
            <div className="dialog-body">
              <button onClick={() => toast('Copied')}>Copy</button>
            </div>
            <div className="dialog-foot">
              <button onClick={() => toastError(new Error('Save failed'))}>Save</button>
            </div>
          </div>,
          document.body,
        )}
        <Toaster />
      </>,
    );
    const frame = screen.getByRole('dialog');
    const body = frame.querySelector<HTMLElement>('.dialog-body')!;
    const stackHeight = () => frame.querySelector<HTMLElement>('.toasts')?.offsetHeight ?? 0;
    Object.defineProperties(body, {
      scrollHeight: { get: () => (body.querySelector('[data-loaded]') ? 930 : short ? 500 : 345) },
      clientHeight: { get: () => (short ? 138 - stackHeight() : 345) },
    });
    const rotate = () => {
      short = true;
      line = 35;
      vi.stubGlobal('innerHeight', 320);
      fireEvent(window, new Event('resize'));
    };
    return { frame, body, copy: screen.getByRole('button', { name: 'Copy' }), rotate };
  }

  it('grows downwards without moving copy or the footer, then restores the empty frame', () => {
    const { frame, copy } = showDialog(false);
    focus('Copy');
    act(() => toastError(new Error('Avoid failed')));
    const list = screen.getByRole('status');
    expect(frame).toContainElement(list);
    expect(getComputedStyle(list).order).toBe('2');
    const offset = () => frame.style.getPropertyValue('--notice-offset');
    expect(offset()).toBe('22.5px');
    for (let i = 0; i < 4; i++) fireEvent.click(copy);
    expect(screen.getAllByText('Copied')).toHaveLength(1);
    expect(offset()).toBe('45px');
    expect(copy).toHaveFocus();
    advance(3500);
    expect(offset()).toBe('22.5px');
    advance(3500);
    expect(offset()).toBe('');
    expect(frame.style.getPropertyValue('--notice-frame-height')).toBe('');
  });

  it('fits loaded conflicts before the first copy, even when the frame did not resize', async () => {
    const { frame, body } = showDialog(false);
    act(() => toastError(new Error('Avoid failed')));
    const list = screen.getByRole('status');
    expect(list).toHaveAttribute('data-after-footer');
    const details = document.createElement('div');
    details.dataset.loaded = 'true';
    body.append(details);
    await Promise.resolve();
    expect(list).not.toHaveAttribute('data-after-footer');
    expect(frame.style.getPropertyValue('--notice-frame-height')).toBe('1065px');
  });

  it('keeps the latest message visible when rotating into a short viewport', () => {
    const { copy, rotate } = showDialog(false);
    act(() => toastError(new Error('Avoid failed')));
    fireEvent.click(copy);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const list = screen.getByRole('status');
    expect(list.scrollTop).toBe(0);
    expect(list).toHaveAttribute('data-after-footer');
    rotate();
    expect(list).not.toHaveAttribute('data-after-footer');
    expect(list.scrollTop).toBe(25);
  });

  it('reveals the third notice and keyboard targets without scrolling the dialog body', () => {
    const { frame, body, copy } = showDialog(true);
    body.scrollTop = 80;
    act(() => toastError(new Error('Avoid failed')));
    fireEvent.click(copy);
    const list = screen.getByRole('status');
    expect(list.scrollTop).toBe(0);
    focus('Save');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(list.scrollTop).toBe(25);
    expect(list).not.toHaveAttribute('data-after-footer');
    expect(frame.style.getPropertyValue('--notice-offset')).toBe('');
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    const [first, , latest] = screen.getAllByRole('button', { name: '关闭' });
    act(() => first.focus());
    expect(list.scrollTop).toBe(0);
    act(() => latest.focus());
    expect(latest).toHaveFocus();
    expect(list.scrollTop).toBe(25);
    expect(body.scrollTop).toBe(80);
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
  it('moves a saved notice above drawer actions when a nested modal closes', async () => {
    const reader = document.createElement('dialog');
    reader.open = true;
    vi.spyOn(reader, 'matches').mockImplementation((selector) => selector === ':modal');
    const slot = document.createElement('div');
    slot.setAttribute('data-notice-slot', '');
    const nested = document.createElement('div');
    nested.className = 'dialog-frame';
    reader.append(slot, nested);
    document.body.append(reader);
    try {
      render(
        <>
          <style>{overlayStyles}</style>
          <Toaster />
        </>,
      );
      act(() => {
        toast('Saved');
      });
      expect(nested).toContainElement(screen.getByText('Saved'));
      await act(async () => nested.remove());
      expect(slot).toContainElement(screen.getByText('Saved'));
      expect(slot.querySelector('.toasts')).toHaveStyle({ position: 'static' });
      await act(async () => slot.remove());
      expect(reader).toContainElement(screen.getByText('Saved'));
    } finally {
      reader.remove();
    }
  });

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
