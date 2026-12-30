import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Series } from '../../api/types';
import { episode, series } from '../../test/fixtures';
import { variableTable } from '../script/variables';
import { completionCandidates, variableReport } from './PromptSurface';
import { useKnownVariables, usePromptSources } from './storyboardPrompts';

function preset(title: string, values: Record<string, string>) {
  return {
    id: title,
    title,
    groups: [],
    bindings: [],
    entries: Object.entries(values).map(([key, value]) => ({
      id: key,
      key,
      label: '',
      value,
      hint: '',
      group_id: null,
    })),
  };
}

function hints(source: Series) {
  return renderHook(() => ({
    known: useKnownVariables(source),
    sources: usePromptSources(source),
  })).result.current;
}

describe('storyboard preset hints', () => {
  it('shows the real library providers without selecting or copying a preset', () => {
    const source: Series = {
      ...series,
      kind: 'workshop',
      bible: { ...series.bible, styles: [] },
      presets: [
        preset('潮池水彩', { style: '水彩', character: '守灯人', scene: '潮池', 小灯塔: '塔灯' }),
        preset('夜色', { style: '蓝墨水' }),
      ],
    };
    const { known, sources } = hints(source);
    expect(variableReport('{画风}，{角色}站在{场景}，{小灯塔}', known).defined).toEqual([
      '画风',
      '角色',
      '场景',
      '小灯塔',
    ]);
    const style = completionCandidates(known, sources).find((entry) => entry.key === '画风');
    expect(style?.preview).toBe('水彩');
    expect(style?.sources).toEqual([
      { title: '潮池水彩', value: '水彩' },
      { title: '夜色', value: '蓝墨水' },
    ]);
    expect(variableTable(source, episode.panels[0])['画风']).toBe('');
    expect(source.variables).toEqual({});
    expect(source.presets[0].entries.map((entry) => entry.key)).not.toContain('画风');
  });

  it('preserves exact spellings, intentional blanks and unrelated custom keys', () => {
    const { known, sources } = hints({
      ...series,
      variables: { 角色: '' },
      presets: [
        preset('潮池', { style: '水彩', character: '守灯人', 场景: '海岸', outfit: '风衣' }),
        preset('留白', { 画风: '' }),
      ],
    });
    expect(known.get('画风')).toBe(false);
    expect(sources.get('画风')).toEqual([{ title: '留白', value: '' }]);
    expect(known.get('角色')).toBe(false);
    expect(sources.has('角色')).toBe(false);
    expect(sources.get('scene')).toEqual([{ title: '潮池', value: '海岸' }]);
    expect(known.has('服装')).toBe(false);
  });

  it('does not suggest an alias that would introduce a cycle', () => {
    const { known, sources } = hints({
      ...series,
      variables: { 颜料: '{画风}' },
      presets: [preset('循环', { style: '{颜料}' })],
    });
    expect(known.has('画风')).toBe(false);
    expect(sources.has('画风')).toBe(false);
    expect(sources.get('style')).toEqual([{ title: '循环', value: '{颜料}' }]);
  });
});
