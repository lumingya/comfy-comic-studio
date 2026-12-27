/** Shared wrapping rules with pipeline/layout.py. All widths use the active preview font. */
import type { DialogueKind } from '../../api/types';
import { blockSize, columns, glyphs } from './vertical';

export const NO_LINE_START = new Set('，。！？、；：…」』）》〉】,.!?;:)]}~—');
const BREAK_AFTER = new Set('，。！？、；：…—」』）》,.!?;:');
type Measure = (text: string) => number;

function greedy(tokens: string[], limit: number, measure: Measure) {
  // Keep closing punctuation with the preceding word when both fit.
  const groups: string[] = [];
  for (const token of tokens) {
    const last = groups.length - 1;
    if (last >= 0 && NO_LINE_START.has(token) && measure(groups[last] + token) <= limit)
      groups[last] += token;
    else groups.push(token);
  }
  const lines: string[] = [];
  let line = '';
  for (const part of groups) {
    if (line && measure(line + part) > limit) {
      if (line.trim()) lines.push(line.trimEnd());
      line = part.trimStart();
    } else line += part;
  }
  if (line.trim()) lines.push(line);
  return lines;
}

/** Least uneven set of n lines, preferring breaks after punctuation. */
function evenLines(tokens: string[], prefix: number[], n: number) {
  const length = tokens.length;
  const goal = prefix[length] / n;
  let best = new Float64Array(length + 1).fill(Infinity);
  best[0] = 0;
  const back = [new Int32Array(0)];
  for (let k = 1; k <= n; k++) {
    const row = new Float64Array(length + 1).fill(Infinity);
    back.push(new Int32Array(length + 1));
    for (let i = k; i <= length; i++) {
      const reward = i < length && BREAK_AFTER.has(tokens[i - 1].trim().slice(-1)) ? 0.12 : 0;
      for (let j = k - 1; j < i; j++) {
        if (best[j] === Infinity || (j && NO_LINE_START.has(tokens[j]))) continue;
        const cost = ((prefix[i] - prefix[j] - goal) / goal) ** 2 - reward;
        if (best[j] + cost < row[i]) {
          row[i] = best[j] + cost;
          back[k][i] = j;
        }
      }
    }
    best = row;
  }
  if (best[length] === Infinity) return null;
  const lines = [];
  for (let k = n, end = length; k; k--) {
    const start = back[k][end];
    lines.push(tokens.slice(start, end).join('').trim());
    end = start;
  }
  return lines.reverse();
}

export function wrapRows(
  text: string,
  size: number,
  limit: number,
  measure: Measure,
  ratio?: number,
): string[] {
  if (/[\r\n]/.test(text)) {
    return text.trim()
      ? text
          .trim()
          .split(/\r\n?|\n/)
          .flatMap((part) => {
            const lines = wrapRows(part, size, limit, measure, ratio);
            return lines.length ? lines : [''];
          })
      : [];
  }
  // An ASCII word is a unit until it exceeds a full row on its own.
  const words = text.trim().match(/[^\s,.!?;:\u0080-\u{10ffff}]+|./gsu) ?? [];
  const tokens = words.flatMap((word) =>
    word.length > 1 && measure(word) > limit ? Array.from(word) : [word],
  );
  if (ratio && tokens.length) {
    const prefix = [0];
    for (const token of tokens) prefix.push(prefix[prefix.length - 1] + measure(token));
    const total = prefix[prefix.length - 1];
    if (!total) return [text.trim()];
    let n = Math.max(
      1,
      Math.round(Math.sqrt(total / (ratio * size * 1.3))),
      Math.ceil(total / limit),
    );
    // Same work bound as balanced_wrap, including retries for oversize rows.
    let remaining = 1_000_000;
    while (n <= tokens.length) {
      remaining -= tokens.length ** 2 * n;
      if (remaining < 0) break;
      const lines = evenLines(tokens, prefix, n);
      if (lines && lines.every((line) => measure(line) <= limit)) return lines;
      n++;
    }
  }
  return greedy(tokens, limit, measure);
}

