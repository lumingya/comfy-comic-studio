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
