import { expect, it } from 'vitest';
import { episode } from '../../test/fixtures';
import { findScriptText, focusScriptMatch, type SearchOptions } from './scriptSearch';

const opts: SearchOptions = { query: '雨', replacement: '晴', field: 'all', caseSensitive: false };

it('searches in story order and changes only authored prompt fields, preserving protected tokens', () => {
  const draft = structuredClone(episode);
  const [a, b] = draft.panels;
  a.description = '雨雨';
  a.dialogues[0].text = '☔ 雨';
  a.overrides = {
    ...a.overrides,
    raw_prompt: '{雨} 雨 refer_image(雨)',
    raw_negative: '雨',
    negative_prompt: '雨 unused',
    append_prompt: 'unused 雨',
  };
  b.locked = false;
  b.overrides = {
    ...b.overrides,
    negative_prompt: '雨',
    append_prompt: '雨',
    raw_negative: 'unused 雨',
  };
  draft.panels.reverse();
  const matches = findScriptText(draft, opts);
  expect(matches.map((m) => m.change?.after)).toEqual([
    '晴晴',
    '☔ 晴',
    '{雨} 晴 refer_image(雨)',
    '晴',
    '晴',
    '晴',
  ]);
  expect(matches[0]).toMatchObject({ number: 1, field: 'description', count: 2 });
  expect(matches[1].change).toMatchObject({ panel_id: 'p0', field: 'dialogue', dialogue_index: 0 });
  expect(matches[2]).toMatchObject({ count: 3, skipped: 2, first: { start: 4, end: 5 } });
  expect(
    findScriptText(draft, { ...opts, field: 'negative', panelIds: new Set(['p1']) }),
  ).toHaveLength(1);
  a.overrides.raw_prompt = '';
  expect(findScriptText(draft, { ...opts, field: 'positive' }).map((m) => m.panelId)).toEqual([
    'p1',
  ]);
});

it('uses literal search and replacement, including punctuation, dollar signs and Unicode', () => {
  const draft = structuredClone(episode);
  draft.panels[0].description = '🦊 A.*(i)[x] a.*(i)[x]';
  const options = { ...opts, query: 'a.*(i)[x]', replacement: '$&$1' };
  expect(findScriptText(draft, options)[0].change?.after).toBe('🦊 $&$1 $&$1');
  expect(findScriptText(draft, { ...options, caseSensitive: true })[0].change?.after).toBe(
    '🦊 A.*(i)[x] $&$1',
  );
  expect(findScriptText(draft, { ...opts, query: '🦊' })[0].first).toEqual({ start: 0, end: 2 });
  expect(findScriptText(draft, { ...opts, query: '' })).toEqual([]);
});

it('keeps protected, locked and invalid rows searchable without submitting them', () => {
  const draft = structuredClone(episode);
  const [a, b] = draft.panels;
  a.description = '{雨} refer_image(雨)';
  a.dialogues[0].text = '雨';
  a.overrides.raw_prompt = 'refer_雨image(1)';
  b.description = '雨';
  const matches = findScriptText(draft, { ...opts, replacement: '' });
  expect(matches.map((m) => m.reason)).toEqual(['protected', 'emptyLine', 'protected', 'locked']);
  expect(matches.every((m) => m.change === undefined)).toBe(true);
  draft.strip.lettering[0].locked = true;
  draft.strip.lettering[0].bridge_to = b.id;
  b.locked = false;
  expect(findScriptText(draft, opts).every((m) => m.reason === 'locked')).toBe(true);
});

it('selects the match in the correct dialogue line with textarea newline normalization', () => {
  const draft = structuredClone(episode);
  const lines = draft.panels[0].dialogues;
  lines.push({ ...lines[0], text: '🦊\r\n雨天' });
  const host = document.createElement('div');
  const row = document.createElement('div');
  row.className = 'dialogue-row';
  const textarea = document.createElement('textarea');
  textarea.value = lines[1].text;
  row.append(document.createElement('textarea'), textarea);
  host.append(row);
  document.body.append(host);
  try {
    focusScriptMatch(host, findScriptText(draft, opts)[0]);
    expect(textarea).toHaveFocus();
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe('雨');
  } finally {
    host.remove();
  }
});
