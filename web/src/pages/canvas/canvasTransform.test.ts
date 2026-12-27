import type Konva from 'konva';
import { expect, it, vi } from 'vitest';
import {
  commitDrag,
  commitTransform,
  limitLetterResize,
  resizedLetterBox,
} from './canvasTransform';

it.each([0.25, 0.65, 1, 1.5, 3])(
  'keeps the far edges fixed at the minimum size at zoom %s',
  (s) => {
    const previous = { x: 56 * s, y: -10 * s, width: 188 * s, height: 120 * s, rotation: 0 };
    const next = { x: 238 * s, y: 108 * s, width: 6 * s, height: 2 * s, rotation: 0 };
    const limit = limitLetterResize(previous, next, s);
    expect(limit.x + limit.width).toBeCloseTo(244 * s);
    expect(limit.y + limit.height).toBeCloseTo(110 * s);
    expect(limit.width).toBeCloseTo(24 * s);
    expect(limit.height).toBeCloseTo(24 * s);
    expect(limit.rotation).toBe(0);
    expect(limitLetterResize(limit, previous, s)).toEqual(previous);
  },
);

it('keeps centered resizes centered and does not enlarge an untouched narrow side', () => {
  const prev = { x: 12, y: 1, width: 80, height: 16 };
  const next = { x: 56, y: 1, width: -8, height: 16 };
  expect(limitLetterResize(prev, next, 1)).toEqual({ x: 40, y: 1, width: 24, height: 16 });
});

it('maps frame-local scaling to the original strip without moving untouched edges', () => {
  const target = {
    x: () => -20,
    y: () => 1e-10,
    scaleX: () => 1.1,
    scaleY: () => 1.5,
  } as Konva.Node;
  expect(resizedLetterBox([40, 725.5, 240, 825.5], target)).toEqual([20, 725.5, 240, 875.5]);
});

it.each([
  [undefined, 44, false],
  ['touchcancel', 51, false],
  ['mouseup', 32 + 1e-10, false],
  ['mouseup', 34, true],
  ['touchend', 51, true],
] as const)('commits a drag on %s at %s only after a real move and release', (type, x, moved) => {
  const node = { x: () => x, y: () => 91, position: vi.fn() };
  const event = {
    target: node,
    evt: type ? new Event(type) : undefined,
  } as unknown as Konva.KonvaEventObject<Event>;
  expect(commitDrag(event, 32, 91)).toBe(moved);
  if (moved) expect(node.position).not.toHaveBeenCalled();
  else expect(node.position).toHaveBeenCalledWith({ x: 32, y: 91 });
});

function release(type?: string, scale = 1, rotation = -15) {
  const target = {
    x: () => 32 + 1e-10,
    y: () => 91,
    scaleX: () => scale,
    scaleY: () => 1,
    rotation: () => rotation,
    setAttrs: vi.fn(),
  };
  const event = {
    target,
    evt: type ? new Event(type) : undefined,
  } as unknown as Konva.KonvaEventObject<Event>;
  return { apply: commitTransform(event, 32, 91, -15), restore: target.setAttrs };
}

it.each([undefined, 'touchcancel'])(
  'restores the original position, size and angle on %s',
  (type) => {
    const result = release(type, 1.35, 90);
    expect(result.apply).toBe(false);
    expect(result.restore).toHaveBeenCalledWith({
      x: 32,
      y: 91,
      scaleX: 1,
      scaleY: 1,
      rotation: -15,
      skewX: 0,
      skewY: 0,
    });
  },
);

it.each(['mouseup', 'touchend'])('ignores taps and preserves intentional edits on %s', (type) => {
  expect(release(type).apply).toBe(false);
  expect(release(type, 1, 345).apply).toBe(false);
  const resize = release(type, 0.88);
  expect(resize.apply).toBe(true);
  expect(resize.restore).not.toHaveBeenCalled();
  expect(release(type, 1, 90).apply).toBe(true);
});
