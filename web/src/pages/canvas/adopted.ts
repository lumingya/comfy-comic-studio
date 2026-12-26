import type { Strip, Take } from '../../api/types';

/**
 * The take the compositor uses per panel — mirrors `Episode.adopted()` on the server for the base
 * version: adoption is exclusive per panel, and the first adopted take wins.
 */
export function pickAdopted(takes: Take[]): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const tk of takes) {
    if (tk.status !== 'adopted' || tk.variant_id) continue;
    picked[tk.panel_id] ??= tk.asset_id;
  }
  return picked;
}

/** Match pipeline.lettering_text. The canvas keeps the original layers for undo and saving;
 * switching back to an unlettered image should bring its automatic bubbles back intact. */
export function visibleStrip(strip: Strip, takes: Take[]): Strip {
  const embedded = new Set(
    takes
      .filter(
        (take) =>
          take.status === 'adopted' &&
          !take.variant_id &&
          take.parameter_snapshot?.lettering_mode === 'model',
      )
      .map((take) => take.panel_id),
  );
  if (!embedded.size) return strip;
  const lettering = strip.lettering.filter(
    (layer) =>
      !layer.panel_id ||
      !embedded.has(layer.panel_id) ||
      layer.manual_text ||
      (layer.source_text === null && layer.source_location_id === null),
  );
  return lettering.length === strip.lettering.length ? strip : { ...strip, lettering };
}
