import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { Selection } from '../../app/selection';
import { useDesktopSelection, type DesktopContext } from '../../app/useDesktopSelection';
import { useContextMenu } from '../../components/ContextMenu';
import { moveId, PAGE_SIZE } from './queueView';
import type { AssemblyActions } from './assemblyActions';
import type { Task } from './assemblyTasks';

interface Drag {
  id: string;
  title: string;
  x: number;
  y: number;
  target: string | null;
  after: boolean;
}

// Native Tab scrolling treats the area behind the sticky bars as visible.
function revealTaskControl(target: HTMLElement) {
  const bounds = target.getBoundingClientRect();
  if (!bounds.height) return;
  const selection = target
    .closest('.production-cards, .production-pager')
    ?.closest('.assembly-workshop')
    ?.querySelector('.production-selection');
  // Reserve the pinned height, not the bar's current offset while it is still in flow.
  const top =
    (document.getElementById('topbar')?.getBoundingClientRect().bottom ?? 0) +
    (selection?.getBoundingClientRect().height ?? 0);
  const bottom = document.getElementById('statusbar')?.getBoundingClientRect().top ?? innerHeight;
  const gap = 8;
  const toStart = Math.floor(bounds.top - top - gap);
  const toEnd = Math.ceil(bounds.bottom - bottom + gap);
  // Align the start of an expanded card if the whole thing can't fit.
  const offset = toStart < 0 ? toStart : Math.min(toStart, Math.max(0, toEnd));
  if (offset) window.scrollBy({ top: offset, behavior: 'instant' });
}

export function onTaskFocus({ currentTarget, target }: FocusEvent<HTMLElement>) {
  if (target.matches('.production-cards') || !currentTarget.contains(target)) return;
  requestAnimationFrame(() => {
    if (document.activeElement === target && target.matches(':focus-visible'))
      revealTaskControl(target);
  });
}

