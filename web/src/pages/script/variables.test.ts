import { describe, expect, it } from 'vitest';
import { episode, series } from '../../test/fixtures';
import { biblePromptSources } from './biblePrompts';
import { suggestedVariables, variableTable } from './variables';

describe('variableTable (mirror of pipeline/variables.table)', () => {
  const panel = episode.panels[0];
  const unbound = { ...series, bible: { ...series.bible, locations: [], styles: [] } };
  const labels = { bible: (name: string) => name, series: '作品变量', panel: '本幕' };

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
    expect(table['画风']).toBe('watercolor');
    expect(table.weapon).toBe('bow');
    expect(table.steps).toBeUndefined();
  });

  it('borrows only missing built-in values and labels the effective author layer', () => {
    const source = {
      ...unbound,
      variables: { style: '水彩', 角色: '守灯人', scene: '潮池', description: '旁白' },
    };
    const local = {
      ...panel,
      description: '',
      overrides: { ...panel.overrides, values: { $style: '本幕水彩', $场景: '' } },
    };
    expect(variableTable(source, local)).toMatchObject({
      style: '本幕水彩',
      画风: '本幕水彩',
      character: '守灯人',
      角色: '守灯人',
      scene: '潮池',
      场景: '',
      描述: '',
    });
    const sources = biblePromptSources(source, local, labels);
    expect(sources.get('画风')).toEqual([{ title: '本幕', value: '本幕水彩' }]);
    expect(sources.get('character')).toEqual([{ title: '作品变量', value: '守灯人' }]);
    expect(sources.get('场景')).toEqual([{ title: '本幕', value: '' }]);
    expect(source.variables).not.toHaveProperty('画风');
    const blank = { ...source, variables: { style: '', 画风: '铅笔' } };
    expect(variableTable(blank, panel)).toMatchObject({ style: '', 画风: '铅笔' });
  });

  it('keeps escaped references and rejects direct, indirect and cross-alias cycles', () => {
    const resolve = (variables: Record<string, string>) =>
      variableTable({ ...unbound, variables }, panel);
    expect(resolve({ style: '{{画风}}' })['画风']).toBe('{{画风}}');
    expect(resolve({ 画风: '{style}' }).style).toBe('');
    expect(resolve({ style: '{颜料}', 颜料: '{画风 }' })['画风']).toBe('');
    expect(resolve({ style: '{角色}', character: '{画风}' })).toMatchObject({
      画风: '',
      角色: '',
      style: '{角色}',
      character: '{画风}',
    });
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
    const noStyle = { ...album, bible: unbound.bible };
    expect(variableTable(noStyle, synced)['画风']).toBe('ink');
    expect(variableTable(noStyle, panel)['画风']).toBe('a');
    expect(biblePromptSources(noStyle, synced, labels).get('画风')).toEqual([
      { title: 'a', value: 'ink' },
    ]);
    const edited = { ...noStyle, variables: { ...noStyle.variables, style: '手绘' } };
    expect(biblePromptSources(edited, synced, labels).get('画风')).toEqual([
      { title: '作品变量', value: '手绘' },
    ]);
    expect(variableTable({ ...noStyle, preset_input_keys: ['style'] }, synced)['画风']).toBe('a');
    expect(synced.preset_values['ref-a']).not.toHaveProperty('画风');
  });
});
