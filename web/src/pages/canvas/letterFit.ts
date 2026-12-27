import type { LetteringLayer } from '../../api/types';
import { letterRows, type WordBox } from './letterRows';
import { blockSize, supportsVertical } from './vertical';

/** Server layout.Style defaults, shared by the stage and inspector. */
export const FONT = { text: 27, caption: 22, sfx: 43, gap: 7 };
export const FAMILY = "'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', sans-serif";
export const MIN_FONT_SIZE = 10;
export const MAX_FONT_SIZE = 200;

export function fontSize(layer: LetteringLayer): number {
  if (layer.font_size) return layer.font_size;
  return layer.kind === 'caption' ? FONT.caption : layer.kind === 'sfx' ? FONT.sfx : FONT.text;
}

export function wordBox(layer: LetteringLayer, stripWidth: number): WordBox {
  const [left, top, right, bottom] = layer.box;
  return {
    kind: layer.kind,
    text: layer.text,
    vertical: layer.vertical && supportsVertical(layer.kind),
    generated: layer.source_text != null && !layer.manual_text,
    size: fontSize(layer),
    gap: FONT.gap,
    w: right - left,
    h: bottom - top,
    stripWidth,
  };
}

type Measure = (text: string) => number;

/** Round each glyph to the compositor's 1/64 px advance and then to a pixel. */
export function measureWords(ctx: CanvasRenderingContext2D, size: number, bold: boolean): Measure {
  ctx.font = `${bold ? 'bold ' : ''}${size}px ${FAMILY}`;
  const advances = new Map<string, number>();
  return (s: string) => {
    let length = 0;
    for (const ch of s) {
      if (!advances.has(ch)) {
        const advance = Math.round(ctx.measureText(ch).width * 64) / 64;
        advances.set(ch, Math.round(advance));
      }
      length += advances.get(ch)!;
    }
    return length;
  };
}

/** Test the corners of each centered row, not just the widest row in the ellipse.
 * Vertical columns are top aligned, so their outer cells span the full block. */
export function fitsRows(box: WordBox, rows: string[], measure: Measure, inset: number): boolean {
  if (!rows.length) return true;
  const { kind, size, gap } = box;
  const w = box.w - inset * 2;
  const h = box.h - inset * 2;
  if (w <= 0 || h <= 0) return false;
  const oval = kind === 'speech' || kind === 'thought';
  const inside = (width: number, height: number) =>
    oval ? (width / w) ** 2 + (height / h) ** 2 <= 1 : width <= w && height <= h;
  if (box.vertical)
    return inside(
      ...blockSize(
        rows.map((row) => Array.from(row)),
        size,
        gap,
      ),
    );
  return rows.every((row, i) => {
    if (!row) return true;
    const span = Math.abs(2 * i + 1 - rows.length) * (size + gap) + size;
    return inside(measure(row), span);
  });
}

/** A compact proposal for the selected layer. Rewrap at every candidate size:
 * changing a point can move a whole word, or turn one column into two. */
export function fitAdvice(
  box: WordBox,
  atSize: (size: number) => Measure,
): { size: number | null } | null {
  if (box.kind === 'sfx' || !box.text.trim()) return null;
  const fits = (size: number, inset: number) => {
    const candidate = { ...box, size };
    const measure = atSize(size);
    return fitsRows(candidate, letterRows(candidate, measure), measure, inset);
  };
  if (fits(box.size, 3)) return null;
  let lo = MIN_FONT_SIZE;
  let hi = Math.min(MAX_FONT_SIZE, Math.floor(box.size - 1));
  let size: number | null = null;
  // Bound the number of full line-break calculations even for imported large sizes.
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid, 6)) {
      size = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return { size };
}

export function letterFit(layer: LetteringLayer, stripWidth: number) {
  if (layer.kind === 'sfx' || typeof CanvasRenderingContext2D === 'undefined') return null;
  const ctx = document.createElement('canvas').getContext('2d');
  return (
    ctx &&
    fitAdvice(wordBox(layer, stripWidth), (size) =>
      measureWords(ctx, size, layer.kind === 'caption'),
    )
  );
}
