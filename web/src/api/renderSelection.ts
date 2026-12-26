import type { PanelRequest } from './jobs';
import type { Episode } from './types';

/** Freeze which base frames were blank when the author chose to generate.
 * A later refresh must not turn a first image into an intentional extra candidate. */
export function renderSelection(
  episode: Episode,
  ids: readonly string[],
  requests: Record<string, PanelRequest[]> | undefined,
) {
  const selected = new Set(ids);
  if (!selected.size) return null;
  const panels = episode.panels.filter((panel) => selected.has(panel.id));
  if (panels.length !== selected.size) return null;
  const populated = new Set(
    episode.takes
      .filter((take) => !take.variant_id && take.status !== 'rejected')
      .map((take) => take.panel_id),
  );
  const blank = panels
    .filter(
      (panel) =>
        !panel.locked &&
        !populated.has(panel.id) &&
        !requests?.[panel.id]?.some((request) => request.state !== 'skipped'),
    )
    .map((panel) => panel.id);
  return {
    panel_ids: [...selected],
    variant_ids: [null],
    adopt_first: true,
    ...(blank.length ? { expected_blank_ids: blank } : {}),
  };
}
