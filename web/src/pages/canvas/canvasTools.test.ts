import { describe, expect, it } from 'vitest';
import { episode } from '../../test/fixtures';
import type { Strip } from '../../api/types';
import { DEFAULT_STYLE } from './sfx';
import {
  alignLetters,
  LETTER_ALIGNMENTS,
  newLayer,
  recoverLetter,
  selectedLetterIds,
  syncLetterStyle,
  toggleLetter,
} from './canvasTools';

function canvas(): Strip {
  const source = {
    ...episode.strip.lettering[0],
    box: [100, 100, 300, 180],
    tail_to: [180, 220],
    font_size: 24,
    vertical: true,
  };
  return {
    ...structuredClone(episode.strip),
    lettering: [
      source,
      {
        ...source,
        id: 'second',
        text: 'Other',
        kind: 'caption',
        box: [400, 300, 500, 400],
        tail_to: null,
        font_size: 40,
      },
      { ...source, id: 'untouched', text: 'Keep', box: [20, 600, 200, 700] },
    ],
  } as Strip;
}

describe('bringing lettering back onto the canvas', () => {
  const strip = canvas();
  const layer = strip.lettering[0];
  it('leaves all four edges and fully visible text alone', () => {
    expect(recoverLetter(strip, layer)).toBeNull();
    expect(recoverLetter(strip, { ...layer, box: [0, 0, strip.width, strip.height] })).toBeNull();
  });
  it('moves a lost bubble and its tail together without reformatting the text', () => {
    const lost = { ...layer, box: [830, 900, 1030, 980], tail_to: [910, 1020] } as typeof layer;
    expect(recoverLetter(strip, lost)).toEqual({
      ...lost,
      locked: true,
      box: [588, 900, 788, 980],
      tail_to: [668, 1020],
    });
    expect(lost.box[0]).toBe(830);
  });
  it('shrinks only an oversized axis and leaves as much margin as fits on the other', () => {
    const almost = { ...layer, box: [-10, 600, 780, 2300], tail_to: null } as typeof layer;
    expect(recoverLetter(strip, almost)).toMatchObject({ box: [5, 0, 795, 1500], tail_to: null });
    expect(recoverLetter(strip, { ...layer, box: [-20, -90, 60, 20] })?.box).toEqual([
      12, 12, 92, 122,
    ]);
  });
});

describe('inserting text in the visible part of a strip', () => {
  const strip: Strip = {
    ...episode.strip,
    panel_boxes: {
      start: [0, 170, 800, 770],
      middle: [0, 818, 800, 1418],
      end: [0, 9800, 800, 10400],
    },
    lettering: [],
    height: 10500,
  };
  it('prefers the visible selection, then the largest visible panel, not the strip midpoint', () => {
    const view = [0, 0, 800, 1200];
    const first = newLayer(strip, 'caption', view);
    expect(first.box[1]).toBeGreaterThan(170);
    expect(first.box[3]).toBeLessThan(770);
    expect(newLayer(strip, 'caption', view, 'end').box).toEqual(first.box);
    const second = newLayer(strip, 'sfx', view, 'middle');
    expect(second.box[1]).toBeGreaterThan(818);
    expect(second.box[3]).toBeLessThan(1200);
    expect(second.panel_id).toBeNull();
  });

  it('keeps new layers in a zoomed and horizontally scrolled view and clears earlier text', () => {
    const view = [590, 9982, 800, 10340];
    const first = newLayer(strip, 'caption', view);
    const second = newLayer({ ...strip, lettering: [first] }, 'caption', view);
    for (const layer of [first, second]) {
      expect(layer.box[0]).toBeGreaterThanOrEqual(view[0]);
      expect(layer.box[1]).toBeGreaterThanOrEqual(view[1]);
      expect(layer.box[2]).toBeLessThanOrEqual(view[2]);
      expect(layer.box[3]).toBeLessThanOrEqual(view[3]);
    }
    expect(second.box[3]).toBeLessThan(first.box[1]);
    expect(second.id).not.toBe(first.id);
  });

  it('can insert into whitespace and keeps an effect inside a narrow short strip', () => {
    const offset = newLayer(strip, 'caption', [0, 3000, 800, 3400]);
    expect(offset.box[1]).toBeGreaterThan(3000);
    expect(offset.box[3]).toBeLessThan(3400);
    const tiny = newLayer({ ...strip, width: 320, height: 80 }, 'sfx', [0, 0, 320, 400]);
    expect(tiny.box).toEqual([60, 0, 260, 80]);
  });
});

