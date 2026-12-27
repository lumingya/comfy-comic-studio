import { describe, expect, it } from 'vitest';
import { completionLayout } from './completionLayout';

describe('variable completion placement', () => {
  it('fits above the cursor in landscape and aligns the right edge', () => {
    expect(
      completionLayout(
        { top: 0, left: 0, width: 844, height: 390 },
        { top: 200, bottom: 224, left: 765 },
        { width: 322, height: 468 },
      ),
    ).toEqual({ top: 8, left: 514, maxHeight: 186 });
  });
  it('keeps a short result below the cursor if it fits', () => {
    expect(
      completionLayout(
        { top: 0, left: 0, width: 390, height: 680 },
        { top: 400, bottom: 419, left: 128 },
        { width: 374, height: 76 },
      ),
    ).toMatchObject({ top: 425, left: 8 });
  });
  it('uses the panned area above a software keyboard and caps long menus', () => {
    for (const view of [
      { top: 165, left: 47, width: 320, height: 248 },
      { top: 0, left: 0, width: 844, height: 390 },
      { top: 0, left: 0, width: 1520, height: 1080 },
    ]) {
      for (const fraction of [0, 0.2, 0.5, 0.75, 1]) {
        for (const height of [78, 480]) {
          const y = view.top + (view.height - 24) * fraction;
          const menu = { width: Math.min(425, view.width - 16), height };
          const line = { top: y, bottom: y + 24, left: view.left + view.width - 5 };
          const pos = completionLayout(view, line, menu);
          const end = pos.top + Math.min(pos.maxHeight, height);
          expect(pos.top).toBeGreaterThanOrEqual(view.top + 8);
          expect(end).toBeLessThanOrEqual(view.top + view.height - 8);
          expect(pos.left).toBeGreaterThanOrEqual(view.left + 8);
          expect(pos.left + menu.width).toBeLessThanOrEqual(view.left + view.width - 8);
          expect(pos.top >= line.bottom + 6 || end <= line.top - 6).toBe(true);
          expect(pos.maxHeight).toBeLessThanOrEqual(340);
        }
      }
    }
  });
});
