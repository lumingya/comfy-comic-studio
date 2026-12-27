const edge = 8;
const gap = 6;
const maxHeight = 340;

type Rect = Pick<DOMRect, 'top' | 'left' | 'height' | 'width'>;
type Line = Pick<DOMRect, 'top' | 'bottom' | 'left'>;

/** Prefer the space below the line. On short screens scroll the menu itself. */
export function completionLayout(view: Rect, line: Line, menu: Pick<Rect, 'width' | 'height'>) {
  const start = view.top + edge;
  const end = view.top + view.height - edge;
  const below = Math.max(start, line.bottom + gap);
  const above = Math.min(end, line.top - gap);
  const height = Math.min(menu.height, maxHeight);
  const flip = height > end - below && above - start > end - below;
  const room = Math.max(0, Math.floor(flip ? above - start : end - below));
  return {
    left: Math.max(
      view.left + edge,
      Math.min(line.left, view.left + view.width - menu.width - edge),
    ),
    top: flip ? above - Math.min(height, room) : below,
    maxHeight: Math.min(maxHeight, room),
  };
}

/** A soft keyboard can shrink and pan the visual viewport without resizing the window. */
export function placeCompletion(box: HTMLElement, line: Line, field: DOMRect) {
  const viewport = window.visualViewport;
  const view = {
    left: viewport?.offsetLeft ?? 0,
    top: viewport?.offsetTop ?? 0,
    width: viewport?.width ?? window.innerWidth,
    height: viewport?.height ?? window.innerHeight,
  };
  const clamp = (y: number) => Math.min(Math.max(y, field.top), field.bottom);
  box.style.setProperty('--completion-width', Math.max(0, view.width - 2 * edge) + 'px');
  const layout = completionLayout(
    view,
    {
      left: line.left,
      top: clamp(line.top),
      bottom: clamp(line.bottom),
    },
    {
      width: box.offsetWidth,
      // Measure all options, including any clipped by the previous placement.
      height: box.scrollHeight + box.offsetHeight - box.clientHeight,
    },
  );
  box.style.left = layout.left + 'px';
  box.style.top = layout.top + 'px';
  box.style.maxHeight = layout.maxHeight + 'px';
}

export function revealOption(box: HTMLElement) {
  const item = box.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!item) return;
  const bottom = item.offsetTop + item.offsetHeight;
  if (item.offsetTop < box.scrollTop || item.offsetHeight >= box.clientHeight)
    box.scrollTop = item.offsetTop;
  else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight;
}
