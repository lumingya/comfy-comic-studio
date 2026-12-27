import type Konva from 'konva';
import { expect, it, vi } from 'vitest';
import { commitTransform } from './canvasTransform';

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
