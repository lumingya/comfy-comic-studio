import { isCancelledError } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, X } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';
import { ApiError } from '../api/client';
import { topDialog, usePortalHost } from './topLayer';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
  action?: ToastAction;
  duration: number;
}

export interface ToastOptions {
  /** A button in the toast, e.g. "Undo" after a destructive action. */
  action?: ToastAction;
  /** Milliseconds before it hides (hovering or keyboard focus pauses the timer). */
  duration?: number;
}

interface ToastState {
  items: Toast[];
  push: (text: string, kind?: Toast['kind'], options?: ToastOptions) => number;
  dismiss: (id: number) => void;
  hold: (id: number) => void;
  release: (id: number) => void;
}

let seq = 0;
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function cancelTimer(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

function schedule(id: number, ms: number) {
  cancelTimer(id);
  timers.set(
    id,
    setTimeout(() => useToasts.getState().dismiss(id), ms),
  );
}

export const useToasts = create<ToastState>((set, get) => ({
  items: [],
  push: (text, kind = 'info', options = {}) => {
    const duration = options.duration ?? (options.action ? 6000 : kind === 'error' ? 7000 : 3500);
    const { items } = get();
    const last = items.at(-1);
    if (
      kind === 'info' &&
      !options.action &&
      last?.kind === 'info' &&
      !last.action &&
      last.text === text
    ) {
      // Keep the same button and refresh only a running timer, never a held one.
      if (timers.has(last.id)) schedule(last.id, duration);
      if (last.duration !== duration) {
        set({ items: [...items.slice(0, -1), { ...last, duration }] });
      }
      return last.id;
    }
    const id = ++seq;
    set({ items: [...items.slice(-3), { id, text, kind, action: options.action, duration }] });
    schedule(id, duration);
    return id;
  },
  dismiss: (id) => {
    cancelTimer(id);
    const items = get().items;
    if (items.some((t) => t.id === id)) set({ items: items.filter((t) => t.id !== id) });
  },
  hold: cancelTimer,
  release: (id) => {
    if (get().items.some((t) => t.id === id)) schedule(id, 2500);
  },
}));

export const toast = (text: string, options?: ToastOptions) =>
  useToasts.getState().push(text, 'info', options);

// Several callers can be awaiting one failed request. Keep independent errors
// distinct, even if their translated messages are identical.
const errorToasts = new WeakMap<Error, number>();

export function dismissErrorToast(error: unknown): void {
  if (!(error instanceof Error)) return;
  const id = errorToasts.get(error);
  if (id !== undefined) {
    errorToasts.delete(error);
    useToasts.getState().dismiss(id);
  }
}

export function toastError(error: unknown): void {
  if (isCancelledError(error) && error.silent) return;
  const notices = useToasts.getState();
  if (error instanceof Error) {
    const current = errorToasts.get(error);
    if (current !== undefined && notices.items.some((item) => item.id === current)) return;
  }
  const text =
    error instanceof ApiError || error instanceof Error ? error.message : String(error ?? '');
  const id = notices.push(text || 'Error', 'error');
  if (error instanceof Error) errorToasts.set(error, id);
}

function noticeHost() {
  const dialog = topDialog();
  const frames = (dialog ?? document.body).querySelectorAll<HTMLElement>(':scope > .dialog-frame');
  return frames[frames.length - 1] ?? dialog;
}

export function Toaster() {
  const { t } = useTranslation();
  const { items, dismiss, hold, release } = useToasts();
  const hovered = useRef<number | null>(null);
  const focused = useRef<number | null>(null);
  const host = usePortalHost(noticeHost, items.length > 0);
  // Changing portal hosts removes the old buttons without a blur or mouseleave.
  useLayoutEffect(
    () => () => {
      if (hovered.current !== null) release(hovered.current);
      if (focused.current !== null) release(focused.current);
      hovered.current = focused.current = null;
    },
    [host, release],
  );
  const list = (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((item) => (
        <div
          key={item.id}
          className={`toast ${item.kind}`}
          role={item.kind === 'error' ? 'alert' : undefined}
          onMouseEnter={() => {
            hovered.current = item.id;
            hold(item.id);
          }}
          onMouseLeave={(event) => {
            if (hovered.current === item.id) hovered.current = null;
            if (!event.currentTarget.contains(event.currentTarget.ownerDocument.activeElement)) {
              release(item.id);
            }
          }}
          onFocus={() => {
            focused.current = item.id;
            hold(item.id);
          }}
          onBlur={(event) => {
            if (focused.current === item.id) focused.current = null;
            if (!event.currentTarget.contains(event.relatedTarget) && hovered.current !== item.id) {
              release(item.id);
            }
          }}
        >
          <span className="toast-icon" aria-hidden>
            {item.kind === 'error' ? <CircleAlert size={16} /> : <CircleCheck size={16} />}
          </span>
          <span className="toast-text">{item.text}</span>
          {item.action ? (
            <button
              className="toast-action"
              onClick={() => {
                item.action?.onClick();
                dismiss(item.id);
              }}
            >
              {item.action.label}
            </button>
          ) : null}
          <button
            className="toast-close"
            aria-label={t('common.close')}
            onClick={() => dismiss(item.id)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
  return host ? createPortal(list, host) : list;
}
