import type { Panel, Series } from '../../api/types';

const tags = (items: (string | null | undefined)[]) => items.filter(Boolean).join(', ');

/** Replay the frozen preset order, then protect values entered at assembly or edited later. */
export function presetVariables(series: Series, panel: Panel): Map<string, string> {
  const refs = series.preset_sources;
  const values = new Map<string, string>();
  if (
    !refs?.length ||
    refs.length !== series.presets.length ||
    new Set(refs.map((ref) => ref.id)).size !== refs.length ||
    refs.some((ref, index) => ref.preset_id !== series.presets[index].id)
  )
    return values;

  const baseline = new Map<string, string>();
  for (const [index, ref] of refs.entries()) {
    for (const entry of series.presets[index].entries) {
      baseline.set(entry.key, entry.value);
      values.set(entry.key, entry.value);
    }
    for (const [key, value] of Object.entries(panel.preset_values?.[ref.id] ?? {}))
      values.set(key, value);
  }
  for (const key of series.preset_input_keys ?? []) values.delete(key);
  for (const [key, value] of Object.entries(series.variables ?? {}))
    if (baseline.get(key) !== value) values.delete(key);
  return values;
}

/**
 * What `{name}` resolves to for this panel — the client mirror of `pipeline/variables.table`
 * (panel-local `$name` values → author inputs → presets → built-ins). Used to paint the prompt box;
 * the compiled preview from the server stays the source of truth.
 */
export function variableTable(series: Series, panel: Panel): Record<string, string> {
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
  for (const [k, v] of Object.entries(series.variables ?? {})) out[k] = String(v ?? '');
  for (const [key, value] of presetVariables(series, panel)) out[key] = value;
  for (const [k, v] of Object.entries(panel.overrides.values ?? {}))
    if (k.startsWith('$')) out[k.slice(1)] = String(v ?? '');
  return out;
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
