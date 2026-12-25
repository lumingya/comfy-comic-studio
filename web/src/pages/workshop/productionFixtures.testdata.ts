import { episode } from '../../test/fixtures';
import type { ProductionEpisode, ProductionItem, ProductionJob } from './taskProgress';

export function productionEpisode(jobs: ProductionJob[] = [], adopted = true): ProductionEpisode {
  return {
    id: episode.id,
    title: episode.title,
    series_id: episode.series_id,
    order: episode.order,
    panels: episode.panels.map((p, index) => ({
      id: p.id,
      order: p.order,
      description: p.description,
      prompt: p.overrides.raw_prompt ?? '',
      locked: false,
      tries: 1,
      has_candidate: false,
      asset_id: adopted && index === 0 ? 'asset_0' : null,
    })),
    jobs,
  };
}

export function renderJob(
  id: string,
  state: ProductionJob['state'],
  items: ProductionItem[],
  extra: Partial<ProductionJob> = {},
): ProductionJob {
  return { id, state, paused: state === 'paused', owner: episode.id, error: null, items, ...extra };
}

export function renderItem(
  idx: number,
  panel_id: string,
  state: ProductionItem['state'],
  message = '',
): ProductionItem {
  return {
    idx,
    epoch: 1,
    panel_id,
    state,
    error: message ? { kind: 'unreachable', message } : null,
  };
}
