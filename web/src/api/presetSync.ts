import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, data } from './client';
import { keys } from './keys';
import type { components } from './schema';

export type PresetSyncPreview = components['schemas']['PresetSyncPreview'];
type Apply = components['schemas']['PresetSyncApply'];

export function usePresetDiff(
  target: Pick<Apply, 'source_series_id' | 'preset_id' | 'album_id' | 'episode_id'>,
) {
  return useQuery({
    queryKey: ['preset-sync', target],
    queryFn: async ({ signal }) =>
      data(await api.POST('/api/preset-sync/preview', { body: target, signal })),
    // The selection belongs to the exact revisions the author has reviewed.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnReconnect: false,
  });
}

export function useApplyPreset() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: Apply) => data(await api.POST('/api/preset-sync/apply', { body })),
    onSuccess: async ({ episode_id, album_id }) => {
      await Promise.all(
        [
          keys.episode(episode_id),
          keys.episodesOf(album_id),
          ['prompt', episode_id],
          ['reading-preview', { id: episode_id }],
          ['panel-history', episode_id],
          keys.stripReport(episode_id),
        ].map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
    },
  });
}
