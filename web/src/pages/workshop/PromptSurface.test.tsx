import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import {
  PromptSurface,
  applyCompletion,
  completionCandidates,
  completionQueryAt,
  hasUnclosedBrace,
  rankCompletions,
  variableReport,
  variableUsage,
  type KnownVariables,
  type PromptSources,
} from './PromptSurface';

const known: KnownVariables = new Map([
  ['character', true],
  ['outfit', false],
  ['style', true],
]);
const sources: PromptSources = new Map([
  ['character', [{ title: '七海', value: 'nanami, short hair' }]],
  ['outfit', [{ title: '七海', value: '' }]],
  [
    'style',
    [
      { title: '七海', value: 'anime' },
      { title: '画风', value: 'watercolor' },
    ],
  ],
]);

describe('variable report', () => {
  it('uses the same trimmed keys, escapes and Unicode limit as assembly', () => {
    const input = '{character } {character} {天气\t} {{天气}}';
    expect(variableReport(input, known)).toEqual({
      names: ['character', '天气'],
      defined: ['character'],
      empty: [],
      unknown: ['天气'],
    });
    expect([...variableUsage([input])]).toEqual([
      ['character', 2],
      ['天气', 1],
    ]);
    const long = '𠮷'.repeat(64);
    expect([...variableUsage(['{' + long + '}', '{' + long + 'x}']).keys()]).toEqual([long]);
    expect(hasUnclosedBrace('Use {{ for a literal brace')).toBe(false);
    expect(hasUnclosedBrace('{{文字}} {scene')).toBe(true);
    render(<PromptSurface id="p" value={input} onChange={() => {}} known={known} />);
    const marks = document.querySelectorAll('mark[data-prompt-variable="character"]');
    expect(marks).toHaveLength(2);
    expect(marks[0].textContent).toBe('{character }');
    expect(marks[0]).toHaveAttribute('data-state', 'defined');
    expect(document.getElementById('p')).toHaveValue(input);
  });

  it('splits unique names by state and detects unclosed braces', () => {
    const r = variableReport('{character}, {outfit}, {天气}, {character}, {{escaped}}', known);
    expect(r.names).toEqual(['character', 'outfit', '天气']);
    expect(r.defined).toEqual(['character']);
    expect(r.empty).toEqual(['outfit']);
    expect(r.unknown).toEqual(['天气']);
    expect(hasUnclosedBrace('{char')).toBe(true);
    expect(hasUnclosedBrace('{{knees up}}')).toBe(false);
    expect(variableUsage(['{a} {b}', '{a}']).get('a')).toBe(2);
  });
});

describe('completion', () => {
  it('finds the open token at the caret, never inside {{ groups or escapes', () => {
    expect(completionQueryAt('1girl, {cha', 11)).toEqual({
      start: 7,
      end: 11,
      query: 'cha',
      closed: false,
    });
    expect(completionQueryAt('{', 1)).toEqual({ start: 0, end: 1, query: '', closed: false });
    expect(completionQueryAt('{cha}', 4)?.closed).toBe(true);
    expect(completionQueryAt('{{cha', 5)).toBeNull();
    expect(completionQueryAt('\\{cha', 5)).toBeNull();
    expect(completionQueryAt('{cha', 2)).toBeNull(); // caret inside the name
    expect(completionQueryAt('plain', 5)).toBeNull();
  });

  it('ranks prefix matches first and lists names used but undefined', () => {
    const used = variableUsage(['{character} {天气}']);
    const items = completionCandidates(known, sources, used);
    expect(items.map((i) => i.key).sort()).toEqual(['character', 'outfit', 'style', '天气']);
    expect(items.find((i) => i.key === '天气')).toMatchObject({ state: 'unknown', used: 1 });
    expect(items.find((i) => i.key === 'style')?.sources).toHaveLength(2);
    expect(rankCompletions(items, 'c').map((i) => i.key)).toEqual(['character']);
    expect(rankCompletions(items, '').map((i) => i.key)).toEqual([
      'character',
      'style',
      'outfit',
      '天气',
    ]);
    expect(rankCompletions(items, 'zzz')).toEqual([]);
  });

  it('replaces the token and reuses an existing closing brace', () => {
    const spaced = 'a {cha  } b';
    expect(applyCompletion(spaced, completionQueryAt(spaced, 6)!, 'character')).toEqual({
      text: 'a {character} b',
      caret: 13,
    });
    expect(
      applyCompletion('a {cha b', { start: 2, end: 6, query: 'cha', closed: false }, 'character'),
    ).toEqual({ text: 'a {character} b', caret: 13 });
    expect(
      applyCompletion('{cha}', { start: 0, end: 4, query: 'cha', closed: true }, 'character'),
    ).toEqual({ text: '{character}', caret: 11 });
  });
});

function Harness() {
  const [value, setValue] = useState('');
  return <PromptSurface id="p" value={value} onChange={setValue} known={known} sources={sources} />;
}

