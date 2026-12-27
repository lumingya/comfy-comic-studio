import type Konva from 'konva';

const HOLD_MS = 360;
const SLOP = 7;

interface Gesture {
  touch: Touch;
  node: Konva.Node;
  timer?: number;
  origin?: { x: number; y: number };
  moved: boolean;
  pan: boolean;
}

/** Konva starts a drag as soon as a finger moves, preventing the native scroll.
 * Defer only touches on the artwork. Mouse, resize handles and tail tips keep
 * their normal Konva interactions. */
export function bindCanvasTouch(
  stage: Konva.Stage,
  transformer: Konva.Transformer,
  onBlank: () => void,
) {
  const root = stage.container();
  let gesture: Gesture | undefined;
  const abandon = () => {
    if (!gesture) return;
    const { node, origin, moved, timer } = gesture;
    window.clearTimeout(timer);
    if (moved && origin && node.getStage() === stage) node.absolutePosition(origin);
    gesture.pan = true;
    gesture.moved = false;
  };
  const activeDrag = () =>
    stage.findOne(
      (node: Konva.Node) =>
        (node.hasName('canvas-art') || node.hasName('canvas-tail')) && node.isDragging(),
    );
  const reset = () => {
    abandon();
    gesture = undefined;
    activeDrag()?.stopDrag();
    // The transformer listens for touchend globally, but misses touchcancel.
    // Terminate it before another swipe can commit the abandoned resize.
    transformer.stopTransform();
  };

  const start = (e: TouchEvent) => {
    if (gesture) {
      e.stopPropagation();
      abandon(); // A second finger releases the artwork, even during a move.
      return;
    }
    if (e.touches.length !== 1) {
      e.stopPropagation();
      transformer.stopTransform();
      return;
    }
    stage.setPointersPositions(e);
    const point = stage.getPointerPosition();
    if (!point) return;
    const hit = stage.getIntersection(point);
    const layer = hit?.findAncestor('.canvas-art', true);
    if (hit && !layer) return;
    e.stopPropagation();
    const current: Gesture = {
      touch: e.touches[0],
      node: layer ?? stage,
      moved: false,
      pan: false,
    };
    gesture = current;
    if (!layer?.draggable()) return;
    current.timer = window.setTimeout(() => {
      if (gesture !== current || current.pan || layer.getStage() !== stage) return;
      current.origin = layer.absolutePosition();
      layer.fire('tap', { evt: e }, true);
    }, HOLD_MS);
  };

  const move = (e: TouchEvent) => {
    if (!gesture) return;
    e.stopPropagation();
    if (gesture.pan) return;
    const { touch, node, origin } = gesture;
    const finger = e.touches[0];
    if (!finger || finger.identifier !== touch.identifier || !e.cancelable) return abandon();
    const dx = finger.clientX - touch.clientX;
    const dy = finger.clientY - touch.clientY;
    const distance = Math.hypot(dx, dy);
    if (!origin) {
      if (distance > SLOP) abandon();
      return;
    }
    if (node.getStage() !== stage || !node.draggable()) return abandon();
    e.preventDefault();
    if (!gesture.moved && distance < 3) return;
    gesture.moved = true;
    node.absolutePosition({ x: origin.x + dx, y: origin.y + dy });
  };

  const end = (e: TouchEvent) => {
    if (e.type === 'touchcancel') return reset();
    if (!gesture) return;
    e.stopPropagation();
    if (e.touches.length) return;
    const { node, origin, moved, pan, timer } = gesture;
    window.clearTimeout(timer);
    gesture = undefined;
    if (pan || node.getStage() !== stage) return;
    // Avoid a second, synthetic mouse selection after the tap.
    if (e.cancelable) e.preventDefault();
    if (node === stage) onBlank();
    else if (!origin) node.fire('tap', { evt: e }, true);
    else if (moved) {
      const final = node.absolutePosition();
      if (Math.hypot(final.x - origin.x, final.y - origin.y) < 1) node.absolutePosition(origin);
      else node.fire('dragend', { evt: e }, true);
    }
  };

  const escape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (!transformer.isTransforming() && !gesture?.origin && !activeDrag()) return;
    e.preventDefault();
    e.stopPropagation();
    reset();
  };
  root.addEventListener('touchstart', start, { capture: true, passive: true });
  root.addEventListener('touchmove', move, { capture: true, passive: false });
  root.addEventListener('touchend', end, { capture: true, passive: false });
  root.addEventListener('touchcancel', end, true);
  window.addEventListener('blur', reset);
  window.addEventListener('keydown', escape, true);
  return () => {
    reset();
    root.removeEventListener('touchstart', start, true);
    root.removeEventListener('touchmove', move, true);
    root.removeEventListener('touchend', end, true);
    root.removeEventListener('touchcancel', end, true);
    window.removeEventListener('blur', reset);
    window.removeEventListener('keydown', escape, true);
  };
}
