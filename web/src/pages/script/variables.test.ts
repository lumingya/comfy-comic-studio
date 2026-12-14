import { describe, expect, it } from 'vitest';
import { episode, series } from '../../test/fixtures';
import { suggestedVariables, variableTable } from './variables';

describe('variableTable (mirror of pipeline/variables.table)', () => {
  const panel = episode.panels[0];

  it('derives the built-ins from the panel and bible', () => {
    const withTags = {
      ...series,
      bible: {
        ...series.bible,
        characters: [{ ...series.bible.characters[0], tag_description: ['short black hair'] }],
      },
    };
    const table = variableTable(withTags, panel);
    expect(table.character).toBe('short black hair');
    expect(table.char1).toBe('short black hair');
    expect(table['林夏']).toBe('short black hair');
    expect(table.scene).toBe('convenience store');
    expect(table.style).toBe('watercolor');
    expect(table['描述']).toBe(panel.description);
  });

  it('lets series variables and panel $values override the built-ins', () => {
    const table = variableTable(
      { ...series, variables: { style: 'ink', weapon: 'katana' } },
      { ...panel, overrides: { ...panel.overrides, values: { $weapon: 'bow', steps: 30 } } },
    );
    expect(table.style).toBe('ink');
    expect(table.weapon).toBe('bow');
    expect(table.steps).toBeUndefined();
  });

  it('suggests the series presets before the built-ins', () => {
    expect(suggestedVariables({ ...series, variables: { weapon: '', style: '' } })).toEqual([
      'weapon',
      'style',
      'character',
      'scene',
    ]);
  });

  it('replays synced values in source order without overwriting manual inputs', () => {
    const preset = (id: string, keys: string[]) => ({
      id,
      title: id,
      groups: [],
      bindings: [],
      entries: keys.map((key) => ({
        id: key,
        key,
        value: id,
        label: '',
        hint: '',
        group_id: null,
      })),
    });
    const album = {
      ...series,
      presets: [preset('a', ['style', 'sky', 'coat', 'rain']), preset('b', ['sky'])],
      preset_sources: ['a', 'b'].map((id) => ({
        id: 'ref-' + id,
        source_series_id: 'workshop',
        preset_id: id,
        title: id,
      })),
      preset_input_keys: ['coat'],
      variables: { style: 'a', sky: 'b', coat: 'a', rain: 'manual' },
    };
    const synced = {
      ...panel,
      preset_values: {
        'ref-a': { style: 'ink', sky: 'storm', coat: 'blue', rain: 'light', fog: 'mist' },
      },
    };
    expect(variableTable(album, synced)).toMatchObject({
      style: 'ink',
      sky: 'b',
      coat: 'a',
      rain: 'manual',
      fog: 'mist',
    });
    expect(suggestedVariables(album, synced)).toContain('fog');
    expect(variableTable(album, panel)).toMatchObject({ style: 'a', sky: 'b' });
    expect(
      variableTable(album, {
        ...synced,
        overrides: { ...panel.overrides, values: { $style: 'panel' } },
      }).style,
    ).toBe('panel');
    expect(variableTable({ ...album, preset_sources: [] }, synced).style).toBe('a');
  });
});
