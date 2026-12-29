import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { api, data } from './client';
import { keys } from './keys';
import type {
  Episode,
  EpisodeCreate,
  EpisodeDraftPatch,
  EpisodeSummary,
  Page,
  Panel,
  PanelPromptEdit,
  PanelTextEdit,
  PromptPreview,
  Series,
} from './types';

const PAGE = 50;

function newestSeries(current: Series | undefined, incoming: Series): Series {
  return current && (current.revision ?? 0) > (incoming.revision ?? 0) ? current : incoming;
}

// ------------------------------------------------------------------ series
export function useSeriesList(deleted = false) {
  return useQuery({
    queryKey: keys.seriesList(deleted),
    queryFn: async () => data(await api.GET('/api/series', { params: { query: { deleted } } })),
  });
}

export function useSeries(id: string | undefined) {
  return useQuery({
    queryKey: keys.series(id ?? ''),
    enabled: !!id,
    structuralSharing: (current, incoming) =>
      newestSeries(current as Series | undefined, incoming as Series),
    queryFn: async ({ signal }) =>
      data(
        await api.GET('/api/series/{series_id}', { params: { path: { series_id: id! } }, signal }),
      ),
  });
}

export function useCreateSeries() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: { title: string; subtitle?: string }) =>
      data(await api.POST('/api/series', { body: { subtitle: '', ...body } })),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['series'] }),
  });
}

export type SeriesChanges = Partial<
  Pick<Series, 'title' | 'subtitle' | 'status' | 'bible' | 'variants' | 'variables' | 'presets'>
> & {
  default_profile_id?: string | null;
  cover_asset_id?: string | null;
  /** Panels rendered at once for this album (None = the queue default). */
  concurrency?: number | null;
};

export function usePatchSeries(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: SeriesChanges) =>
      data(
        await api.PATCH('/api/series/{series_id}', {
          params: { path: { series_id: id } },
          body: body as never,
        }),
      ),
    onSuccess: (series) => {
      void qc.cancelQueries({ queryKey: keys.series(id), exact: true });
      qc.setQueryData<Series>(keys.series(id), (current) => newestSeries(current, series));
      qc.invalidateQueries({ queryKey: keys.seriesList() });
    },
  });
}

export function useTrashSeries() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      api.DELETE('/api/series/{series_id}', { params: { path: { series_id: id } } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['series'] });
      qc.invalidateQueries({ queryKey: keys.trash });
    },
  });
}

// ---------------------------------------------------------------- episodes
/** The first page of a series' episodes, sharing the cache of useEpisodes / useAllEpisodes. */
export const episodePageQuery = (seriesId: string) => ({
  queryKey: keys.episodes(seriesId, 0),
  queryFn: async () =>
    data(
      await api.GET('/api/series/{series_id}/episodes', {
        params: { path: { series_id: seriesId }, query: { offset: 0, limit: PAGE } },
      }),
    ) as unknown as Page<EpisodeSummary>,
});

/** One episode with panels and takes, sharing the cache of useEpisode. */
export const episodeQuery = (id: string) => ({
  queryKey: keys.episode(id),
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    data(
      await api.GET('/api/episodes/{episode_id}', { params: { path: { episode_id: id } }, signal }),
    ),
});

export function useEpisodes(seriesId: string | undefined, offset = 0) {
  return useQuery({
    queryKey: keys.episodes(seriesId ?? '', offset),
    enabled: !!seriesId,
    queryFn: async () =>
      data(
        await api.GET('/api/series/{series_id}/episodes', {
          params: { path: { series_id: seriesId! }, query: { offset, limit: PAGE } },
        }),
      ) as unknown as Page<EpisodeSummary>,
  });
}

/** Every series with its (first page of) episodes: the workshop's 「当前分镜」 picker. */
export function useAllEpisodes(enabled = true) {
  const list = useSeriesList();
  const series = list.data ?? [];
  const pages = useQueries({
    queries: enabled ? series.map((s) => episodePageQuery(s.id)) : [],
  });
  return {
    isLoading: list.isLoading || pages.some((p) => p.isLoading),
    groups: series.map((s, i) => ({ series: s, episodes: pages[i]?.data?.items ?? [] })),
  };
}

export function useEpisode(id: string | undefined) {
  return useQuery({
    ...episodeQuery(id ?? ''),
    enabled: !!id,
  });
}

export function useCreateEpisode(seriesId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: EpisodeCreate) =>
      data(
        await api.POST('/api/series/{series_id}/episodes', {
          params: { path: { series_id: seriesId } },
          body: { synopsis: '', ...body },
        }),
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.episodesOf(seriesId) }),
  });
}

export async function importEpisodes(qc: QueryClient, seriesId: string, episodes: EpisodeCreate[]) {
  const saved = data(
    await api.POST('/api/series/{series_id}/episodes/import', {
      params: { path: { series_id: seriesId } },
      body: { episodes },
    }),
  );
  await qc.invalidateQueries({ queryKey: keys.episodesOf(seriesId) });
  return saved.episode_ids;
}