export interface WordBox {
  kind: DialogueKind;
  text: string;
  vertical: boolean;
  generated: boolean;
  size: number;
  gap: number;
  w: number;
  h: number;
  stripWidth: number;
}

function ellipse(widths: number[], size: number, gap: number, height: number, limit?: number) {
  let b = (height / 2) * 1.18 + 16;
  const extremes = widths.map((width, i) => {
    const y = i * (size + gap) - height / 2;
    const t = Math.max(Math.abs(y), Math.abs(y + size));
    if (limit && width < limit - 44)
      b = Math.max(b, t / Math.sqrt(1 - (width / (limit - 44)) ** 2));
    return t;
  });
  const inner = widths.reduce(
    (max, width, i) => Math.max(max, width / Math.sqrt(Math.max(0.2, 1 - (extremes[i] / b) ** 2))),
    0,
  );
  return [Math.ceil(inner + 44 - 1e-9), Math.ceil(2 * b)];
}

function autoColumns(box: WordBox, limit?: number) {
  const { text, kind, size, gap } = box;
  const cells = glyphs(text).filter((g) => g !== '\n').length;
  const narration = kind === 'narration';
  let depth = Math.min(10, Math.max(4, Math.ceil(Math.sqrt(cells * 1.8))));
  if (limit) {
    const room = narration ? limit - 36 : (limit - 34) / Math.SQRT2;
    const count = Math.max(1, Math.floor((room + gap) / (size + gap)));
    depth = Math.max(depth, Math.ceil(cells / count));
  }
  const cols = columns(text, depth);
  const [tw, th] = blockSize(cols, size, gap);
  let width = Math.ceil(tw * Math.SQRT2 + 34);
  let height = Math.ceil(th * Math.SQRT2 + 28);
  if (narration) {
    width = tw + 36;
    height = th + 40;
  } else if (limit && tw + 24 <= limit && limit < width) {
    width = limit;
    height = Math.max(height, Math.ceil((th + 16) / Math.sqrt(1 - ((tw + 16) / width) ** 2)));
  }
  return { lines: cols.map((col) => col.join('')), width, height };
}

function autoRows(box: WordBox, measure: Measure, limit?: number) {
  const { text, kind, size, gap } = box;
  const bubble = kind === 'speech' || kind === 'thought';
  let max = bubble ? 300 : 420;
  if (limit) max = Math.min(max, Math.max(40, bubble ? (limit - 44) * 0.66 : limit - 40));
  const lines = wrapRows(
    text,
    size,
    max,
    measure,
    bubble ? 1.7 : kind === 'narration' ? 5 : undefined,
  );
  const widths = lines.map(measure);
  const th = lines.length * size + Math.max(0, lines.length - 1) * gap;
  if (bubble) {
    const [width, height] = ellipse(widths, size, gap, th, limit);
    return { lines, width, height };
  }
  const tw = Math.ceil(widths.reduce((a, b) => Math.max(a, b), 0));
  return kind === 'caption'
    ? { lines, width: tw + 28, height: th + 18 }
    : { lines, width: tw + 40, height: th + 30 };
}

/** Like lettering.layer_lines, reuse the placer's rows until the box or text is edited. */
export function letterRows(box: WordBox, measure: Measure): string[] {
  const { w, h, vertical, text, size, kind } = box;
  if (box.generated) {
    for (const limit of [undefined, box.stripWidth - 24]) {
      const match = vertical ? autoColumns(box, limit) : autoRows(box, measure, limit);
      if (Math.abs(match.width - w) <= 1 && Math.abs(match.height - h) <= 1) return match.lines;
    }
  }
  if (vertical)
    return columns(text, Math.max(2, Math.floor((h - 40) / (size * 1.05)))).map((col) =>
      col.join(''),
    );
  const pad = kind === 'speech' || kind === 'thought' ? 44 : 24;
  return wrapRows(text, size, Math.max(40, w - pad), measure);
}
