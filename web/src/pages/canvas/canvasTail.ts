import type Konva from 'konva';

type Tip = [number, number];

/** The tip is above all artwork, in the same coordinate space as its letter group. */
export function followBubble(
  body: Konva.Group,
  handle: Konva.Circle,
  origin: Tip,
  tip: Tip,
  preview: (tip: Tip | null) => void,
) {
  // Observe position changes also made by long-press touch moves and their rollback.
  const follow = () => {
    handle.position({ x: tip[0] + (body.x() - origin[0]), y: tip[1] + (body.y() - origin[1]) });
  };
  const move = () => preview([Math.round(handle.x()), Math.round(handle.y())]);
  const stop = () => preview(null);
  if (!handle.isDragging()) follow();
  body.on('xChange yChange', follow);
  handle.on('dragmove', move);
  handle.on('dragend', stop);
  return () => {
    body.off('xChange yChange', follow);
    handle.off('dragmove', move);
    handle.off('dragend', stop);
    stop();
  };
}
