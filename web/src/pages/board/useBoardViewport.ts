import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react';

export function useBoardViewport(list: RefObject<HTMLDivElement | null>, hasPanels: boolean) {
  const toolbar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = toolbar.current;
    const rows = list.current;
    if (!bar || !rows) return;
    // Jump links run before paint. Measure once now and again when the controls wrap.
    const measure = () => {
      rows.style.setProperty('--board-tools-height', `${bar.offsetHeight}px`);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [list, hasPanels]);

  const onFocus = ({ target }: FocusEvent<HTMLElement>) => {
    if (target === list.current || target.matches('[data-board-panel]')) return;
    requestAnimationFrame(() => {
      if (document.activeElement !== target || !target.matches(':focus-visible')) return;
      const card = target.closest<HTMLElement>('[data-selection-id]');
      const strip = card?.parentElement;
      // A sliver of an image counts as visible to native Tab scrolling. Reveal its actions too.
      if (card && strip && strip.scrollWidth > strip.clientWidth) {
        const box = card.getBoundingClientRect();
        const outer = strip.getBoundingClientRect();
        const left = Math.floor(box.left - outer.left - 4);
        const right = Math.ceil(box.right - outer.right + 4);
        if (left < 0 || right > 0)
          strip.scrollBy({ left: left < 0 ? left : right, behavior: 'instant' });
      }
      const top =
        (document.getElementById('topbar')?.getBoundingClientRect().bottom ?? 0) +
        (toolbar.current?.offsetHeight ?? 0) +
        8;
      const bottom =
        (document.getElementById('statusbar')?.getBoundingClientRect().top ?? innerHeight) - 8;
      const bounds =
        card && card.offsetHeight <= bottom - top
          ? card.getBoundingClientRect()
          : target.getBoundingClientRect();
      const delta =
        bounds.top < top
          ? Math.floor(bounds.top - top)
          : Math.max(0, Math.ceil(bounds.bottom - bottom));
      if (bounds.height && delta) window.scrollBy({ top: delta, behavior: 'instant' });
    });
  };
  return { toolbar, onFocus };
}
