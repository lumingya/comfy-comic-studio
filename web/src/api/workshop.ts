import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { api, data, raw } from './client';
import { keys } from './keys';
import type { Episode, QueueStatus, Series } from './types';
import type { components } from './schema';
import { creationKitsKey, type KitAssembly } from './creationKits';
import type { LoraSlotOverrides } from './workflowLoras';

export type Preset = Series['presets'][number];
export type PresetEntry = Preset['entries'][number];
export type PresetGroup = Preset['groups'][number];

export type GenerationOptions = components['schemas']['GenerationOptions'];

export const workshopKey = ['workshop'] as const;

/** The hidden 创作工坊 series: its episodes are the storyboards, `presets` the presets. */
export function useWorkshop(enabled = true) {
  return useQuery({
    queryKey: workshopKey,
    staleTime: 60_000,
    enabled,
    queryFn: async () => withBindings(data(await api.GET('/api/workshop'))),
  });
}

/** Presets saved before node bindings existed arrive without the list. */
function withBindings<T extends { presets: Preset[] }>(series: T): T {
  return { ...series, presets: series.presets.map((p) => ({ ...p, bindings: p.bindings ?? [] })) };
}

/** Replace only the preset library version that this editor actually read. */
export function useSavePresets(workshopId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: { presets: Preset[]; expected_presets: Preset[] }) =>
      data(
        await api.PATCH('/api/series/{series_id}', {
          params: { path: { series_id: workshopId! } },
          body,
        }),
      ),
    onSuccess: (saved) => {
      const series = withBindings(saved);
      if (series.kind === 'workshop') qc.setQueryData(workshopKey, series);
      qc.setQueryData(keys.series(series.id!), series);
      if (series.kind === 'kit') qc.invalidateQueries({ queryKey: creationKitsKey });
    },
  });
}

export interface AssembleVars {
  storyboard_id: string;
  preset_ids: string[];
  title: string;
  profile_id?: string | null;
  generation?: GenerationOptions;
  slot_overrides?: LoraSlotOverrides;
  variables?: Record<string, string>;
  idempotency_key?: string;
}

export type AssemblyPreview = components['schemas']['AssemblyPreview'];
export type AssemblyVariable = components['schemas']['AssemblyVariable'];

/** The server compiles the same snapshot that assembly will save; no client substitution. */
function kitAssembly(body: AssembleVars): KitAssembly & { slot_overrides?: LoraSlotOverrides } {
  return {
    episode_id: body.storyboard_id,
    preset_ids: body.preset_ids,
    title: body.title,
    profile_id: body.profile_id,
    generation: body.generation,
    slot_overrides: body.slot_overrides,
    variables: body.variables,
    idempotency_key: body.idempotency_key ?? 'preview',
  };
}

function storyboardChannel(id: string) {
  try {
    return new BroadcastChannel(`mio.storyboard.${id}`);
  } catch {
    // When the browser blocks channels, the preview can still refresh on return.
    return null;
  }
}

const boardPreviews = (id: string, kitId?: string) =>
  ['workshop', 'assembly-preview', kitId ?? '', { storyboard_id: id }] as const;

/** Notify open previews only after the server has published a new storyboard revision. */
export function useStoryboardChanges(board: Episode | undefined, kitId?: string) {
  const qc = useQueryClient();
  const previous = useRef(board?.revision);
  const id = board?.id;
  const revision = board?.revision;
  useEffect(() => {
    const before = previous.current;
    previous.current = revision;
    if (!id || revision == null || before == null || revision === before) return;
    void qc.invalidateQueries({ queryKey: boardPreviews(id, kitId) });
    const channel = storyboardChannel(id);
    channel?.postMessage('saved');
    channel?.close();
  }, [qc, id, revision, kitId]);
}

export function useAssemblyPreview(body: AssembleVars, enabled: boolean, kitId?: string) {
  const qc = useQueryClient();
  const id = body.storyboard_id;
  useEffect(() => {
    if (!enabled || !id) return;
    const channel = storyboardChannel(id);
    if (!channel) return;
    channel.onmessage = ({ data }) => {
      if (data !== 'saved') return;
      const seriesId = kitId || qc.getQueryData<Series>(workshopKey)?.id;
      if (seriesId) void qc.invalidateQueries({ queryKey: keys.episodesOf(seriesId) });
      const queryKey = boardPreviews(id, kitId);
      // A request already in flight could return the old text, even on first load.
      void qc.cancelQueries({ queryKey });
      void qc.invalidateQueries({ queryKey, refetchType: document.hidden ? 'none' : 'active' });
    };
    return () => channel.close();
  }, [qc, enabled, id, kitId]);
  return useQuery({
    queryKey: ['workshop', 'assembly-preview', kitId ?? '', body],
    enabled: enabled && !!body.storyboard_id,
    // The original storyboard can be edited in another tab while this form stays open.
    refetchOnWindowFocus: 'always',
    retry: false,
    queryFn: async ({ signal }) => {
      await waitForPreviewInput(signal);
      return kitId
        ? data(
            await api.POST('/api/creation-kits/{series_id}/preview', {
              params: { path: { series_id: kitId } },
              body: kitAssembly(body),
              signal,
            }),
          )
        : data(await api.POST('/api/workshop/assemble/preview', { body, signal }));
    },
  });
}

/** A changed query key cancels the wait before compiling an outdated full preview. */
async function waitForPreviewInput(signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 250);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
  signal.throwIfAborted();
}

