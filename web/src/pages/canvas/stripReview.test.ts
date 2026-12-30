import { describe, expect, it } from 'vitest';
import { episode } from '../../test/fixtures';
import type { Strip } from '../../api/types';
import { compareStrip, reviewedStrip } from './stripReview';

describe('canvas draft reconciliation', () => {
  const original = episode.strip;
  const [bubble] = original.lettering;
  const edited = {
    ...bubble,
    text: 'Please wait!',
    locked: true,
    tail_to: [150, 432] as [number, number],
  };
  const caption = {
    ...bubble,
    id: 'caption',
    panel_id: null,
    kind: 'caption' as const,
    text: 'Dusk',
  };
  const draft: Strip = {
    ...original,
    background: '#111',
    manual: true,
    crops: { p0: [0.1, 0, 0.9, 1] },
    panel_boxes: { p0: [20, 280, 780, 1270] },
    lettering: [edited, caption],
  };

  it('recognizes a saved new layer after a lost receipt, including its full geometry', () => {
    const local = { ...original, lettering: [...original.lettering, caption] };
    const remote = structuredClone(episode);
    const { manual_text, ...rest } = caption;
    const stored = { manual_text, ...rest };
    remote.strip.lettering.push(stored);
    expect(compareStrip(original, local, remote, episode.takes)).toEqual([]);

    stored.box = [caption.box[0], caption.box[1] + 1, caption.box[2], caption.box[3]];
    expect(compareStrip(original, local, remote, episode.takes)).toMatchObject([
      { key: 'layer:caption', conflict: true },
    ]);
  });

  it('keeps unrelated remote settings and layers, composes independent edits and leaves both inputs intact', () => {
    const remote = structuredClone(episode);
    remote.strip.margin = 66;
    const extra = { ...bubble, id: 'elsewhere' };
    remote.strip.lettering.unshift(extra);
    const before = structuredClone([remote.strip, draft]);
    const options = compareStrip(original, draft, remote, episode.takes);
    expect(options.map((item) => item.key)).toEqual([
      'background',
      'panel:p0',
      'layer:letter_1',
      'layer:caption',
    ]);
    const result = reviewedStrip(remote.strip, options, {});
    expect(result?.count).toBe(4);
    expect(result?.strip).toEqual({ ...draft, margin: 66, lettering: [extra, edited, caption] });
    expect([remote.strip, draft]).toEqual(before);
  });

  it('keeps crop and panel geometry together, and compares each bubble as one unit', () => {
    const remote = structuredClone(episode);
    remote.strip.crops.p0 = [0, 0.4, 0.7, 1];
    remote.strip.lettering[0].text = 'Another version';
    const options = compareStrip(original, draft, remote, episode.takes);
    expect(options.filter((item) => item.conflict).map((item) => item.key)).toEqual([
      'panel:p0',
      'layer:letter_1',
    ]);
    expect(reviewedStrip(remote.strip, options, {})).toBeUndefined();
    const result = reviewedStrip(remote.strip, options, {
      'panel:p0': 'latest',
      'layer:letter_1': 'mine',
    });
    expect(result?.strip.crops).toEqual(remote.strip.crops);
    expect(result?.strip.panel_boxes).toEqual(remote.strip.panel_boxes);
    expect(result?.strip.manual).toBe(false);
    expect(result?.strip.lettering).toEqual([edited, caption]);
  });

  it('won’t recreate a missing panel, its deleted bubble or a bridge to that panel', () => {
    const remote = structuredClone(episode);
    remote.panels.shift();
    remote.strip.panel_boxes = { p1: [0, 200, 800, 800] };
    remote.strip.lettering = [];
    const bridge = { ...caption, bridge_to: 'p0' };
    const options = compareStrip(
      original,
      { ...draft, lettering: [edited, bridge] },
      remote,
      episode.takes,
    );
    expect(options.filter((item) => item.missing).map((item) => item.key)).toEqual([
      'panel:p0',
      'layer:letter_1',
      'layer:caption',
    ]);
    const choices = {
      'panel:p0': 'latest',
      'layer:letter_1': 'latest',
      'layer:caption': 'latest',
    } as const;
    expect(
      reviewedStrip(remote.strip, options, { ...choices, 'panel:p0': 'mine' }),
    ).toBeUndefined();
    expect(reviewedStrip(remote.strip, options, choices)?.strip).toEqual({
      ...remote.strip,
      background: '#111',
    });
  });

  it('applies intentional layer removal once, preserves newer text on demand and skips identical receipts', () => {
    const remote = structuredClone(episode);
    remote.strip.lettering = [edited, caption];
    const local = { ...original, lettering: [] };
    const options = compareStrip(original, local, remote, episode.takes);
    expect(options).toHaveLength(1);
    expect(options[0].conflict).toBe(true);
    expect(
      reviewedStrip(remote.strip, options, { 'layer:letter_1': 'mine' })?.strip.lettering,
    ).toEqual([caption]);
    expect(reviewedStrip(remote.strip, options, { 'layer:letter_1': 'latest' })?.count).toBe(0);
    expect(compareStrip(original, draft, { ...episode, strip: draft }, episode.takes)).toHaveLength(
      0,
    );
  });

  it('asks before placing a crop or a bubble over replacement artwork even with unchanged coordinates', () => {
    const remote = structuredClone(episode);
    remote.takes[0].asset_id = 'new-image';
    const changes = compareStrip(original, draft, remote, episode.takes);
    expect(changes.filter((item) => item.conflict).map((item) => item.key)).toEqual([
      'panel:p0',
      'layer:letter_1',
    ]);
    expect(changes.find((item) => item.field === 'panel')).toMatchObject({
      imageChanged: true,
      previewAsset: 'new-image',
      missing: false,
    });
    expect(reviewedStrip(remote.strip, changes, {})).toBeUndefined();
  });
});