export function useAssemblyInteraction(
  tasks: Task[],
  taskIds: string[],
  selection: Selection,
  menu: ReturnType<typeof useContextMenu<DesktopContext>>,
  actions: AssemblyActions,
  requestedTask: string,
  pinned = false,
  onExit = selection.clear,
) {
  const [page, setPage] = useState<number | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const { removeTasks, reorder } = actions;
  const located = useRef('');
  useEffect(() => {
    if (!requestedTask || located.current === requestedTask) return;
    const index = taskIds.indexOf(requestedTask);
    if (index >= 0) setPage(Math.floor(index / PAGE_SIZE));
  }, [requestedTask, taskIds]);
  useEffect(() => {
    if (!requestedTask || located.current === requestedTask) return;
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-production-task]')).find(
      (node) => node.dataset.productionTask === requestedTask,
    );
    if (!card) return;
    card.scrollIntoView?.({ block: 'nearest' });
    card.focus();
    const details = card.querySelector('details');
    if (details) details.open = true;
    located.current = requestedTask;
  }, [requestedTask, page, tasks]);

  // A newly assembled task lands at the end: show the newest page again (legacy taskPage = ∞).
  const count = useRef(tasks.length);
  useEffect(() => {
    if (tasks.length > count.current) setPage(null);
    count.current = tasks.length;
  }, [tasks.length]);
  useEffect(() => {
    document.body.classList.toggle('production-reordering', !!drag);
    return () => document.body.classList.remove('production-reordering');
  }, [drag]);

  // In temporary selection mode both the bulk bar and the last checkbox
  // disappear on clear. Move focus before their DOM nodes are detached.
  const exitSelection = () => {
    const active = document.activeElement;
    const bar = active?.closest('.production-selection');
    if (bar) {
      const top = bar.getBoundingClientRect().bottom;
      const cards = Array.from(
        bar.parentElement?.querySelectorAll<HTMLElement>('[data-production-task]') ?? [],
      );
      const visible = cards.find((card) => card.getBoundingClientRect().bottom > top);
      (visible ?? cards[0])?.focus({ preventScroll: true });
    } else if (active?.matches('.production-select-task input')) {
      active.closest<HTMLElement>('[data-production-task]')?.focus({ preventScroll: true });
    }
    onExit();
  };
  const toggleTask = (id: string) => {
    if (!pinned && selection.ids.length === 1 && selection.has(id)) exitSelection();
    else selection.toggle(id);
  };
  const desktop = useDesktopSelection({
    itemAttribute: 'data-selection-id',
    selection,
    enabled: true,
    pinned,
    marqueeFromBlankOnly: true,
    escapeFromFields: true,
    keepItemFocus: true,
    contextOpen: !!menu.state,
    onExit: exitSelection,
    onOpen: () => {},
    onDelete: (ids) => {
      void removeTasks(ids);
    },
    onContext: menu.openAt,
    onCloseContext: menu.close,
  });
  useLayoutEffect(() => {
    // Adding/removing the selection bar can move the focused card without a focus event.
    const current = document.activeElement;
    if (
      current instanceof HTMLElement &&
      current !== desktop.ref.current &&
      desktop.ref.current?.contains(current) &&
      current.matches(':focus-visible')
    )
      revealTaskControl(current);
  }, [selection.ids.length, pinned, desktop.ref]);
  // Only explicit paging moves focus. Background updates must leave the editor alone.
  const focusFirst = useRef(false);
  const goToPage = (index: number) => {
    focusFirst.current = true;
    setPage(index);
  };
  useLayoutEffect(() => {
    if (!focusFirst.current) return;
    focusFirst.current = false;
    const first = desktop.ref.current?.querySelector<HTMLElement>('[data-production-task]');
    if (first) {
      first.focus({ preventScroll: true });
      revealTaskControl(first);
    }
  }, [page, desktop.ref]);
  // Right-click on the empty part of the list: the page menu (legacy productionContextItems).
  const onContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    desktop.onContextMenu(e);
    if (e.defaultPrevented || !(e.target instanceof Element)) return;
    if (e.target.closest('input,textarea,select,[contenteditable="true"]')) return;
    e.preventDefault();
    menu.openAt(e.clientX, e.clientY, { ids: [], target: e.currentTarget });
  };

  // ---------------------------------------------------------------- drag to reorder
  const onGripDown = (e: ReactPointerEvent<HTMLElement>, task: Task) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const grip = e.currentTarget;
    const { pointerId, clientX, clientY } = e;
    const fromHandle = grip.matches('.production-grip');
    // Native selection can start before the lifted-card class reaches the DOM.
    // Prevent it at press time so a canceled drag can be retried from the title.
    e.preventDefault();
    if (fromHandle) {
      e.stopPropagation();
    }
    grip.setPointerCapture(e.pointerId);
    let state: Drag = {
      id: task.album.id!,
      title: task.album.title,
      x: e.clientX,
      y: e.clientY,
      target: null,
      after: false,
    };
    let active = false;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!active) {
        if (Math.hypot(ev.clientX - clientX, ev.clientY - clientY) < 6) return;
        active = true;
        document.getSelection()?.removeAllRanges();
        menu.close();
      }
      const hit = document
        .elementFromPoint(ev.clientX, ev.clientY)
        ?.closest<HTMLElement>('[data-production-task]');
      const target = hit && hit.dataset.productionTask !== state.id ? hit : null;
      const box = target?.getBoundingClientRect();
      state = {
        ...state,
        x: ev.clientX,
        y: ev.clientY,
        target: target?.dataset.productionTask ?? null,
        after: box ? ev.clientY > box.top + box.height / 2 : false,
      };
      setDrag(state);
    };
    const end = (drop: boolean) => {
      document.removeEventListener('keydown', key, true);
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', cancel);
      grip.removeEventListener('lostpointercapture', cancel);
      if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
      setDrag(null);
      if (active && drop && state.target)
        reorder(moveId(taskIds, state.id, state.target, state.after));
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    };
    document.addEventListener('keydown', key, true);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', cancel);
    grip.addEventListener('lostpointercapture', cancel);
  };

  return {
    page,
    goToPage,
    drag,
    desktop,
    onContextMenu,
    onGripDown,
    toggleTask,
    clearSelection: pinned ? selection.clear : exitSelection,
  };
}