describe('<PromptSurface>', () => {
  it('keeps the summary foot as a sibling of the surface and marks every state', () => {
    render(
      <PromptSurface
        id="p"
        value="{character}, {outfit}, {天气"
        onChange={() => {}}
        known={known}
      />,
    );
    const area = document.getElementById('p')!;
    const surface = area.closest('.prompt-surface')!;
    expect(surface.querySelector('.prompt-editor-foot')).toBeNull();
    expect(surface.nextElementSibling).toHaveClass('prompt-editor-foot');
    expect(screen.getByText('识别到 2 个变量 · 1 个值为空（outfit）')).toBeInTheDocument();
    expect(screen.getByText('变量花括号尚未闭合；提示词权重写法可忽略。')).toBeVisible();
    expect(
      [...surface.querySelectorAll('mark')].map((m) => (m as HTMLElement).dataset.state),
    ).toEqual(['defined', 'empty']);
  });

  it('opens the listbox on "{", moves with arrows and completes with Enter', () => {
    render(<Harness />);
    const area = document.getElementById('p') as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: '1girl, {' } });
    const list = screen.getByRole('listbox', { name: '变量补全' });
    const options = () => [...list.querySelectorAll('[role=option]')].map((o) => o.textContent);
    expect(options()[0]).toContain('{character}');
    expect(options()[0]).toContain('七海');
    expect(area).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(area, { key: 'ArrowDown' });
    expect(list.querySelector('[role=option].active')?.textContent).toContain('{style}');
    expect(list.querySelector('[role=option].active')?.textContent).toContain('2 个预设');
    fireEvent.keyDown(area, { key: 'Enter' });
    expect(area).toHaveValue('1girl, {style}');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('dismisses completion when the caret moves or the author selects text', () => {
    render(<Harness />);
    const field = screen.getByRole('textbox') as HTMLTextAreaElement;
    field.focus();
    for (const [start, end] of [
      [0, 0],
      [0, 6],
      [6, 6],
    ]) {
      fireEvent.change(field, { target: { value: '' } });
      fireEvent.change(field, {
        target: { value: 'near { and {', selectionStart: 12, selectionEnd: 12 },
      });
      expect(screen.getByRole('listbox')).toBeVisible();
      field.setSelectionRange(start, end);
      fireEvent.select(field);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(true);
      expect(field).toHaveValue('near { and {');
    }
  });

  it('ignores a stale choice even before the browser dispatches selectionchange', () => {
    render(<Harness />);
    const field = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'at {' } });
    const option = screen.getAllByRole('option')[0];
    field.setSelectionRange(0, 0);
    fireEvent.click(option);
    expect(field).toHaveValue('at {');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.change(field, { target: { value: 'at {ch' } });
    field.setSelectionRange(0, 6);
    expect(fireEvent.keyDown(field, { key: 'Tab' })).toBe(true);
    expect(field).toHaveValue('at {ch');
  });

  it.each(['Tab', 'Enter', 'ArrowUp'])('leaves Shift+%s to the textarea', (key) => {
    render(<Harness />);
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: 'at {' } });
    expect(fireEvent.keyDown(field, { key, shiftKey: true })).toBe(true);
    expect(field).toHaveValue('at {');
  });

  it('keeps panning and cancelled touches separate from choosing a suggestion', () => {
    render(<Harness />);
    const field = screen.getByRole('textbox');
    field.focus();
    fireEvent.change(field, { target: { value: 'at {', selectionStart: 4, selectionEnd: 4 } });
    const options = screen.getAllByRole('option');
    fireEvent.pointerDown(options[1], { pointerType: 'touch' });
    fireEvent.pointerMove(options[1], { pointerType: 'touch' });
    fireEvent.pointerCancel(options[1], { pointerType: 'touch' });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(field).toHaveValue('at {');
    expect(field).toHaveFocus();
    fireEvent(window, new Event('resize'));
    expect(screen.getByRole('listbox')).toBeVisible();
    fireEvent.click(options[1]);
    expect(field).toHaveValue('at {style}');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('retains the full preset title when the completion source is visually truncated', () => {
    const title = '长篇角色预设设定集LongPresetTitle'.repeat(4);
    render(
      <PromptSurface
        id="p"
        value=""
        onChange={() => {}}
        known={new Map([['character', true]])}
        sources={new Map([['character', [{ title, value: 'nanami' }]]])}
      />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '{' } });
    const source = screen.getByRole('option').querySelector('.source');
    expect(source).toHaveTextContent(title);
    expect(source).toHaveAttribute('title', title);
  });

  it('leaves Enter to an active IME composition even while completion is open', () => {
    render(<Harness />);
    const area = document.getElementById('p') as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: '{' } });
    expect(screen.getByRole('listbox', { name: '变量补全' })).toBeInTheDocument();

    const composingEnter = createEvent.keyDown(area, {
      key: 'Enter',
      code: 'Enter',
      keyCode: 229,
      which: 229,
      isComposing: true,
    });
    expect((composingEnter as KeyboardEvent).keyCode).toBe(229);
    fireEvent(area, composingEnter);

    expect(composingEnter.defaultPrevented).toBe(false);
    expect(area).toHaveValue('{');
    expect(screen.getByRole('listbox', { name: '变量补全' })).toBeInTheDocument();
  });

  it('filters by prefix and closes on Escape without touching the text', () => {
    render(<Harness />);
    const area = document.getElementById('p') as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: '{ou' } });
    const list = screen.getByRole('listbox');
    expect([...list.querySelectorAll('[role=option]')]).toHaveLength(1);
    expect(list.querySelector('[role=option]')).toHaveClass('state-empty');
    fireEvent.keyDown(area, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(area).toHaveValue('{ou');
    fireEvent.change(area, { target: { value: '{zzz' } });
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
