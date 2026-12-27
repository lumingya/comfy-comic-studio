import { Group } from 'konva/lib/Group';
import { Circle } from 'konva/lib/shapes/Circle';
import { expect, it, vi } from 'vitest';
import { followBubble } from './canvasTail';

it('keeps the handle above the real bubble during touch translation and rollback', () => {
  const group = new Group({ x: 56, y: 222 });
  const handle = new Circle();
  const preview = vi.fn();
  const detach = followBubble(group, handle, [56, 222], [281, 448], preview);
  group.position({ x: 80, y: 255 });
  expect(handle.position()).toEqual({ x: 305, y: 481 });
  group.position({ x: 56, y: 222 });
  expect(handle.position()).toEqual({ x: 281, y: 448 });
  expect(preview).not.toHaveBeenCalled();
  detach();
  group.position({ x: 40, y: 90 });
  expect(handle.position()).toEqual({ x: 281, y: 448 });
});

it('previews a rounded pointer until release and leaves no listeners on the previous selection', () => {
  const group = new Group({ x: 18, y: 200 });
  const handle = new Circle();
  const preview = vi.fn();
  const detach = followBubble(group, handle, [18, 200], [180, 312], preview);
  handle.position({ x: 22.75, y: 240.1 });
  handle.fire('dragmove');
  expect(preview).toHaveBeenLastCalledWith([23, 240]);
  handle.fire('dragend');
  expect(preview).toHaveBeenLastCalledWith(null);
  detach();
  preview.mockClear();
  handle.fire('dragmove');
  handle.fire('dragend');
  expect(preview).not.toHaveBeenCalled();
});

it('keeps the tip fixed after a resize takes the left edge past the old position', () => {
  const group = new Group({ x: 70, y: 220 });
  const handle = new Circle();
  const release = followBubble(group, handle, [70, 220], [180, 312], vi.fn());
  group.position({ x: 18, y: 200 });
  release();
  const detach = followBubble(group, handle, [18, 200], [180, 312], vi.fn());
  expect(handle.position()).toEqual({ x: 180, y: 312 });
  detach();
});
