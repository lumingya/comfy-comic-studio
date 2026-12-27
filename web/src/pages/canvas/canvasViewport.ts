/** The scrollable strip is surrounded by a gutter, outside the Konva stage. */
export function canvasSize(node: HTMLElement) {
  const style = getComputedStyle(node);
  const px = (value: string) => parseFloat(value) || 0;
  return {
    width: node.clientWidth - px(style.paddingLeft) - px(style.paddingRight),
    height: node.clientHeight - px(style.paddingTop) - px(style.paddingBottom),
  };
}

/** Read on demand so an insertion just after scrolling uses the current viewport. */
export function canvasWindow(node: HTMLElement | null, scale: number) {
  if (!node) return;
  const { width, height } = canvasSize(node);
  if (width <= 0 || height <= 0) return;
  const left = Math.max(0, node.scrollLeft);
  const top = Math.max(0, node.scrollTop);
  return [left / scale, top / scale, (left + width) / scale, (top + height) / scale] as const;
}

/** In artwork coordinates. A small visible selection is the subject of a zoom.
 * Don't chase a selection after the author has scrolled away or panned inside it. */
export function zoomAnchor(
  node: HTMLElement,
  scale: number,
  paperWidth: number,
  focus?: readonly number[],
) {
  const view = canvasWindow(node, scale);
  if (!view) return;
  const [left, top, right, bottom] = view;
  // Narrow artwork is centred in the track. Keep the top pinned on initial fit.
  const x = (left + Math.min(paperWidth, right)) / 2;
  const y = top > 0 ? (top + bottom) / 2 : null;
  if (!focus) return { x, y };
  const [l, t, r, b] = focus;
  if (r <= left || l >= right || b <= top || t >= bottom) return { x, y };
  return {
    x: r - l <= right - left ? (l + r) / 2 : x,
    y: b - t <= bottom - top ? (t + b) / 2 : y,
  };
}
