import { describe, expect, it } from 'vitest';
import { previewVariables } from './previewVariables';

function expand(text: string, values: Record<string, string>) {
  return previewVariables(text, new Map(Object.entries(values)));
}

describe('frame variable preview', () => {
  it('renders empty values like assembly and keeps unknown variables and escapes', () => {
    const result = expand('{sender }|{blank}|{missing}|{blank}|{{blank}}', {
      sender: '{name}',
      name: '闻舟',
      blank: '',
    });
    expect(result.value).toBe('闻舟||{missing}||{blank}');
    expect(result.issues).toEqual([
      { name: 'blank', status: 'empty', chain: ['blank'] },
      { name: 'missing', status: 'unknown', chain: ['missing'] },
    ]);
    expect(expand('「{s}」', { s: '  ' }).value).toBe('「  」');
  });
  it('collapses escapes only after joining neighbouring replacements', () => {
    const result = expand('{open}{open}city{close}{close} {tag}', {
      open: '{',
      close: '}',
      tag: '{{scene}}',
    });
    expect(result.value).toBe('{city} {scene}');
    expect(result.issues).toEqual([]);
  });
  it('returns the bounded server output but diagnoses the first repeat in a chain', () => {
    const result = expand('请回答，{灯塔守望人}。', {
      灯塔守望人: '{收信人}',
      收信人: '{灯塔守望人}',
    });
    expect(result.value).toBe('请回答，{收信人}。');
    expect(result.issues).toEqual([
      { name: '灯塔守望人', status: 'cycle', chain: ['灯塔守望人', '收信人', '灯塔守望人'] },
    ]);
  });
  it('reports the deepest editable key, respects escaped literals at the limit', () => {
    const chain = { a: '{b}', b: '{c}', c: '{d}', d: '{e}', e: '{f}', f: 'done' };
    const result = expand('{a}', chain);
    expect(result.value).toBe('{f}');
    expect(result.issues).toEqual([
      { name: 'e', status: 'depth_limit', chain: ['a', 'b', 'c', 'd', 'e'] },
    ]);
    expect(expand('{a}', { ...chain, e: '{{f}}' })).toMatchObject({ value: '{f}', issues: [] });
    expect(expand('{b}', chain)).toMatchObject({ value: 'done', issues: [] });
  });
  it('bounds cascades with no output and clips without cutting a character in half', () => {
    const cascade = expand('{a}', { a: '{b}'.repeat(200), b: '{c}'.repeat(200), c: '' });
    expect(cascade.truncated).toBe(true);
    expect(cascade.issues).toHaveLength(1);
    const run = 'a'.repeat(11999);
    expect(expand('{big}', { big: run + '🌷' }).value).toBe(run + '…');
    expect(expand(run + 'x', {}).truncated).toBe(false);
  });
});
