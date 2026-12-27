import type Konva from 'konva';

const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

type Box = [number, number, number, number];
type Bounds = { x: number; y: number; width: number; height: number };

/** Konva passes absolute screen coordinates, including the current canvas zoom. */
export function limitLetterResize<T extends Bounds>(previous: T, next: T, scale: number): T {
  const min = 24 * scale;
  const result = { ...next };
  for (const [size, origin] of [
    ['width', 'x'],
    ['height', 'y'],
  ] as const) {
    const limit = Math.min(previous[size], min);
    if (next[size] >= limit) continue;
    // Interpolate back to the limit, keeping the opposite edge (or Alt center) still.
    const ratio = (previous[size] - limit) / (previous[size] - next[size]);
    result[origin] = previous[origin] + ratio * (next[origin] - previous[origin]);
    result[size] = limit;
  }
  return result;
}

/** The resize target is a rectangle in the draggable letter group's local coordinates. */
export function resizedLetterBox(start: Box, node: Konva.Node): Box {
  const [left, top, right, bottom] = start;
  const x = close(node.x(), 0) ? left : left + node.x();
  const y = close(node.y(), 0) ? top : top + node.y();
  const box: Box = [x, y, x + (right - left) * node.scaleX(), y + (bottom - top) * node.scaleY()];
  // Matrix multiplication can perturb the stationary edges by a fraction of a pixel.
  return box.map((v, i) => {
    if (close(v, start[i])) return start[i];
    return close(v, Math.round(v)) ? Math.round(v) : v;
  }) as Box;
}

/** A programmatic stopDrag has no release event. Roll the Konva preview
 * back before the next pointer move without adding an undo entry. */
export function commitDrag({ target, evt }: Konva.KonvaEventObject<Event>, x: number, y: number) {
  if (evt && evt.type !== 'touchcancel' && (!close(target.x(), x) || !close(target.y(), y)))
    return true;
  target.position({ x, y });
  return false;
}

/** stopTransform emits transformend without a release event. Also ignore a tap
 * on a handle, which otherwise freezes automatic crops or locks lettering. */
export function commitTransform(
  { target, evt }: Konva.KonvaEventObject<Event>,
  x: number,
  y: number,
  rotation = 0,
) {
  const unchanged =
    close(target.x(), x) &&
    close(target.y(), y) &&
    close(target.scaleX(), 1) &&
    close(target.scaleY(), 1) &&
    close((target.rotation() - rotation) % 360, 0);
  if (evt && evt.type !== 'touchcancel' && !unchanged) return true;
  target.setAttrs({ x, y, rotation, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 });
  return false;
}