export function useGenerateEpisode(seriesId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: { sentence: string; title?: string }) =>
      data(
        await api.POST('/api/series/{series_id}/episodes/generate', {
          params: { path: { series_id: seriesId } },
          body,
        }),
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: keys.episodesOf(seriesId) });
      qc.invalidateQueries({ queryKey: keys.series(seriesId) });
    },
  });
}

export function useTrashEpisode(seriesId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) =>
      api.DELETE('/api/episodes/{episode_id}', { params: { path: { episode_id: id } } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: keys.episodesOf(seriesId) });
      qc.invalidateQueries({ queryKey: keys.trash });
    },
  });
}

/** Writes may finish after navigation. Always update the episode in the response. */
function publishEpisode(qc: QueryClient, episodeId: string, ep: Episode) {
  // Cancellation is synchronous; yielding here can reorder concurrent success writes.
  void qc.cancelQueries({ queryKey: keys.episode(episodeId), exact: true });
  qc.setQueryData<Episode>(keys.episode(episodeId), (current) =>
    current && current.revision > ep.revision ? current : ep,
  );
  void qc.invalidateQueries({ queryKey: ['prompt', episodeId] });
  void qc.invalidateQueries({ queryKey: keys.episodesOf(ep.series_id) });
}

/** Every episode mutation answers with the full Episode; keep the cache in sync. */
function useEpisodeMutation<V>(episodeId: string, fn: (vars: V) => Promise<Episode>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (ep) => publishEpisode(qc, episodeId, ep),
  });
}

const ep = (episode_id: string) => ({ path: { episode_id } });

/** Reading a conflict preview must not replace the editor's active panel in the cache. */
export async function readDraftSource(episodeId: string, signal?: AbortSignal) {
  return data(
    await api.GET('/api/episodes/{episode_id}', {
      params: ep(episodeId),
      signal,
      cache: 'no-store',
    }),
  );
}

export async function resolveDraft(qc: QueryClient, episodeId: string, body: EpisodeDraftPatch) {
  const saved = data(
    await api.PATCH('/api/episodes/{episode_id}/draft', { params: ep(episodeId), body }),
  );
  publishEpisode(qc, episodeId, saved);
  return saved;
}

export function acceptDraftSource(qc: QueryClient, episode: Episode) {
  publishEpisode(qc, episode.id, episode);
}

export function usePatchEpisode(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async (body: {
      title?: string;
      synopsis?: string;
      base_prompt?: string;
      lettering_mode?: 'auto' | 'model' | 'local';
      revision?: number | null;
    }) => data(await api.PATCH('/api/episodes/{episode_id}', { params: ep(episodeId), body })),
  );
}

export function useAddPanel(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async (vars: { panel?: Partial<Panel>; after?: string | null; revision: number }) =>
      data(
        await api.POST('/api/episodes/{episode_id}/panels', {
          params: ep(episodeId),
          body: { panel: vars.panel ?? {}, after: vars.after ?? null, revision: vars.revision },
        }),
      ),
  );
}

export function usePatchPanel(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async (vars: { panelId: string; changes: Record<string, unknown>; revision?: number }) =>
      data(
        await api.PATCH('/api/episodes/{episode_id}/panels/{panel_id}', {
          params: { path: { episode_id: episodeId, panel_id: vars.panelId } },
          body: { changes: vars.changes, revision: vars.revision ?? null },
        }),
      ),
  );
}

export function useDeletePanel(episodeId: string) {
  return useEpisodeMutation(episodeId, async (panelId: string) =>
    data(
      await api.DELETE('/api/episodes/{episode_id}/panels/{panel_id}', {
        params: { path: { episode_id: episodeId, panel_id: panelId } },
      }),
    ),
  );
}

export function useDuplicatePanels(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async ({ panelIds, revision }: { panelIds: string[]; revision: number }) =>
      data(
        await api.POST('/api/episodes/{episode_id}/panels/batch-duplicate', {
          params: ep(episodeId),
          body: { panel_ids: panelIds, revision },
        }),
      ),
  );
}

export function useReorderPanels(episodeId: string) {
  return useEpisodeMutation(episodeId, async (body: { order: string[]; revision: number }) =>
    data(
      await api.POST('/api/episodes/{episode_id}/panels/reorder', {
        params: ep(episodeId),
        body,
      }),
    ),
  );
}

/** Same changes to several panels in one revision (`overrides` merges key by key). */
export function useBatchPatchPanels(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async (vars: {
      panelIds: string[];
      changes: Record<string, unknown>;
      appendText?: Record<string, string>;
      promptEdit?: PanelPromptEdit;
      revision?: number | null;
    }) =>
      data(
        await api.POST('/api/episodes/{episode_id}/panels/batch', {
          params: ep(episodeId),
          body: {
            panel_ids: vars.panelIds,
            changes: vars.changes,
            append_text: vars.appendText ?? {},
            prompt_edit: vars.promptEdit,
            revision: vars.revision ?? null,
          },
        }),
      ),
  );
}

