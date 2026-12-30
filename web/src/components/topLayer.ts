import { useEffect, useState, type KeyboardEvent, type SyntheticEvent } from 'react';

function isModal(d: HTMLDialogElement) {
  try {
    return d.matches(':modal');
  } catch {
    return true; // engines without :modal (jsdom): treat every open <dialog> as modal
  }
}

/**
 * The topmost open modal `<dialog>` (the reader, 新建生成任务, …), or undefined.
 *
 * A modal dialog sits in the browser's top layer and makes the rest of the page inert, so toasts,
 * confirmations and menus portalled to `<body>` would render *behind* it and could not be clicked
 * (legacy moved `#toasts` into the open dialog for the same reason).
 */
export function topDialog(): HTMLElement | undefined {
  if (typeof document === 'undefined') return undefined;
  const open = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].filter(isModal);
  return open.at(-1);
}

/** Follow portals appearing and disappearing inside the browser's top layer. */
export function usePortalHost(resolve: () => HTMLElement | undefined, active: boolean) {
  const [host, setHost] = useState(() => (active ? resolve() : undefined));
  useEffect(() => {
    if (!active) return;
    const update = () => setHost(resolve());
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    return () => observer.disconnect();
  }, [active, resolve]);
  // Resolve synchronously on the first open render. A portal briefly mounted outside an
  // existing native modal is inert and its autofocus can be refused by the browser.
  // Keep the same portal during the exit animation. Moving it to body on close
  // unmounts the old focus scope before it receives the caller's restore handler.
  return active ? resolve() : host?.isConnected ? host : undefined;
}

/** {@link topDialog}, kept up to date while `active` (dialogs opening / closing). */
export function useTopDialog(active = true): HTMLElement | undefined {
  return usePortalHost(topDialog, active);
}

/**
 * True when a `cancel` event belongs to the dialog it is handled on (Escape pressed there).
 *
 * `cancel` also fires, *bubbling*, on an `<input type="file">` whose picker was dismissed, and
 * React re-dispatches a nested dialog's `cancel` to the outer dialog's `onCancel`. Without this
 * check, pressing 取消 in the file picker of 版式 → 导入 closed the presentation drawer.
 */
export function ownCancel(e: SyntheticEvent): boolean {
  return e.target === e.currentTarget;
}

/** Close one layer at a time when an in-dialog panel or an unsaved draft owns dismissal. */
export function dialogDismissal(keepOpen: boolean, dismiss: () => void) {
  return {
    onKeyDown(e: KeyboardEvent<HTMLDialogElement>) {
      // A second native close request can be non-cancelable. Handle Escape
      // before that happens, leaving child dialogs and menus alone.
      if (
        (!keepOpen && !e.repeat) ||
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        e.nativeEvent.isComposing ||
        !(e.target instanceof Element) ||
        e.target.closest(
          'dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
        ) !== e.currentTarget
      )
        return;
      e.preventDefault();
      if (!e.repeat) dismiss();
    },
    onCancel(e: SyntheticEvent<HTMLDialogElement>) {
      if (!ownCancel(e)) return;
      e.preventDefault();
      // Platform back gestures can bypass keydown and force the modal closed.
      if (keepOpen && !e.cancelable) {
        const dialog = e.currentTarget;
        dialog.addEventListener(
          'close',
          () => {
            if (dialog.isConnected && !dialog.open) dialog.showModal();
          },
          { once: true },
        );
      }
      dismiss();
    },
  };
}
