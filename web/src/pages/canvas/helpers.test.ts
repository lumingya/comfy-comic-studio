import { describe, expect, it } from 'vitest';
import type { Take } from '../../api/types';
import { episode } from '../../test/fixtures';
import { pickAdopted, visibleStrip } from './adopted';

const take = (id: string, extra: Partial<Take>): Take =>
  ({
    id,
    panel_id: 'p1',
    asset_id: `asset_${id}`,
    status: 'adopted',
    stage: 'draft',
    variant_id: null,
    created_at: '2026-01-01T00:00:00',
    ...extra,
  }) as Take;

describe('pickAdopted', () => {
  it('uses the first adopted take per panel, like the server', () => {
    const picked = pickAdopted([
      take('a', { status: 'rejected' }),
      take('b', {}),
      take('c', {}),
      take('d', { panel_id: 'p2', status: 'candidate' }),
    ]);
    expect(picked).toEqual({ p1: 'asset_b' });
  });

  it('ignores takes of other versions', () => {
    const takes = [take('v', { variant_id: 'var_1' }), take('a', {})];
    expect(pickAdopted(takes)).toEqual({ p1: 'asset_a' });
  });
});

describe('lettering on the adopted image', () => {
  const layer = { ...episode.strip.lettering[0], panel_id: 'p1', locked: true };
  const strip = {
    ...episode.strip,
    lettering: [
      { ...layer, id: 'auto', source_text: '{name}' },
      { ...layer, id: 'place', source_location_id: 'loc_1' },
      { ...layer, id: 'manual', source_text: '{name}', manual_text: true },
      { ...layer, id: 'edited' },
      { ...layer, id: 'global', panel_id: null, source_text: 'global' },
      { ...layer, id: 'other', panel_id: 'p2', source_text: 'other' },
    ],
  };
  const embedded = take('a', { parameter_snapshot: { lettering_mode: 'model' } });
  it('hides only generated labels and automatic dialogue, even when locked', () => {
    const result = visibleStrip(strip, [embedded]);
    expect(result.lettering.map((l) => l.id)).toEqual(['manual', 'edited', 'global', 'other']);
    expect(result.panel_boxes).toBe(strip.panel_boxes);
    expect(strip.lettering).toHaveLength(6);
  });

  it('ignores rejected, candidate and alternate takes and restores the untouched source', () => {
    const result = visibleStrip(strip, [
      take('plain', {}),
      { ...embedded, status: 'rejected' },
      { ...embedded, status: 'candidate' },
      { ...embedded, variant_id: 'other' },
    ]);
    expect(result).toBe(strip);
  });
});
