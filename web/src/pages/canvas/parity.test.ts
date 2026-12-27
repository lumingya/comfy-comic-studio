/**
 * The canvas mirrors must match the server renderer: `parity.json` is generated from the
 * Python modules (`server/tests/test_web_parity.py --write`) and checked on both sides.
 */
import { describe, expect, it } from 'vitest';
import type { DialogueKind } from '../../api/types';
import { letterRows, wrapRows } from './letterRows';
import { fitsRows } from './letterFit';
import {
  parseStops,
  sample,
  trackBands,
  colorAt,
  validSpec,
  stripBackground,
  type RGB,
} from './backdrop';
import parity from './parity.json';
import { previewCrop } from './crop';
import { advance, glyphLayout } from './sfx';
import { stripTitle, titleLines } from './titleLayout';
import { episode } from '../../test/fixtures';
import { blockSize, cellCenters, columns, glyphs } from './vertical';

const r4 = (v: number) => Math.round(v * 1e4) / 1e4 + 0; // + 0 folds -0 into 0

describe('automatic framing', () => {
  it.each(parity.crops)(
    'matches the server crop within one source pixel for $source in $frame',
    ({ source: [width, height], frame: [w, h], rect }) => {
      const crop = previewCrop({ width, height }, [0, 0, w, h]);
      const points = [crop.x, crop.y, crop.x + crop.width, crop.y + crop.height];
      points.forEach((v, i) => expect(Math.abs(v - rect[i])).toBeLessThanOrEqual(1));
    },
  );
});

describe('strip titles', () => {
  it.each(parity.headings)(
    'fits $text at $width px like the compositor',
    ({ text, width, lines, size }) => {
      const result = titleLines(text, width, (s) =>
        Array.from(s).reduce((total, c) => total + advance(c, 40), 0),
      );
      expect(result).toEqual({ lines, size });
    },
  );

  it('omits the automatic title for imported bands or artwork in the title area', () => {
    const strip = episode.strip;
    expect(stripTitle(strip, 'Book', 'Chapter')).toBe('Chapter');
    expect(stripTitle(strip, 'Book', '')).toBe('Book');
    expect(stripTitle(strip, '', 'Chapter')).toBe('');
    expect(stripTitle({ ...strip, rasterized: true }, 'Book', 'Chapter')).toBe('');
    expect(
      stripTitle({ ...strip, panel_boxes: { p: [0, 169, 100, 500] } }, 'Book', 'Chapter'),
    ).toBe('');
  });
});

describe('dialogue and caption rows', () => {
  it.each(parity.lettering)(
    'matches $kind in $w × $h at $size px',
    ({ lines, kind, fits, ...box }) => {
      const measure = (s: string) =>
        Array.from(s).reduce((total, c) => total + advance(c, box.size), 0);
      const frame = { ...box, kind: kind as DialogueKind, gap: 7 };
      expect(letterRows(frame, measure)).toEqual(lines);
      expect(fitsRows(frame, lines, measure, 3)).toBe(fits);
    },
  );

  it('uses the resized box even if a layer still has its original text', () => {
    const box = { ...parity.lettering[0], kind: 'speech' as const, w: 300, gap: 7 };
    expect(letterRows(box, (s) => s.length * box.size)).toEqual([box.text]);
  });

  it('bounds balancing for long paragraphs and never splits a surrogate pair', () => {
    const text = '海🌊风。'.repeat(300);
    const rows = wrapRows(text, 22, 125, (s) => Array.from(s).length * 22, 1.7);
    expect(rows.join('')).toBe(text);
    expect(rows.every((row) => Array.from(row).length <= 5 && !/[\ud800-\udfff]/u.test(row))).toBe(
      true,
    );
    expect(wrapRows(' \r\n ', 22, 200, () => 0)).toEqual([]);
  });
});

describe('vertical text', () => {
  it('keeps a half-pixel advance from accumulating down a column', () => {
    expect(blockSize([Array.from('海岸灯火风雨雷电雪霜月光')], 10, 7)).toEqual([10, 120]);
  });

  it.each(parity.vertical.map((c) => [`${c.text} / ${c.max}`, c] as const))('%s', (_, c) => {
    expect(glyphs(c.text)).toEqual(c.glyphs);
    const cols = columns(c.text, c.max);
    expect(cols).toEqual(c.columns);
    expect(blockSize(cols, 30, 6)).toEqual(c.block);
    const cells = cellCenters(cols, [200, 100], 30, 6).map((g) => [g.ch, r4(g.x), r4(g.y)]);
    expect(cells).toEqual(c.cells);
  });
});

describe('SFX glyph layout', () => {
  it.each(parity.sfx.map((c) => [`${c.text} ${c.effect} ${c.vertical}`, c] as const))(
    '%s',
    (_, c) => {
      const out = glyphLayout(
        c.text,
        48,
        { effect: c.effect as 'none', letter_spacing: 4 },
        c.vertical,
      );
      expect(out.map((g) => ({ ...g, x: r4(g.x), y: r4(g.y), angle: r4(g.angle) }))).toEqual(
        c.glyphs.map((g) => ({ ...g, x: r4(g.x), y: r4(g.y), angle: r4(g.angle) })),
      );
    },
  );
});

describe('transition backgrounds', () => {
  it.each([
    ['navy', '#ffffff', [255, 255, 255]],
    ['#89', '#ffffff', [255, 255, 255]],
    [' #123 ', '#ffffff', [255, 255, 255]],
    ['#248', '#224488', [34, 68, 136]],
    ['#112646', '#112646', [17, 38, 70]],
  ] as const)(
    'uses the same base for stage, header and transition edges for %s',
    (source, hex, expected) => {
      expect(stripBackground(source)).toBe(hex);
      const track = trackBands(
        [{ id: 'panel', transition_background: '#000' }],
        { panel: [0, 170, 500, 300] },
        source,
        350,
      );
      expect(colorAt(track, 60, source)).toEqual(expected);
      expect(colorAt(track, 170, source)).toEqual(expected);
      expect(colorAt(track, 305, source)).toEqual([0, 0, 0]);
    },
  );

  it('validates specs like the server', () => {
    for (const s of parity.specs) expect([s.spec, validSpec(s.spec)]).toEqual([s.spec, s.valid]);
  });

  it('samples gradients like the server', () => {
    for (const s of parity.samples) expect(sample(s.stops as RGB[], s.t)).toEqual(s.rgb);
  });

  it('paints the track in the same colours (±3 per channel)', () => {
    const { track } = parity;
    const boxes = Object.fromEntries(track.panels.map((p) => [p.id, p.box]));
    const bands = trackBands(track.panels, boxes, track.background, track.height);
    track.rows.forEach((y, i) => {
      const got = colorAt(bands, y, track.background);
      got.forEach((v, k) => expect(Math.abs(v - track.colors[i][k])).toBeLessThanOrEqual(3));
    });
    expect(parseStops('#000>#fff')).toEqual([
      [0, 0, 0],
      [255, 255, 255],
    ]);
  });
});
