import type { Episode, EpisodeDraftPatch, Panel } from '../api/types';
import { sameDraftValue as equal } from './draftValue';

export type DraftFields = Partial<Pick<Episode, 'title' | 'synopsis' | 'base_prompt'>> & {
  panel?: { id: string; values: Partial<Panel> };
};

export type DraftSide = 'mine' | 'latest';
export type DraftOption = {
  key: string;
  before: unknown;
  mine: unknown;
  latest: unknown;
  conflict: boolean;
  missing: boolean;
  write: (patch: EpisodeDraftPatch) => void;
};

const promptKeys = ['raw_prompt', 'raw_negative', 'append_prompt', 'negative_prompt'] as const;
const prompt = (p: Panel['overrides']) => Object.fromEntries(promptKeys.map((k) => [k, p[k]]));

export function compareDraft(base: Episode, local: DraftFields, latest: Episode) {
  const options: DraftOption[] = [];
  const add = (
    key: string,
    before: unknown,
    mine: unknown,
    saved: unknown,
    write: DraftOption['write'],
    missing = false,
    check = false,
  ) => {
    if (equal(mine, before) || (!missing && equal(mine, saved))) return;
    options.push({
      key,
      before,
      mine,
      latest: saved,
      conflict: missing || check || !equal(before, saved),
      missing,
      write,
    });
  };
  for (const key of ['title', 'synopsis', 'base_prompt'] as const) {
    const value = local[key];
    if (value !== undefined)
      add(key, base[key], value, latest[key], (patch) => (patch[key] = value));
  }

  const panel = local.panel;
  const prior = base.panels.find((p) => p.id === panel?.id);
  const current = latest.panels.find((p) => p.id === panel?.id);
  if (panel && prior) {
    const put =
      (values: Record<string, unknown>, override = false) =>
      (patch: EpisodeDraftPatch) => {
        patch.panel_id = panel.id;
        const changes = (patch.changes ??= {});
        if (override) Object.assign((changes.overrides ??= {}), values);
        else Object.assign(changes, values);
      };
    const moved = !equal(
      [...base.panels].sort((a, b) => a.order - b.order).map((p) => p.id),
      [...latest.panels].sort((a, b) => a.order - b.order).map((p) => p.id),
    );
    const check = moved || prior.locked !== current?.locked;
    for (const key of Object.keys(panel.values) as (keyof Panel)[]) {
      if (key === 'order' || key === 'id' || key === 'overrides') continue;
      const value = panel.values[key];
      add(
        'panel.' + key,
        prior[key],
        value,
        current?.[key],
        put({ [key]: value }),
        !current,
        check,
      );
    }
    const overrides = panel.values.overrides;
    if (overrides) {
      const a = prior.overrides;
      const b = current?.overrides;
      const regroup =
        (a.raw_prompt == null) !== (overrides.raw_prompt == null) ||
        (a.raw_prompt == null) !== (b?.raw_prompt == null);
      // Switching prompt modes moves both positive and negative text between fields.
      // A partial choice would silently leave some of that text inactive.
      if (regroup)
        add(
          'promptMode',
          prompt(a),
          prompt(overrides),
          b && prompt(b),
          put(prompt(overrides), true),
          !current,
          check,
        );
      for (const key of Object.keys(overrides) as (keyof Panel['overrides'])[]) {
        if (regroup && promptKeys.some((k) => k === key)) continue;
        add(
          'overrides.' + key,
          a[key],
          overrides[key],
          b?.[key],
          put({ [key]: overrides[key] }, true),
          !current,
          check,
        );
      }
    }
    return { options, moved, deleted: !current, order: current?.order ?? prior.order };
  }
  if (panel) throw new Error('Missing original panel');
  return { options, moved: false, deleted: false, order: null };
}

export function reviewedPatch(
  revision: number,
  options: DraftOption[],
  choices: Record<string, DraftSide>,
) {
  const body: EpisodeDraftPatch = { revision };
  let count = 0;
  for (const item of options) {
    const side = choices[item.key] ?? (item.conflict ? undefined : 'mine');
    if (!side || (side === 'mine' && item.missing)) return null;
    if (side === 'mine') {
      item.write(body);
      count++;
    }
  }
  return { body, count };
}

/** Reconstruct the authored fields of a PATCH against the version the author reviewed.
 * Prompt modes can regroup on the next comparison, so keep the complete accepted overrides. */
export function submittedFields(base: Episode, patch: EpisodeDraftPatch): DraftFields {
  const fields: DraftFields = {};
  for (const key of ['title', 'synopsis', 'base_prompt'] as const) {
    const value = patch[key];
    if (value != null) fields[key] = value;
  }
  if (patch.panel_id && patch.changes) {
    const panel = base.panels.find((p) => p.id === patch.panel_id);
    if (!panel) throw new Error('Missing original panel');
    const { overrides, ...changes } = patch.changes;
    const values: Partial<Panel> = { ...changes };
    if (overrides) values.overrides = Object.assign({}, panel.overrides, overrides);
    fields.panel = { id: panel.id, values };
  }
  return fields;
}
