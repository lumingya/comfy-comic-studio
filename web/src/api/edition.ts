import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, data } from './client';
import { keys } from './keys';
import type { components } from './schema';
import type { Episode } from './types';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ImageFrame extends Box {
  fit: 'contain' | 'cover';
  focal_x: number;
  focal_y: number;
}

interface EditionPage {
  paper?: string | null;
  frames: ImageFrame[];
  partials?: { frames: ImageFrame[] }[];
  lines: { x1: number; y1: number; x2: number; y2: number; width: number; color: string }[];
  labels: (Box & {
    field: 'title' | 'episode_title' | 'number';
    font: 'serif' | 'sans' | 'bold';
    size: number;
    color: string;
    align: 'left' | 'center' | 'right';
    digits: number;
  })[];
}

export interface Edition {
  width: number;
  height: number;
  paper: string;
  pages: EditionPage[];
  landscape_pages?: EditionPage[];
  orientation?: 'episode' | 'page';
  actions: ('reorder' | 'zoom' | 'browse')[];
}

export type EditionOrder = components['schemas']['EditionOrder'];
const route = '/api/series/{series_id}/edition-orders/{template_id}';

export function useEditionOrder(
  seriesId: string | undefined,
  episodeId: string | undefined,
  templateId: string,
  enabled: boolean,
) {
  const client = useQueryClient();
  const queryKey = ['edition-order', seriesId, episodeId, templateId];
  const path = { series_id: seriesId!, template_id: templateId };
  const order = useQuery<EditionOrder>({
    queryKey,
    enabled: enabled && !!seriesId && !!episodeId,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const current = data(
        await api.GET(route, { params: { path, query: { episode_id: episodeId! } }, signal }),
      );
      const queryKey = keys.episode(current.episode_id);
      const episode = client.getQueryData<Episode>(queryKey);
      if (episode && episode.revision < current.episode_revision) {
        // After a conflicting edit, refresh the adopted thumbnails with the new permutation.
        await client.invalidateQueries({ queryKey }, { throwOnError: true });
      }
      return current;
    },
  });
  const save = useMutation({
    mutationFn: async (draft: EditionOrder): Promise<EditionOrder> =>
      data(
        await api.PUT(route, {
          params: { path },
          body: {
            episode_id: draft.episode_id,
            expected_series_revision: draft.series_revision,
            expected_episode_revision: draft.episode_revision,
            panel_ids: draft.panel_ids,
          },
        }),
      ),
    onSuccess: (saved) => {
      client.setQueryData(queryKey, saved);
      void client.invalidateQueries({ queryKey: keys.series(seriesId!) });
      const body = { episode_ids: [saved.episode_id], template_id: templateId };
      for (const key of ['album-preview', 'album-export-trial']) {
        void client.invalidateQueries({ queryKey: [key, body] });
      }
    },
  });
  return { order, save };
}
