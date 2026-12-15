import type { Episode, PanelTextChange } from '../../api/types';
import { PROMPT_TOKEN } from '../workshop/PromptSurface';
import { authoredPrompt } from './authoredPrompt';

export type SearchField = PanelTextChange['field'];
export type SearchFilter = SearchField | 'all';
type Range = { start: number; end: number };
type Skip = 'locked' | 'protected' | 'emptyLine' | 'tooLong' | 'unchanged';

export interface ScriptMatch {
  key: string;
  panelId: string;
  number: number;
  field: SearchField;
  dialogueIndex?: number;
  before: string;
  count: number;
  first: Range;
  skipped: number;
  reason?: Skip;
  change?: PanelTextChange;
}

export interface SearchOptions {
  query: string;
  replacement?: string;
  field: SearchFilter;
  caseSensitive: boolean;
  panelIds?: ReadonlySet<string>;
}

const reference = /refer_image\s*\([^()]*\)/g;
const referenceStart = /refer_image\s*\\?\(/g;
const protectedPatterns = [PROMPT_TOKEN, reference, referenceStart];
const sameTokens = (a: string, b: string) =>
  protectedPatterns.every((pattern) => {
    const left = a.match(pattern) ?? [];
    const right = b.match(pattern) ?? [];
    return left.length === right.length && left.every((token, i) => token === right[i]);
  });

function inspect(
  row: Omit<ScriptMatch, 'first' | 'count' | 'skipped'>,
  pattern: RegExp,
  replacement: string | undefined,
  locked: boolean,
): ScriptMatch | null {
  const { before, field, dialogueIndex: dialogue_index, panelId: panel_id } = row;
  pattern.lastIndex = 0;
  let hit = pattern.exec(before);
  if (!hit) return null;
  let first = { start: hit.index, end: hit.index + hit[0].length };
  const protectedRanges = protectedPatterns
    .flatMap((token) =>
      Array.from(before.matchAll(token), (m) => ({
        start: m.index,
        end: m.index + m[0].length,
      })),
    )
    .sort((a, b) => a.start - b.start);
  let count = 0;
  let skipped = 0;
  let token = 0;
  let cursor = 0;
  let size = before.length;
  let after = '';
  let tooLong = false;
  do {
    const start = hit.index;
    const end = start + hit[0].length;
    count++;
    while (protectedRanges[token]?.end <= start) token++;
    if (protectedRanges[token]?.start < end) skipped++;
    else if (replacement !== undefined && !locked && !tooLong) {
      if (count - skipped === 1) first = { start, end };
      size += replacement.length - hit[0].length;
      if (size > 1_048_576) tooLong = true;
      else {
        after += before.slice(cursor, start) + replacement;
        cursor = end;
      }
    }
  } while ((hit = pattern.exec(before)));
  const result: ScriptMatch = { ...row, count, skipped, first };
  if (locked) return { ...result, reason: 'locked' };
  if (skipped === count) return { ...result, reason: 'protected' };
  if (replacement === undefined) return result;
  if (tooLong) return { ...result, reason: 'tooLong' };
  after += before.slice(cursor);
  if (field === 'dialogue') {
    after = after.trim();
    if (!after) return { ...result, reason: 'emptyLine' };
  }
  if (before === after) return { ...result, reason: 'unchanged' };
  if (!sameTokens(before, after)) return { ...result, reason: 'protected' };
  result.change = { panel_id, field, before, after, dialogue_index };
  return result;
}

/** Literal search in story order. A result represents one field or one dialogue line. */
export function findScriptText(episode: Episode, options: SearchOptions): ScriptMatch[] {
  if (!options.query) return [];
  const pattern = new RegExp(
    options.query.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'),
    options.caseSensitive ? 'gu' : 'giu',
  );
  const locked = new Set(
    episode.strip.lettering.filter((l) => l.locked).flatMap((l) => [l.panel_id, l.bridge_to]),
  );
  const results: ScriptMatch[] = [];
  const ordered = [...episode.panels].sort((a, b) => a.order - b.order);
  ordered.forEach((panel, index) => {
    if (options.panelIds && !options.panelIds.has(panel.id)) return;
    const add = (field: SearchField, before: string, dialogueIndex?: number) => {
      if (options.field !== 'all' && options.field !== field) return;
      const row = inspect(
        {
          key: JSON.stringify([panel.id, field, dialogueIndex]),
          panelId: panel.id,
          number: index + 1,
          field,
          dialogueIndex,
          before,
        },
        pattern,
        options.replacement,
        panel.locked || locked.has(panel.id),
      );
      if (row) results.push(row);
    };
    const prompt = authoredPrompt(panel.overrides);
    add('description', panel.description);
    panel.dialogues.forEach((line, i) => add('dialogue', line.text, i));
    add('positive', prompt.positive);
    add('negative', prompt.negative);
  });
  return results;
}

export function focusScriptMatch(container: HTMLElement, match: ScriptMatch) {
  const selectors: Record<SearchField, string> = {
    description: '.panel-title-input',
    positive: '.panel-prompt-completion textarea',
    negative: '.script-negative textarea',
    dialogue: '.dialogue-row textarea',
  };
  const input = container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    selectors[match.field],
  )[match.dialogueIndex ?? 0];
  if (!input) return;
  const details = input.closest('details');
  if (details) details.open = true;
  input.focus({ preventScroll: true });
  input.scrollIntoView?.({ block: 'center' });
  const normalized = (text: string) =>
    input instanceof HTMLTextAreaElement
      ? text.replace(/\r\n?/g, '\n')
      : text.replace(/[\r\n]/g, '');
  if (input.value === normalized(match.before)) {
    input.setSelectionRange(
      normalized(match.before.slice(0, match.first.start)).length,
      normalized(match.before.slice(0, match.first.end)).length,
    );
  }
}
