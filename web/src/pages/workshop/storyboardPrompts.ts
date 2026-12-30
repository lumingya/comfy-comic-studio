import { useMemo } from 'react';
import type { Panel, Series } from '../../api/types';
import { authoredPrompt } from '../script/authoredPrompt';
import { builtinFallbacks } from '../script/variables';
import type { KnownVariables, PromptSources } from './PromptSurface';

/** Library hints are possibilities. Never merge a fallback into an explicitly named entry. */
function* promptDefinitions(source: Series) {
  const layers = [
    ...source.presets,
    {
      title: undefined,
      entries: Object.entries(source.variables).map(([key, value]) => ({ key, value })),
    },
  ];
  const named = new Set<string>();
  for (const { title, entries } of layers) {
    for (const { key, value } of entries) {
      named.add(key);
      yield { key, value, title };
    }
  }
  for (const { title, entries } of layers) {
    const own = Object.fromEntries(entries.map(({ key, value }) => [key, value]));
    const aliases = builtinFallbacks({ ...source.variables, ...own }, named);
    for (const [key, peer] of aliases) {
      if (Object.hasOwn(own, peer)) yield { key, value: own[peer], title };
    }
  }
}

/** Every variable some preset defines (true when at least one gives it a value). */
export function useKnownVariables(source: Series): KnownVariables {
  return useMemo(() => {
    const known: KnownVariables = new Map();
    for (const { key, value } of promptDefinitions(source))
      known.set(key, known.get(key) || !!value.trim());
    return known;
  }, [source]);
}

/** Variable name → the presets defining it (title + value), in library order, for completion. */
export function usePromptSources(source: Series): PromptSources {
  return useMemo(() => {
    const sources: PromptSources = new Map();
    for (const { key, value, title } of promptDefinitions(source)) {
      if (title === undefined) continue;
      const list = sources.get(key) ?? [];
      list.push({ title, value });
      sources.set(key, list);
    }
    return sources;
  }, [source]);
}

export const promptOf = (p: Panel) => authoredPrompt(p.overrides).positive;
export const negativeOf = (p: Panel) => authoredPrompt(p.overrides).negative;
/** Assembly resolves every dialogue, including lines preserved from an imported story. */
export const frameTexts = (p: Panel) => [
  promptOf(p),
  negativeOf(p),
  ...p.dialogues.map((line) => line.text),
];
/** Legacy 只选空白分幕: neither a prompt nor dialogue. */
export const isEmptyFrame = (p: Panel) =>
  !promptOf(p).trim() && !p.dialogues.some((line) => line.text.trim());
