import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useMarquee } from './useMarquee';
import type { Selection } from './selection';
import { shortcutBlocked } from './shortcuts';

const EDITABLE = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])';
// <summary> and <label> have their own click behaviour (toggle the <details>, check the box):
// a card that contains them must not turn that click into a selection (and swallow it).  A
// reorder handle (⠿) starts its own drag, never the marquee.
const CONTROL = `${EDITABLE},button,a,[role="button"],summary,label,[data-reorder-handle]`;
const canSelect = (el: Element) =>
  !el.closest(EDITABLE) &&
  (!el.closest(CONTROL) ||
    !!el.closest(CONTROL)?.matches('[data-shelf-open],[data-selection-open]'));

export interface DesktopContext {
  ids: string[];
  focusId?: string;
  target: HTMLElement;
}
interface Options {
  itemAttribute?: string;
  marqueeFromBlankOnly?: boolean;
  escapeFromFields?: boolean;
  /** Lists whose items are Tab stops keep the current item when selecting or pressing Escape. */
  keepItemFocus?: boolean;
  /** A preview can close back onto the current selection without resetting its range anchor. */
  preserveSelectionOnOpen?: boolean;
  selection: Selection;
  enabled: boolean;
  pinned: boolean;
  contextOpen: boolean;
  onExit: () => void;
  onOpen: (id: string) => void;
  onDelete: (ids: string[]) => void;
  onContext: (x: number, y: number, target: DesktopContext) => void;
  onCloseContext: () => void;
}

/** Scoped desktop-list interaction adapter. Right-click targets are not persistent selection. */
export function useDesktopSelection(options: Options) {
  const ref = useRef<HTMLDivElement>(null);
  const attribute = options.itemAttribute ?? 'data-shelf-id';
  const itemSelector = `[${attribute}]`;
  const latest = useRef(options);
  latest.current = options;
  const [touch, setTouch] = useState(
    () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
  );
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const query = matchMedia('(pointer: coarse)');
    const update = () => setTouch(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const marquee = useMarquee({
    root: ref,
    itemAttribute: attribute,
    selection: options.selection,
    enabled: options.enabled,
    canStart: (target) =>
      canSelect(target) && (!options.marqueeFromBlankOnly || !target.closest(itemSelector)),
    onStart: options.onCloseContext,
  });
  const marqueeRef = useRef(marquee);
  marqueeRef.current = marquee;
  const focus = (el: HTMLElement | null = ref.current) => el?.focus({ preventScroll: true });
  const open = (id: string) => {
    const o = latest.current;
    o.onCloseContext();
    if (!o.preserveSelectionOnOpen || !o.selection.ids.length) {
      o.onExit();
      o.selection.anchorAt(id);
    }
    o.onOpen(id);
  };
  const context = (target: HTMLElement, x: number, y: number, extend = false) => {
    const o = latest.current,
      id = target.getAttribute(latest.current.itemAttribute ?? 'data-shelf-id') ?? undefined;
    let ids = [...o.selection.ids];
    if (id) {
      if (extend) {
        ids = [...new Set([...ids, id])];
        o.selection.replace(ids);
      } else if (!o.selection.has(id)) {
        o.onExit();
        ids = [id];
      }
      o.selection.anchorAt(id);
    }
    if (!ids.length) return false;
    focus(target);
    o.onContext(x, y, { ids, focusId: id, target });
    return true;
  };
  const actionsRef = useRef({ open, context });
  actionsRef.current = { open, context };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const o = latest.current,
        root = ref.current;
      const el = e.target instanceof Element ? e.target : document.activeElement;
      const escape = e.key === 'Escape';
      if (
        !o.enabled ||
        !root ||
        o.contextOpen ||
        shortcutBlocked(e, undefined, escape && o.escapeFromFields)
      )
        return;
      const item = el?.closest<HTMLElement>(`[${o.itemAttribute ?? 'data-shelf-id'}]`);
      const keyboardTarget = o.keepItemFocus && item && root.contains(item) ? item : root;
      if (escape && (o.selection.ids.length || o.pinned || marqueeRef.current.pending())) {
        e.preventDefault();
        e.stopPropagation();
        marqueeRef.current.cancel();
        o.onExit();
        if (root.contains(el)) focus(keyboardTarget);
        return;
      }
      if (marqueeRef.current.pending()) return;
      if (!root.contains(el) && !root.contains(document.activeElement)) return;
      const id = item?.getAttribute(latest.current.itemAttribute ?? 'data-shelf-id') ?? undefined;
      const consume = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
        consume();
        o.selection.all();
        focus(keyboardTarget);
      } else if (
        e.key === 'Delete' &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        o.selection.ids.length
      ) {
        consume();
        if (!e.repeat) o.onDelete(o.selection.ids);
      } else if (
        (e.key === ' ' || (e.key === 'Enter' && o.pinned && !e.altKey)) &&
        id &&
        el &&
        canSelect(el)
      ) {
        consume();
        if (!e.repeat) o.selection.click(id, e.shiftKey ? e : { ctrlKey: true });
        focus(item);
      } else if (
        e.key === 'Enter' &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !el?.closest(CONTROL)
      ) {
        const target = id || (o.selection.ids.length === 1 ? o.selection.ids[0] : null);
        if (target) {
          consume();
          if (!e.repeat) actionsRef.current.open(target);
        }
      } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        const target = item || root,
          rect = target.getBoundingClientRect();
        if (actionsRef.current.context(target, rect.left + 12, rect.top + 12)) consume();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return {
    ref,
    touch,
    snapshot: marquee.snapshot,
    onPointerDown: marquee.onPointerDown,
    onDragStartCapture: marquee.onDragStart,
    onClickCapture: (e: MouseEvent<HTMLDivElement>) => {
      const o = latest.current;
      if (
        !o.enabled ||
        e.button !== 0 ||
        !(e.target instanceof Element) ||
        !ref.current?.contains(e.target)
      )
        return;
      if (e.detail > 0 && marquee.consumeClick()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!canSelect(e.target)) return;
      const item = e.target.closest<HTMLElement>(itemSelector);
      const id = item?.getAttribute(attribute);
      if (!id) {
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey) o.onExit();
        focus();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.ctrlKey || e.metaKey || e.shiftKey || o.pinned) {
        o.selection.click(
          id,
          o.pinned && !e.ctrlKey && !e.metaKey && !e.shiftKey ? { ctrlKey: true } : e,
        );
        focus(o.keepItemFocus ? item : ref.current);
      } else open(id);
    },
    onContextMenu: (e: MouseEvent<HTMLDivElement>) => {
      if (
        !latest.current.enabled ||
        !(e.target instanceof Element) ||
        !ref.current?.contains(e.target) ||
        e.target.closest(EDITABLE)
      )
        return;
      const target = e.target.closest<HTMLElement>(itemSelector) || ref.current;
      if (target && context(target, e.clientX, e.clientY, e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
  };
}