export function useBatchDeletePanels(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async ({ panelIds, revision }: { panelIds: string[]; revision: number }) =>
      data(
        await api.POST('/api/episodes/{episode_id}/panels/batch-delete', {
          params: ep(episodeId),
          body: { panel_ids: panelIds, revision },
        }),
      ),
  );
}

/** Also used by the undo notification, which can outlive the editor. */
export async function editPanelText(qc: QueryClient, episodeId: string, body: PanelTextEdit) {
  const saved = data(
    await api.POST('/api/episodes/{episode_id}/panels/edit-text', {
      params: ep(episodeId),
      body,
    }),
  );
  publishEpisode(qc, episodeId, saved);
  void qc.invalidateQueries({ queryKey: keys.stripReport(episodeId) });
  return saved;
}

export const deletedPanelsKey = (episodeId: string) => ['panel-deletions', episodeId] as const;

export function usePanelDeletions(episodeId: string) {
  return useQuery({
    queryKey: deletedPanelsKey(episodeId),
    queryFn: async ({ signal }) =>
      data(
        await api.GET('/api/episodes/{episode_id}/panel-deletions', {
          params: ep(episodeId),
          signal,
        }),
      ),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function useDeletionPreview(episodeId: string, revision: number | undefined) {
  return useQuery({
    queryKey: [...deletedPanelsKey(episodeId), revision],
    enabled: revision !== undefined,
    queryFn: async ({ signal }) =>
      data(
        await api.GET('/api/episodes/{episode_id}/panel-deletions/{revision}', {
          params: { path: { episode_id: episodeId, revision: revision! } },
          signal,
        }),
      ),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function refreshPanelStructure(qc: QueryClient, episodeId: string) {
  for (const queryKey of [
    keys.seriesList(),
    keys.stripReport(episodeId),
    ['reading-preview', { id: episodeId }],
    deletedPanelsKey(episodeId),
  ]) {
    void qc.invalidateQueries({ queryKey, exact: queryKey[0] === 'panel-deletions' });
  }
}

/** An undo notification may outlive its editor and must keep the original episode ID. */
export async function undoPanelDeletion(
  qc: QueryClient,
  episodeId: string,
  panelIds: string[],
  revision: number,
  expectedRevision?: number,
) {
  const saved = data(
    await api.POST('/api/episodes/{episode_id}/panels/undo-delete', {
      params: ep(episodeId),
      body: {
        panel_ids: panelIds,
        deletion_revision: revision,
        expected_revision: expectedRevision,
      },
    }),
  );
  publishEpisode(qc, episodeId, saved);
  refreshPanelStructure(qc, episodeId);
  return saved;
}

/** Insert exported panels (ids re-issued) after `after`, or at the end. */
export function useImportPanels(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async (body: { panels: Record<string, unknown>[]; after: string | null; revision: number }) =>
      data(
        await api.POST('/api/episodes/{episode_id}/panels/import', {
          params: ep(episodeId),
          body,
        }),
      ),
  );
}

export function usePanelHistory(episodeId: string, panelId: string, revision: number) {
  return useQuery({
    // The newest entry is hidden as "current", so never reuse an earlier revision's list.
    queryKey: ['panel-history', episodeId, panelId, revision],
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) =>
      data(
        await api.GET('/api/episodes/{episode_id}/panels/{panel_id}/history', {
          params: { path: { episode_id: episodeId, panel_id: panelId! } },
          signal,
        }),
      ),
  });
}

export function useRestorePanel(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async (vars: { panelId: string; revision: number; expectedRevision: number }) =>
      data(
        await api.POST('/api/episodes/{episode_id}/panels/{panel_id}/restore', {
          params: { path: { episode_id: episodeId, panel_id: vars.panelId } },
          body: { revision: vars.revision, expected_revision: vars.expectedRevision },
        }),
      ),
  );
}

export type TakeAction = 'adopt' | 'reject' | 'restore';

export function useTakeAction(episodeId: string) {
  return useEpisodeMutation(
    episodeId,
    async ({ takeId, action }: { takeId: string; action: TakeAction }) => {
      const params = { path: { episode_id: episodeId, take_id: takeId } };
      const paths = {
        adopt: '/api/episodes/{episode_id}/takes/{take_id}/adopt',
        reject: '/api/episodes/{episode_id}/takes/{take_id}/reject',
        restore: '/api/episodes/{episode_id}/takes/{take_id}/restore',
      } as const;
      return data(await api.POST(paths[action], { params }));
    },
  );
}

export const promptQuery = (episodeId: string, panelId: string) => ({
  queryKey: keys.prompt(episodeId, panelId),
  // Keep the same in-flight read across observer remounts, including React Strict Mode.
  queryFn: async () =>
    data(
      await api.GET('/api/episodes/{episode_id}/panels/{panel_id}/prompt', {
        params: { path: { episode_id: episodeId, panel_id: panelId } },
      }),
    ) as unknown as PromptPreview,
});

export function usePrompt(episodeId: string, panelId: string | undefined) {
  return useQuery({
    ...promptQuery(episodeId, panelId ?? ''),
    enabled: !!panelId,
  });
}
