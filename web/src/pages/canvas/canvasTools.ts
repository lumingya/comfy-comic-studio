import { shallow } from 'zustand/vanilla/shallow';
import { DEFAULT_STYLE } from './sfx';
import { supportsVertical } from './vertical';
import type { LetteringLayer, Strip } from '../../api/types';

export type CanvasSelection =
  { type: 'panel'; id: string } | { type: 'letter'; id: string; ids?: string[] } | null;
export type LetterAlignment = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';
export const LETTER_ALIGNMENTS: LetterAlignment[] = [
  'left',
  'center',
  'right',
  'top',
  'middle',
  'bottom',
];

export function selectedLetterIds(selection: CanvasSelection): string[] {
  return selection?.type === 'letter' ? (selection.ids ?? [selection.id]) : [];
}

export function toggleLetter(
  selection: CanvasSelection,
  id: string,
  additive: boolean,
): CanvasSelection {
  if (!additive) return { type: 'letter', id };
  const previous = selectedLetterIds(selection);
  const ids = previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id];
  return ids.length ? { type: 'letter', id: ids[0], ids } : null;
}

/** Explicit selected edits preserve all non-target layers and the rest of the strip. */
export function alignLetters(strip: Strip, ids: string[], alignment: LetterAlignment): Strip {
  const selected = strip.lettering.filter((layer) => ids.includes(layer.id));
  if (selected.length < 2) return strip;
  const left = Math.min(...selected.map((layer) => layer.box[0]));
  const top = Math.min(...selected.map((layer) => layer.box[1]));
  const right = Math.max(...selected.map((layer) => layer.box[2]));
  const bottom = Math.max(...selected.map((layer) => layer.box[3]));
  return {
    ...strip,
    lettering: strip.lettering.map((layer) => {
      if (!ids.includes(layer.id)) return layer;
      const [x0, y0, x1, y1] = layer.box;
      const dx =
        alignment === 'left'
          ? left - x0
          : alignment === 'right'
            ? right - x1
            : alignment === 'center'
              ? (left + right - x0 - x1) / 2
              : 0;
      const dy =
        alignment === 'top'
          ? top - y0
          : alignment === 'bottom'
            ? bottom - y1
            : alignment === 'middle'
              ? (top + bottom - y0 - y1) / 2
              : 0;
      return {
        ...layer,
        locked: true,
        box: [x0 + dx, y0 + dy, x1 + dx, y1 + dy],
        tail_to: layer.tail_to ? [layer.tail_to[0] + dx, layer.tail_to[1] + dy] : null,
      };
    }),
  };
}

export function syncLetterStyle(strip: Strip, ids: string[], source: LetteringLayer): Strip {
  const selected = new Set(ids);
  return {
    ...strip,
    lettering: strip.lettering.map((layer) => {
      if (!selected.has(layer.id) || layer.id === source.id) return layer;
      // Kind changes retain settings the current layer doesn't use. Only sync
      // properties that are visible on both sides, and don't lock a no-op.
      const vertical =
        supportsVertical(source.kind) && supportsVertical(layer.kind)
          ? source.vertical
          : layer.vertical;
      const style = source.kind === 'sfx' && layer.kind === 'sfx' ? source.style : layer.style;
      if (
        layer.font_size === source.font_size &&
        layer.vertical === vertical &&
        shallow(layer.style, style)
      )
        return layer;
      return {
        ...layer,
        font_size: source.font_size,
        vertical,
        style: style ? { ...style } : null,
        locked: true,
      };
    }),
  };
}

/** Move only the overflowing axes. Keep the box at its size whenever it fits. */
export function recoverLetter(strip: Strip, layer: LetteringLayer): LetteringLayer | null {
  const [left, top, right, bottom] = layer.box;
  if (left >= 0 && right <= strip.width && top >= 0 && bottom <= strip.height) return null;
  function fit(start: number, end: number, bound: number) {
    if (start >= 0 && end <= bound) return [start, end];
    const size = Math.min(end - start, bound);
    const inset = Math.min(12, Math.floor((bound - size) / 2));
    const next = start < 0 ? inset : bound - size - inset;
    return [next, next + size];
  }
  const [x0, x1] = fit(left, right, strip.width);
  const [y0, y1] = fit(top, bottom, strip.height);
  return {
    ...layer,
    locked: true,
    box: [x0, y0, x1, y1],
    tail_to: layer.tail_to ? [layer.tail_to[0] + x0 - left, layer.tail_to[1] + y0 - top] : null,
  };
}

type Box = readonly number[];

function intersection(a: Box, b: Box) {
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
}

/** Prefer the visible part of the chosen panel. Otherwise use the panel most in view.
 * Unassigned lettering is exported with the panel containing its centre. */
function insertionBox(strip: Strip, sfx: boolean, view?: Box, panelId?: string | null) {
  const bounds = [0, 0, strip.width, strip.height || 400];
  const visible = view ? intersection(view, bounds) : bounds;
  const width = Math.min(sfx ? 200 : 280, Math.max(80, Math.floor(visible[2] - visible[0] - 16)));
  const height = Math.min(sfx ? 90 : 70, bounds[3]);
  let target = visible;
  let area = 0;
  for (const [id, box] of Object.entries(strip.panel_boxes)) {
    const rect = intersection(visible, box);
    const w = rect[2] - rect[0];
    const h = rect[3] - rect[1];
    if (w < width || h < height) continue;
    if (id === panelId || w * h > area) {
      target = rect;
      area = w * h;
      if (id === panelId) break;
    }
  }

  const [left, top, right, bottom] = target;
  const x = Math.max(0, Math.min(strip.width - width, Math.round((left + right - width) / 2)));
  const center = (top + bottom - height) / 2;
  const preferred = sfx ? center : Math.max(center, bottom - height - 36);
  const positions = [preferred];
  const occupied = strip.lettering.filter(
    ({ box }) => box[0] < x + width && box[2] > x && box[1] < bottom + 12 && box[3] > top - 12,
  );
  for (const { box } of occupied) positions.push(box[1] - height - 12, box[3] + 12);
  const free = positions
    .filter((y) => y >= top && y + height <= bottom)
    .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred))
    .find((y) => occupied.every(({ box }) => y + height <= box[1] - 12 || y >= box[3] + 12));
  const y = Math.max(0, Math.min(bounds[3] - height, Math.round(free ?? preferred)));
  return [x, y, x + width, y + height] as [number, number, number, number];
}

export function newLayer(
  strip: Strip,
  kind: 'caption' | 'sfx',
  view?: Box,
  panelId?: string | null,
): LetteringLayer {
  const sfx = kind === 'sfx';
  return {
    id: `letter_${Date.now().toString(16)}_${Math.random().toString(16).slice(2)}`,
    panel_id: null,
    kind,
    text: sfx ? '砰！' : '…',
    manual_text: true,
    source_text: null,
    source_location_id: null,
    speaker_id: null,
    box: insertionBox(strip, sfx, view, panelId),
    tail_to: null,
    vertical: false,
    font_size: null,
    locked: true,
    bridge_to: null,
    style: sfx ? DEFAULT_STYLE : null,
  };
}
