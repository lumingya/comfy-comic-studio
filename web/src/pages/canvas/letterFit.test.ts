import { describe, expect, it, vi } from 'vitest';
import type { LetteringLayer } from '../../api/types';
import { episode } from '../../test/fixtures';
import { fitAdvice, fitsRows, measureWords, wordBox } from './letterFit';
import { letterRows, type WordBox } from './letterRows';

const box: WordBox = {
  kind: 'speech',
  text: '她听见风铃响了两声，轻轻推开了门。',
  size: 30,
  vertical: false,
  generated: false,
  w: 232,
  h: 125,
  stripWidth: 320,
  gap: 7,
};
const square = (size: number) => (row: string) => Array.from(row).length * size;

describe('adapting lettering to a hand-sized frame', () => {
  it('checks each row near the rim of an ellipse rather than just the rectangle', () => {
    const frame = { ...box, w: 114, h: 90, size: 20 };
    const m = square(20);
    expect(fitsRows(frame, ['字', '风铃响了。', '字'], m, 3)).toBe(true);
    expect(fitsRows(frame, ['风铃响了。', '字', '字'], m, 3)).toBe(false);
    expect(fitsRows({ ...frame, kind: 'narration' }, ['风铃响了。', '字', '字'], m, 3)).toBe(true);
  });

  it.each([
    box,
    {
      ...box,
      kind: 'thought' as const,
      text: '还有一场雨，明天出发。',
      w: 144,
      h: 192,
      size: 31,
      vertical: true,
    },
    {
      ...box,
      kind: 'caption' as const,
      text: '那封信在清晨越过最后一座桥，终于抵达了驿站。',
      w: 240,
      h: 59,
      size: 27,
    },
    { ...box, text: '你说，等这阵雨停了就出发。\n我一直记得。', w: 236, h: 161 },
    { ...box, generated: true, kind: 'narration' as const, h: 62, w: 259 },
  ])('rewraps $kind at the suggested size and leaves the original text intact', (frame) => {
    const input = { ...frame };
    const advice = fitAdvice(input, square);
    expect(advice?.size).toBeGreaterThanOrEqual(10);
    expect(advice?.size).toBeLessThan(input.size);
    const size = advice!.size!;
    const fitted = { ...input, size };
    const rows = letterRows(fitted, square(size));
    expect(fitsRows(fitted, rows, square(size), 6)).toBe(true);
    expect(fitAdvice(fitted, square)).toBeNull();
    expect(input).toEqual(frame);
  });

  it('asks for space instead of tiny type, and skips blank, fitting and effect text', () => {
    expect(fitAdvice({ ...box, w: 52, h: 31 }, square)).toEqual({ size: null });
    expect(fitAdvice({ ...box, size: 10, w: 30, h: 14 }, square)).toEqual({ size: null });
    expect(fitAdvice({ ...box, text: '来信' }, square)).toBeNull();
    expect(fitAdvice({ ...box, text: ' \n\n ' }, square)).toBeNull();
    expect(fitAdvice({ ...box, kind: 'sfx' }, square)).toBeNull();
  });

  it('bounds remeasurement even for a huge imported size', () => {
    const measure = vi.fn(square);
    expect(fitAdvice({ ...box, size: 10000 }, measure)?.size).toBeGreaterThanOrEqual(10);
    expect(measure.mock.calls.length).toBeLessThanOrEqual(9);
  });

  it('uses displayed text and the same generation and caption rules as the stage', () => {
    const layer: LetteringLayer = {
      ...episode.strip.lettering[0],
      text: '小雨',
      source_text: '{name}',
      manual_text: false,
      kind: 'caption',
      vertical: true,
      font_size: null,
      box: [20.5, 200, 120.5, 252],
    };
    expect(wordBox(layer, 320)).toMatchObject({
      text: '小雨',
      size: 22,
      generated: true,
      vertical: false,
      w: 100,
      h: 52,
      stripWidth: 320,
    });
    expect(wordBox({ ...layer, kind: 'narration', manual_text: true }, 320)).toMatchObject({
      generated: false,
      vertical: true,
      size: 27,
    });
  });

  it('shares the preview advance and caches repeated glyph measurements', () => {
    const ctx = { font: '', measureText: vi.fn(() => ({ width: 10.499 })) };
    const measure = measureWords(ctx as unknown as CanvasRenderingContext2D, 22, true);
    expect(ctx.font).toContain('bold 22px');
    expect(measure('铃铃')).toBe(22);
    expect(measure('铃')).toBe(11);
    expect(ctx.measureText).toHaveBeenCalledTimes(1);
  });
});
