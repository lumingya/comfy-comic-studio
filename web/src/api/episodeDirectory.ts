import { useQuery } from '@tanstack/react-query';
import i18n from '../i18n';
import { api, data } from './client';
import { keys } from './keys';
import type { EpisodeSummary, Page } from './types';

/** Pickers need the whole ordered directory, never the heavy episode documents. */
export async function listEpisodeDirectory(
  seriesId: string,
  signal?: AbortSignal,
): Promise<EpisodeSummary[]> {
  // A concurrent import or deletion can shift a page boundary. Retry the read once,
  // without ever letting a partial list through to a reorder or multi-book export.
  for (let attempt = 0; attempt < 2; attempt++) {
    const items: EpisodeSummary[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const offset = items.length;
      const page = data(
        await api.GET('/api/series/{series_id}/episodes', {
          params: { path: { series_id: seriesId }, query: { offset, limit: 200 } },
          signal,
        }),
      ) as unknown as Page<EpisodeSummary>;
      signal?.throwIfAborted();
      const count = page.total ?? page.items.length;
      if (total !== undefined && count !== total) break;
      total = count;
      items.push(...page.items);
      for (const item of page.items) seen.add(item.id);
      if (seen.size !== items.length || items.length > total) break;
      if (items.length === total) return items;
      if (items.length === offset) break;
    }
  }
  throw new Error(i18n.t('longform.directoryChanged'));
}

export function useEpisodeDirectory(seriesId: string | undefined) {
  return useQuery({
    queryKey: [...keys.episodesOf(seriesId ?? ''), 'directory'],
    enabled: !!seriesId,
    queryFn: ({ signal }) => listEpisodeDirectory(seriesId!, signal),
  });
}
