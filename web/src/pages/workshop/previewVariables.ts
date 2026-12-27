import { PROMPT_TOKEN } from './PromptSurface';

// Match pipeline.variables.expand and its diagnostic traversal. Keep the editor bounded
// even when a short expression repeatedly expands to empty strings.
const MAX_DEPTH = 4;
const PREVIEW_LENGTH = 12_000;

export type PreviewIssue = {
  name: string;
  status: 'unknown' | 'empty' | 'cycle' | 'depth_limit';
  chain: string[];
};

function referencesVariable(value: string) {
  for (const match of value.matchAll(PROMPT_TOKEN)) if (match[1]) return true;
  return false;
}

export function previewVariables(text: string, values: ReadonlyMap<string, string>) {
  const issues = new Map<string, PreviewIssue>();
  const fragments: string[] = [];
  let space = PREVIEW_LENGTH;
  let steps = PREVIEW_LENGTH;
  let truncated = false;
  function append(value: string) {
    if (!value || truncated) return;
    if (value.length > space) {
      truncated = true;
      // Do not split a UTF-16 pair when clipping a long value.
      if (space > 0 && /[\uD800-\uDBFF]/.test(value[space - 1])) space--;
    }
    fragments.push(value.slice(0, space));
    space -= Math.min(space, value.length);
  }

  function walk(input: string, chain: string[], diagnose: boolean) {
    let start = 0;
    for (const match of input.matchAll(PROMPT_TOKEN)) {
      append(input.slice(start, match.index));
      if (truncated || --steps < 0) {
        truncated = true;
        return;
      }
      const [token, key] = match;
      start = match.index + token.length;
      if (!key) {
        append(token);
        continue;
      }
      const name = key.trim();
      const raw = values.get(name);
      const path = [...chain, name];
      const limit = chain.length >= MAX_DEPTH;
      let status: PreviewIssue['status'] | undefined;
      if (diagnose) {
        if (raw === undefined) status = 'unknown';
        else if (chain.includes(name)) status = 'cycle';
        else if (!raw.trim()) status = 'empty';
        else if (limit && referencesVariable(raw)) status = 'depth_limit';
        // A repeated variable is fixed once for the whole field.
        if (status && !issues.has(name)) issues.set(name, { name, status, chain: path });
      }
      if (raw === undefined) append(token);
      else if (limit) append(raw);
      else walk(raw, path, diagnose && !status);
      if (truncated) return;
    }
    append(input.slice(start));
  }
  walk(text, [], true);
  // Escapes can span the boundary between two substituted values.
  const value = fragments.join('').replaceAll('{{', '{').replaceAll('}}', '}');
  return { value: value + (truncated ? '…' : ''), issues: [...issues.values()], truncated };
}
