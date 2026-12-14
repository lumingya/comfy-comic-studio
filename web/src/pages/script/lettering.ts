import type { Episode, Take } from '../../api/types';

/** Compare direct sources of the adopted drawing. Changes upstream of a source only matter
 * after that source actually adopts a different image. */
export function changedReferencePanels(episode: Episode): Map<string, number[]> {
  const adopted = new Map(
    episode.takes
      .filter((take) => !take.variant_id && take.status === 'adopted')
      .map((take) => [take.panel_id, take]),
  );
  const numbers = new Map(
    [...episode.panels].sort((a, b) => a.order - b.order).map((p, index) => [p.id, index + 1]),
  );
  const changes = new Map<string, number[]>();
  for (const [panelId, take] of adopted) {
    const refs = take.parameter_snapshot?.refs;
    if (!Array.isArray(refs) || !numbers.has(panelId)) continue;
    const changed = new Set<number>();
    for (const ref of refs) {
      if (
        typeof ref?.owner !== 'string' ||
        !ref.owner.startsWith('panel:') ||
        typeof ref.asset_id !== 'string' ||
        !ref.asset_id ||
        ref.asset_id.startsWith('__panel_ref:')
      )
        continue;
      const source = ref.owner.slice(6);
      // Zero denotes a removed panel with no remaining display number.
      if (!numbers.has(source)) changed.add(0);
      else if (adopted.get(source)?.asset_id !== ref.asset_id) changed.add(numbers.get(source)!);
    }
    if (changed.size)
      changes.set(
        panelId,
        [...changed].sort((a, b) => a - b),
      );
  }
  return changes;
}

export function drawnLines(take: Take | undefined): string[] | undefined {
  const snapshot = take?.parameter_snapshot;
  const lines = snapshot?.lettering_texts;
  if (
    snapshot?.lettering_mode === 'model' &&
    Array.isArray(lines) &&
    lines.every((line) => typeof line === 'string')
  )
    return lines;
}
