import { act, fireEvent, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useCanvasZoom } from './useCanvasZoom';

function mount(focus?: number[], innerWidth = 320) {
  const viewport = document.createElement('div');
  viewport.style.padding = '24px';
  Object.defineProperties(viewport, {
    clientWidth: { value: innerWidth + 48 },
    clientHeight: { value: 368 },
  });
  const { result } = renderHook(() => useCanvasZoom(800, focus));
  act(() => result.current.setViewport(viewport));
  const zoom = (by: number) => act(() => result.current.zoom(by));
  return { viewport, zoom, result };
}

describe('canvas view while magnifying', () => {
  it('keeps the selected right-hand caption on screen through repeated zooms and reset', () => {
    const { result, viewport, zoom } = mount([532, 2400, 788, 2490]);
    viewport.scrollTop = 860;
    fireEvent.scroll(viewport);
    for (let i = 0; i < 5; i++) zoom(0.1);
    expect(result.current.scale).toBe(0.9);
    const [left, top, right, bottom] = result.current.visibleBox()!;
    expect(left).toBeLessThanOrEqual(532);
    expect(right).toBeGreaterThanOrEqual(788);
    expect((top + bottom) / 2).toBeCloseTo(2445);
    act(() => result.current.resetZoom());
    expect(viewport.scrollLeft).toBe(0);
    expect(viewport.scrollTop).toBeCloseTo(818);
  });

  it('uses the current pan even before the scroll event and leaves a distant selection alone', () => {
    const { viewport, zoom } = mount([540, 2200, 770, 2290]);
    zoom(0.4);
    expect(viewport.scrollTop).toBe(0);
    expect(viewport.scrollLeft).toBe(160);
    viewport.scrollLeft = 260;
    viewport.scrollTop = 800;
    zoom(0.2);
    expect(viewport.scrollLeft).toBeCloseTo(365);
    expect(viewport.scrollTop).toBeCloseTo(1040);
  });

  it('retains the detail being inspected within a large picture', () => {
    const { viewport, zoom } = mount([0, 170, 800, 1600]);
    zoom(0.6);
    viewport.scrollTop = 300;
    viewport.scrollLeft = 50;
    zoom(0.2);
    expect(viewport.scrollTop).toBeCloseTo(392);
    expect(viewport.scrollLeft).toBeCloseTo(92);
  });

  it('centres a narrow sheet until it overflows, keeping the heading in view', () => {
    const { viewport, zoom } = mount(undefined, 640);
    zoom(0.1);
    expect(viewport.scrollLeft).toBe(0);
    zoom(0.3);
    expect(viewport.scrollLeft).toBe(80);
    expect(viewport.scrollTop).toBe(0);
  });
});