describe('explicit lettering tools', () => {
  it('extends and toggles multi-selection without losing the first style source', () => {
    const first = toggleLetter(null, 'a', false);
    const both = toggleLetter(first, 'b', true);
    expect(both).toEqual({ type: 'letter', id: 'a', ids: ['a', 'b'] });
    expect(selectedLetterIds(toggleLetter(both, 'a', true))).toEqual(['b']);
    expect(toggleLetter(first, 'a', true)).toBeNull();
    expect(selectedLetterIds(toggleLetter(both, 'c', false))).toEqual(['c']);
  });

  it.each(LETTER_ALIGNMENTS)(
    'aligns %s as one targeted change and translates tails with their layers',
    (alignment) => {
      const strip = canvas();
      const before = structuredClone(strip);
      const output = alignLetters(strip, ['letter_1', 'second'], alignment);
      const [a, b] = output.lettering;
      const axis = { left: 0, right: 2, top: 1, bottom: 3 }[alignment as 'left'];
      if (axis !== undefined) expect(a.box[axis]).toBe(b.box[axis]);
      else {
        const i = alignment === 'center' ? 0 : 1;
        expect(a.box[i] + a.box[i + 2]).toBe(b.box[i] + b.box[i + 2]);
      }
      expect(a.tail_to![0] - a.box[0]).toBe(80);
      expect(a.tail_to![1] - a.box[1]).toBe(120);
      expect(output.lettering[2]).toBe(strip.lettering[2]);
      expect(output.panel_boxes).toBe(strip.panel_boxes);
      expect(output.crops).toBe(strip.crops);
      expect(strip).toEqual(before);
    },
  );

  it('copies style only, keeping text, identity, geometry, kind and non-target layers', () => {
    const strip = canvas();
    const source = strip.lettering[0];
    const output = syncLetterStyle(strip, ['letter_1', 'second'], source);
    expect(output.lettering[1]).toEqual({
      ...strip.lettering[1],
      font_size: 24,
      vertical: true,
      style: source.style,
      locked: true,
    });
    expect(output.lettering[0]).toBe(source);
    expect(output.lettering[2]).toBe(strip.lettering[2]);
  });

  it('syncs only the size from captions, keeping direction and custom SFX colors', () => {
    const strip = canvas();
    const [bubble, caption, sound] = strip.lettering;
    caption.vertical = false;
    sound.kind = 'sfx';
    sound.style = { ...DEFAULT_STYLE, fill: '#177681', rotation: 12 };
    const ids = strip.lettering.map((l) => l.id);
    const output = syncLetterStyle(strip, ids, caption);
    expect(output.lettering[0]).toEqual({ ...bubble, font_size: 40, locked: true });
    expect(output.lettering[2]).toEqual({ ...sound, font_size: 40, locked: true });
    expect(syncLetterStyle(strip, ids, sound).lettering[1]).toEqual({
      ...caption,
      font_size: 24,
      locked: true,
    });
  });

  it('copies SFX styles between sound effects and skips matching unlocked layers', () => {
    const strip = canvas();
    const [first, caption, last] = strip.lettering;
    first.kind = last.kind = 'sfx';
    first.style = { ...DEFAULT_STYLE, rotation: 29 };
    last.style = { ...DEFAULT_STYLE };
    last.vertical = false;
    caption.font_size = first.font_size;
    caption.vertical = false;
    const ids = strip.lettering.map((l) => l.id);
    const output = syncLetterStyle(strip, ids, first);
    expect(output.lettering[1]).toBe(caption);
    expect(output.lettering[2]).toEqual({
      ...last,
      style: first.style,
      vertical: true,
      locked: true,
    });
    expect(output.lettering[2].style).not.toBe(first.style);
    const { rotation, ...rest } = first.style;
    last.style = { rotation, ...rest };
    last.vertical = true;
    expect(syncLetterStyle(strip, ids, first).lettering[2]).toBe(last);
  });
});
