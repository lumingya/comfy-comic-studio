import type Konva from 'konva';

const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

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
