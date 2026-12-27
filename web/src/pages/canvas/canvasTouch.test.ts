import type Konva from 'konva';
import { afterEach, expect, it, vi } from 'vitest';
import { bindCanvasTouch } from './canvasTouch';

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
});

function mount(target: 'layer' | 'handle' | 'blank' | 'missing' = 'layer') {
  vi.useFakeTimers();
  const root = document.createElement('div');
  const canvas = root.appendChild(document.createElement('canvas'));
  const stage = {
    container: () => root,
    getStage: () => stage,
    getPointerPosition: () => ({ x: 15, y: 30 }),
    setPointersPositions: vi.fn(),
    getIntersection: () =>
      target === 'blank' ? null : { findAncestor: () => (target === 'handle' ? null : node) },
    findOne: (test: (candidate: typeof node) => boolean) => (test(node) ? node : undefined),
    fire: vi.fn(),
  };
  let position = { x: 5, y: 15 };
  const node = {
    isDragging: vi.fn(() => false),
    hasName: vi.fn((name: string) => name === 'canvas-art'),
    stopDrag: vi.fn(),
    getStage: () => stage,
    draggable: () => target !== 'missing',
    absolutePosition: (value?: typeof position) => {
      if (value) position = value;
      return position;
    },
    fire: vi.fn(),
  };
  const transformer = { stopTransform: vi.fn(), isTransforming: vi.fn(() => false) };
  const onBlank = vi.fn();
  const detach = bindCanvasTouch(
    stage as unknown as Konva.Stage,
    transformer as unknown as Konva.Transformer,
    onBlank,
  );
  cleanups.push(detach);
  const native = vi.fn();
  canvas.addEventListener('touchstart', native);
  const send = (type: string, x = 15, y = 30, count = 1, cancelable = true) => {
    const touches = ['touchcancel', 'touchend'].includes(type)
      ? []
      : Array.from({ length: count }, (_, identifier) => ({ identifier, clientX: x, clientY: y }));
    const event = new TouchEvent(type, { bubbles: true, cancelable, touches: touches as Touch[] });
    canvas.dispatchEvent(event);
    return event;
  };
  send('touchstart');
  return { node, onBlank, send, native, detach, transformer, position: () => position };
}

it.each(['canvas-art', 'canvas-tail'])(
  'cancels a live %s drag on Escape or loss of focus',
  (name) => {
    const { node, send } = mount('handle');
    send('touchend');
    node.hasName.mockImplementation((value) => value === name);
    node.isDragging.mockReturnValue(true);
    const escape = (init: KeyboardEventInit = {}) =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, ...init }),
      );
    expect(escape({ isComposing: true })).toBe(true);
    expect(node.stopDrag).not.toHaveBeenCalled();
    expect(escape()).toBe(false);
    expect(node.stopDrag).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('blur'));
    expect(node.stopDrag).toHaveBeenCalledTimes(2);
    node.isDragging.mockReturnValue(false);
    expect(escape()).toBe(true);
  },
);

it('stops an abandoned handle resize on touch cancel, blur, or Escape only while editing', () => {
  const { transformer, send } = mount('handle');
  const escape = () =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
  expect(escape()).toBe(true);
  expect(transformer.stopTransform).not.toHaveBeenCalled();
  transformer.isTransforming.mockReturnValue(true);
  expect(escape()).toBe(false);
  expect(transformer.stopTransform).toHaveBeenCalledOnce();
  send('touchcancel');
  window.dispatchEvent(new Event('blur'));
  expect(transformer.stopTransform).toHaveBeenCalledTimes(3);
  send('touchstart', 20, 30, 2);
  expect(transformer.stopTransform).toHaveBeenCalledTimes(4);
});

it('lets native scrolling win over a hold across a panel without selecting it', () => {
  const { native, send, node, position } = mount();
  expect(native).not.toHaveBeenCalled();
  expect(send('touchmove', 15, 10).defaultPrevented).toBe(false);
  vi.advanceTimersByTime(600);
  send('touchmove', 15, -80);
  send('touchend');
  expect(node.fire).not.toHaveBeenCalled();
  expect(position()).toEqual({ x: 5, y: 15 });
});

it('selects just once on tap, clears on blank space and ignores the resize controls', () => {
  const tap = mount();
  tap.send('touchmove', 17, 31);
  expect(tap.send('touchend').defaultPrevented).toBe(true);
  vi.advanceTimersByTime(600);
  expect(tap.node.fire.mock.calls.map(([action]) => action)).toEqual(['tap']);
  const blank = mount('blank');
  blank.send('touchend');
  expect(blank.onBlank).toHaveBeenCalledOnce();
  const handle = mount('handle');
  handle.send('touchend');
  expect(handle.native).toHaveBeenCalledOnce();
  expect(handle.onBlank).not.toHaveBeenCalled();
});

it('moves from the original position in screen pixels, then commits one drag', () => {
  const { send, position, node } = mount();
  vi.advanceTimersByTime(410);
  expect(send('touchmove', 30, 36).defaultPrevented).toBe(true);
  send('touchmove', 40, 20);
  expect(position()).toEqual({ x: 30, y: 5 });
  expect(node.fire.mock.calls.map(([action]) => action)).toEqual(['tap']);
  send('touchend');
  expect(node.fire.mock.calls.map(([action]) => action)).toEqual(['tap', 'dragend']);
});

it.each(['cancel', 'second finger', 'blur', 'detach', 'browser scroll', 'back to start'])(
  'reverts the drag without creating an edit on %s',
  (reason) => {
    const { send, position, node, detach } = mount();
    vi.advanceTimersByTime(410);
    send('touchmove', 40, 20);
    if (reason === 'cancel') send('touchcancel');
    if (reason === 'second finger') send('touchstart', 10, 20, 2);
    if (reason === 'blur') window.dispatchEvent(new Event('blur'));
    if (reason === 'detach') detach();
    if (reason === 'browser scroll') send('touchmove', 40, 21, 1, false);
    if (reason === 'back to start') send('touchmove');
    send('touchend');
    expect(node.fire.mock.calls.map(([action]) => action)).toEqual(['tap']);
    expect(position()).toEqual({ x: 5, y: 15 });
  },
);

it('never arms a missing picture and cleans up pending timers', () => {
  const missing = mount('missing');
  const closed = mount();
  closed.detach();
  vi.advanceTimersByTime(500);
  missing.send('touchmove', 50, 90);
  missing.send('touchend');
  expect(missing.node.fire).not.toHaveBeenCalled();
  expect(closed.node.fire).not.toHaveBeenCalled();
  closed.send('touchstart');
  expect(closed.native).toHaveBeenCalledOnce();
});