/** Storyboard + presets → a new album waiting in the queue (no model call). */
export function useAssemble(kitId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: AssembleVars) =>
      kitId
        ? data(
            await api.POST('/api/creation-kits/{series_id}/assemble', {
              params: { path: { series_id: kitId } },
              body: kitAssembly(body),
            }),
          )
        : data(await api.POST('/api/workshop/assemble', { body })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['series'] });
      qc.invalidateQueries({ queryKey: ['episodes'] });
      qc.invalidateQueries({ queryKey: keys.queue });
      qc.invalidateQueries({ queryKey: keys.settings });
    },
  });
}

/** `Series.subtitle` of the one-frame albums made by 预设工坊「独立试绘」 (server constant). */
export const PREVIEW_SUBTITLE = '预设试绘';

export interface PreviewVars {
  preset_ids: string[];
  prompt: string;
  title?: string;
  profile_id?: string | null;
  generation?: GenerationOptions;
  idempotency_key?: string;
}

/** 预设「独立试绘」: one prompt + presets → a one-frame album waiting in the queue. */
export function usePreviewPreset(kitId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: PreviewVars): Promise<components['schemas']['Assembled']> =>
      kitId
        ? (
            await raw(`/api/creation-kits/${encodeURIComponent(kitId)}/preview-preset`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            })
          ).json()
        : data(await api.POST('/api/workshop/preview', { body })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['series'] });
      qc.invalidateQueries({ queryKey: ['episodes'] });
      qc.invalidateQueries({ queryKey: keys.queue });
      qc.invalidateQueries({ queryKey: keys.settings });
    },
  });
}

/** Queue acceptance can fail with an HTTP 200 response; surface its task-specific reason. */
export function requireQueueAccepted(
  result: Pick<QueueStatus, 'notices' | 'fault'>,
  seriesId: string,
) {
  const problem = result.notices?.[seriesId] || result.fault;
  if (problem) throw new Error(problem);
}

/** 装配队列「克隆」: a new standby album with the task's frames, presets and profile. */
export function useCloneTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (seriesId: string) =>
      data(
        await api.POST('/api/workshop/tasks/{series_id}/clone', {
          params: { path: { series_id: seriesId } },
          body: {},
        }),
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['series'] });
      qc.invalidateQueries({ queryKey: ['episodes'] });
    },
  });
}

let seq = 0;
/** Local ids for new presets / entries / groups (the server keeps whatever we send). */
export function localId(prefix: string) {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36)}`;
}

/** `{name}` tokens in a prompt, in order of appearance (duplicates removed). */
export function promptVariables(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([^\s{}]{1,64})\}/g)].map((m) => m[1]))];
}

/** Replace `{name}` with the album's values (unknown names are left as written). */
export function fillVariables(text: string, vars: Record<string, string>) {
  return text.replace(/\{([^\s{}]{1,64})\}/g, (all, k: string) => (k in vars ? vars[k] : all));
}

/** The variables a storyboard uses (prompts, negatives and captions). */
export function useBoardVariables(id: string | undefined) {
  const q = useQuery({
    queryKey: ['episode', id ?? ''],
    enabled: !!id,
    queryFn: async () =>
      data(await api.GET('/api/episodes/{episode_id}', { params: { path: { episode_id: id! } } })),
  });
  const vars = useMemo(() => {
    const text = (q.data?.panels ?? [])
      .flatMap((p) => [
        p.overrides.raw_prompt ?? '',
        p.overrides.raw_negative ?? '',
        ...p.dialogues.map((d) => d.text),
      ])
      .join('\n');
    return promptVariables(text);
  }, [q.data]);
  return { vars, episode: q.data };
}

// ---------------------------------------------------------------- 装配队列
/** The server-side queue; besides the job events it is polled while the lane has work. */
export function useQueue(enabled = true) {
  return useQuery({
    queryKey: keys.queue,
    enabled,
    refetchInterval: (q) =>
      enabled && (q.state.data?.lane.length || q.state.data?.active) ? 5000 : false,
    queryFn: async () => data(await api.GET('/api/workshop/queue')) as QueueStatus,
  });
}

export type QueueAction =
  | { action: 'start'; ids: string[] }
  | { action: 'remove'; id: string }
  | { action: 'pause' | 'resume' | 'clear' }
  | { action: 'order'; ids: string[] }
  | { action: 'concurrency'; value: number | null };

async function queueCall(v: QueueAction): Promise<QueueStatus> {
  switch (v.action) {
    case 'start':
      return data(
        await api.POST('/api/workshop/queue/start', { body: { album_ids: v.ids } }),
      ) as QueueStatus;
    case 'remove':
      return data(
        await api.POST('/api/workshop/queue/remove', { body: { album_id: v.id } }),
      ) as QueueStatus;
    case 'pause':
      return data(await api.POST('/api/workshop/queue/pause')) as QueueStatus;
    case 'resume':
      return data(await api.POST('/api/workshop/queue/resume')) as QueueStatus;
    case 'clear':
      return data(await api.POST('/api/workshop/queue/clear')) as QueueStatus;
    case 'order':
      return data(
        await api.PUT('/api/workshop/queue/order', { body: { album_ids: v.ids } }),
      ) as QueueStatus;
    case 'concurrency':
      return data(
        await api.PATCH('/api/workshop/queue', { body: { concurrency: v.value } }),
      ) as QueueStatus;
  }
}

/** Every queue command answers with the new queue state. The card order is applied at once. */
export function useQueueAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: queueCall,
    onMutate: (v) => {
      const prev = qc.getQueryData<QueueStatus>(keys.queue);
      if (v.action === 'order' && prev) qc.setQueryData(keys.queue, { ...prev, order: v.ids });
      return { prev };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(keys.queue, ctx.prev);
    },
    onSuccess: (q) => {
      qc.setQueryData(keys.queue, q);
      // Starting the lane creates a job at once.
      qc.invalidateQueries({ queryKey: ['jobs'] });
    },
  });
}
