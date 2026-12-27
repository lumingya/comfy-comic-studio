import type { Strip } from '../../api/types';
import { NO_LINE_START } from './letterRows';

export const TITLE_SPACE = 170;
export const END_SPACE = 220;
export const END_MARK = '— 完 —';
export const TITLE_SIZE = 40;
const SIZES = [
  [40, 1],
  [36, 1],
  [32, 1],
  [40, 2],
  [36, 2],
  [32, 2],
  [36, 3],
  [32, 3],
  [28, 3],
  [28, 4],
  [24, 4],
  [22, 5],
  [18, 6],
  [16, 7],
];

export function stripTitle(strip: Strip, seriesTitle: string, episodeTitle: string) {
  if (
    strip.rasterized ||
    !seriesTitle ||
    Object.values(strip.panel_boxes).some((box) => box[1] < TITLE_SPACE)
  )
    return '';
  return episodeTitle || seriesTitle;
}

/** Mirror pipeline/strip_titles.py. Measure in the browser's actual typeface at 40px. */
export function titleLines(text: string, width: number, measure: (s: string) => number) {
  const chars = Array.from(text.trim().replace(/\r\n?/g, '\n').slice(0, 8194));
  const bounded = chars.length > 4096 ? [...chars.slice(0, 4095), '…'] : chars;
  const usable = width - Math.min(64, Math.floor(width / 10));
  const tokens = bounded.join('').match(/[A-Za-z0-9]+|./gsu) ?? [];
  const lengths = new Map<string, number>();
  const length = (token: string) => {
    if (!lengths.has(token)) lengths.set(token, measure(token) / TITLE_SIZE);
    return lengths.get(token)!;
  };
  const parts = tokens.flatMap((t) =>
    t !== '\n' && length(t) * TITLE_SIZE > usable ? Array.from(t) : [t],
  );

  function wrap(limit: number, rows: number) {
    const lines: string[] = [];
    let line: string[] = [];
    let used = 0;
    for (const token of parts) {
      if (token === '\n' || (line.length && used + length(token) > limit)) {
        const carry =
          NO_LINE_START.has(token) &&
          line.length > 1 &&
          length(line.at(-1)!) + length(token) <= limit
            ? [line.pop()!]
            : [];
        lines.push(line.join('').trim());
        line = carry;
        used = carry.length ? length(carry[0]) : 0;
        if (lines.length === rows) return { lines, fits: false };
        if (!token.trim()) continue;
      }
      if (length(token) > limit) return { lines, fits: false };
      if (line.length || token.trim()) {
        line.push(token);
        used += length(token);
      }
    }
    if (line.length) lines.push(line.join('').trimEnd());
    return { lines, fits: true };
  }

  for (const [size, rows] of SIZES) {
    const limit = usable / size;
    let { lines, fits } = wrap(limit, rows);
    if (!fits) {
      if (size !== SIZES.at(-1)![0]) continue;
      const last = Array.from(lines.pop() ?? '');
      while (last.length && length(last.join('') + '…') > limit) last.pop();
      lines.push(last.join('').trimEnd() + '…');
    } else if (lines.length > 1) {
      let lo = 0;
      let hi = limit;
      for (let i = 0; i < 9; i++) {
        const mid = (lo + hi) / 2;
        const candidate = wrap(mid, lines.length);
        if (candidate.fits) {
          lines = candidate.lines;
          hi = mid;
        } else lo = mid;
      }
    }
    return { lines, size };
  }
  return { lines: [], size: TITLE_SIZE };
}
