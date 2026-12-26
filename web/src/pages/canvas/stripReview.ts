import type { Episode, LetteringLayer, Strip, Take } from '../../api/types';
import type { DraftSide } from '../../app/draftReview';
import { pickAdopted } from './adopted';

type Setting = 'width' | 'margin' | 'background' | 'text_direction';
type Framing = { box: number[]; crop?: number[] };
export type StripValue = string | number | Framing | LetteringLayer | undefined;
export interface StripChange {
  key: string;
  field: Setting | 'panel' | 'layer';
  number?: number;
  before: StripValue;
  mine: StripValue;
  latest: StripValue;
  conflict: boolean;
  missing: boolean;
  imageChanged?: boolean;
  previewAsset?: string;
  apply: (strip: Strip) => void;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const layerMap = (strip: Strip) => new Map(strip.lettering.map((l) => [l.id, l]));
const framing = (strip: Strip, id: string) =>
  strip.panel_boxes[id] ? { box: strip.panel_boxes[id], crop: strip.crops[id] } : undefined;

/** Reapply only author edits to the latest canvas. Keep coupled geometry (box and crop,
 * bubble and tail) together; a deleted panel or replaced layer cannot be resurrected. */
export function compareStrip(
  base: Strip,
  draft: Strip,
  remote: Episode,
  baseTakes: Take[],
): StripChange[] {
  const latest = remote.strip;
  const panels = new Map(remote.panels.map((p) => [p.id, p.order + 1]));
  const images = pickAdopted(remote.takes);
  const originalImages = pickAdopted(baseTakes);
  const changedImage = (id: string) => images[id] !== originalImages[id];
  const changes: StripChange[] = [];
  const add = (
    item: Omit<StripChange, 'conflict' | 'missing'>,
    missing = false,
    related = false,
  ) => {
    if (same(item.mine, item.before) || same(item.mine, item.latest)) return;
    changes.push({
      ...item,
      missing,
      conflict: missing || !!item.imageChanged || related || !same(item.before, item.latest),
    });
  };
  for (const field of ['width', 'margin', 'background', 'text_direction'] as const) {
    add({
      key: field,
      field,
      before: base[field],
      mine: draft[field],
      latest: latest[field],
      apply: (strip) => Object.assign(strip, { [field]: draft[field] }),
    });
  }
  const replaced = base.rasterized !== latest.rasterized;
  const empty = !Object.keys(latest.panel_boxes).length;
  const missingPanel = (id: string) => !panels.has(id) || !latest.panel_boxes[id] || !images[id];
  for (const id of Object.keys(draft.panel_boxes)) {
    add(
      {
        key: 'panel:' + id,
        field: 'panel',
        number: panels.get(id),
        imageChanged: changedImage(id),
        previewAsset: images[id],
        before: framing(base, id),
        mine: framing(draft, id),
        latest: framing(latest, id),
        apply: (strip) => {
          strip.panel_boxes[id] = draft.panel_boxes[id];
          if (draft.crops[id]) strip.crops[id] = draft.crops[id];
          else delete strip.crops[id];
          if (!same(base.panel_boxes[id], draft.panel_boxes[id])) strip.manual = true;
        },
      },
      replaced || missingPanel(id),
      base.width !== latest.width,
    );
  }
  const original = layerMap(base);
  const mine = layerMap(draft);
  const current = layerMap(latest);
  const changedGeometry =
    base.width !== latest.width || !same(base.panel_boxes, latest.panel_boxes);
  let number = 0;
  for (const id of new Set([...original.keys(), ...mine.keys()])) {
    number++;
    const layer = mine.get(id);
    const before = original.get(id);
    const saved = current.get(id);
    const targets = [layer?.panel_id, layer?.bridge_to].filter((v): v is string => !!v);
    add(
      {
        key: 'layer:' + id,
        field: 'layer',
        number,
        imageChanged: targets.some(changedImage),
        before,
        mine: layer,
        latest: saved,
        apply: (strip) => {
          const index = strip.lettering.findIndex((l) => l.id === id);
          if (!layer) strip.lettering.splice(index, 1);
          else if (index < 0) strip.lettering.push(layer);
          else strip.lettering[index] = layer;
        },
      },
      replaced || (!!before && !saved) || (!!layer && (empty || targets.some(missingPanel))),
      changedGeometry || targets.some((key) => !same(base.crops[key], latest.crops[key])),
    );
  }
  return changes;
}

export function reviewedStrip(
  latest: Strip,
  changes: StripChange[],
  choices: Record<string, DraftSide>,
) {
  const strip = {
    ...latest,
    crops: { ...latest.crops },
    panel_boxes: { ...latest.panel_boxes },
    lettering: [...latest.lettering],
  };
  let count = 0;
  for (const item of changes) {
    const side = choices[item.key] ?? (item.conflict ? undefined : 'mine');
    if (!side || (side === 'mine' && item.missing)) return;
    if (side === 'mine') {
      item.apply(strip);
      count++;
    }
  }
  return { strip, count };
}
