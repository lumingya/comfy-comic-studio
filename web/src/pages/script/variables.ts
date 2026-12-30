import type { Panel, Series } from '../../api/types';
import { PROMPT_TOKEN, type PromptSource } from '../workshop/PromptSurface';

const tags = (items: (string | null | undefined)[]) => items.filter(Boolean).join(', ');
const presetAliases = [
  ['character', '角色'],
  ['scene', '场景'],
  ['style', '画风'],
];

/** Borrow a value only for an unassigned, empty built-in. Match pipeline.variables._fallbacks. */
export function builtinFallbacks(values: Record<string, string>, authored: ReadonlySet<string>) {
  const candidates = new Map<string, string>();
  for (const [en, zh] of presetAliases) {
    if (!authored.has(zh) && !values[zh]?.trim() && values[en]?.trim()) candidates.set(zh, en);
    if (!authored.has(en) && !values[en]?.trim() && values[zh]?.trim()) candidates.set(en, zh);
  }

  // Follow references through all proposed aliases before accepting any of them.
  function loops(target: string, peer: string) {
    const names = new Set([peer]);
    for (const name of names) {
      const key = candidates.get(name) ?? name;
      if (!Object.hasOwn(values, key)) continue;
      for (const match of values[key].matchAll(PROMPT_TOKEN)) {
        const ref = match[1]?.trim();
        if (ref === target) return true;
        if (ref) names.add(ref);
      }
    }
    return false;
  }
  return new Map([...candidates].filter(([key, peer]) => !loops(key, peer)));
}

/** Replay the frozen preset order, then protect values entered at assembly or edited later. */
function presetEntries(series: Series, panel: Panel): Map<string, PromptSource> {
  const refs = series.preset_sources;
  const values = new Map<string, PromptSource>();
  if (
    !refs?.length ||
    refs.length !== series.presets.length ||
    new Set(refs.map((ref) => ref.id)).size !== refs.length ||
    refs.some((ref, index) => ref.preset_id !== series.presets[index].id)
  )
    return values;

  const baseline = new Map<string, string>();
  for (const [index, ref] of refs.entries()) {
    const { entries, title } = series.presets[index];
    for (const entry of entries) {
      baseline.set(entry.key, entry.value);
      values.set(entry.key, { title, value: entry.value });
    }
    for (const [key, value] of Object.entries(panel.preset_values?.[ref.id] ?? {}))
      values.set(key, { title, value });
  }
  for (const key of series.preset_input_keys ?? []) values.delete(key);
  for (const [key, value] of Object.entries(series.variables ?? {}))
    if (baseline.get(key) !== value) values.delete(key);
  return values;
}

export function presetVariables(series: Series, panel: Panel): Map<string, string> {
  return new Map([...presetEntries(series, panel)].map(([key, entry]) => [key, entry.value]));
}

/**
 * What `{name}` resolves to for this panel — the client mirror of `pipeline/variables.table`
 * (panel-local `$name` values → author inputs → presets → built-ins). Used to paint the prompt box;
 * the compiled preview from the server stays the source of truth.
 */
export function variableTable(series: Series, panel: Panel): Record<string, string> {
  return resolveVariables(series, panel).values;
}

export function resolveVariables(series: Series, panel: Panel) {
  const out: Record<string, string> = {};
  const cast: string[] = [];
  panel.characters.forEach((pc, i) => {
    const ch = series.bible.characters.find((c) => c.id === pc.character_id);
    if (!ch) return;
    const outfit = (ch.outfits ?? {})[pc.outfit] ?? [];
    const value = tags([...ch.tag_description, ch.trigger, ...outfit, ...(pc.tags ?? [])]);
    cast.push(value);
    if (i < 4) out[`char${i + 1}`] = value;
    out[ch.name] = value;
    out[ch.id!] = value;
  });
  out.character = out['角色'] = tags(cast);
  const loc = series.bible.locations.find((l) => l.id === panel.location_id);
  out.scene = out['场景'] = loc ? tags(loc.tags) : '';
  const style = series.bible.styles[0];
  out.style = out['画风'] = style ? tags(style.tag_description) : '';
  out.description = out['描述'] = panel.description;
  out.shot = panel.shot;
  out.angle = panel.angle;
  const authored = new Map(Object.entries(series.variables ?? {}));
  const presets = presetEntries(series, panel);
  for (const [key, entry] of presets) authored.set(key, entry.value);
  for (const [k, v] of Object.entries(panel.overrides.values ?? {}))
    if (k.startsWith('$')) authored.set(k.slice(1), String(v ?? ''));
  for (const [key, value] of authored) out[key] = String(value ?? '');
  const aliases = builtinFallbacks(out, new Set(authored.keys()));
  for (const [key, peer] of aliases) out[key] = out[peer];
  return { values: out, presets, aliases };
}

/** Variables worth offering as one-click chips: the series' own presets first, then built-ins. */
export function suggestedVariables(series: Series, panel?: Panel): string[] {
  const own = Object.keys(series.variables ?? {});
  if (panel) {
    for (const key of presetVariables(series, panel).keys()) if (!own.includes(key)) own.push(key);
  }
  const builtins = ['character', 'style', 'scene'].filter((k) => !own.includes(k));
  return [...own, ...builtins];
}
