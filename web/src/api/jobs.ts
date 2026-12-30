import {
  type QueryFilters,
  useMutation,
  queryOptions,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';
import { api, ApiError, data } from './client';
import { keys } from './keys';
import type { components } from './schema';
import type { Job, JobEvent } from './types';

export function useJobs(owner?: string, active = false, limit = 100) {
  return useQuery({
    queryKey: [...keys.jobs(owner), active, limit],
    queryFn: async () =>
      data(
        await api.GET('/api/jobs', { params: { query: { owner, active, limit } } }),
      ) as unknown as Job[],
  });
}

export async function fetchJob(id: string) {
  return data(
    await api.GET('/api/jobs/{job_id}', { params: { path: { job_id: id } } }),
  ) as unknown as Job;
}

export function useJob(id: string | undefined) {
  return useQuery({
    queryKey: keys.job(id ?? ''),
    enabled: !!id,
    queryFn: () => fetchJob(id!),
  });
}

export type JobControl = 'pause' | 'resume' | 'cancel';

export function isJobItemChanged(error: unknown) {
  return error instanceof ApiError && error.kind === 'job_item_changed';
}

function useJobRefresh() {
  const qc = useQueryClient();
  return (_data: unknown, error: unknown, { id }: { id: string }) => {
    if (error && !isJobItemChanged(error)) return;
    return qc.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === 'jobs' || (queryKey[0] === 'job' && queryKey[1] === id),
    });
  };
}

export function useJobControl() {
  const refresh = useJobRefresh();
  return useMutation({
    mutationFn: async ({ id, action }: { id: string; action: JobControl }) => {
      const params = { path: { job_id: id } };
      const paths = {
        pause: '/api/jobs/{job_id}/pause',
        resume: '/api/jobs/{job_id}/resume',
        cancel: '/api/jobs/{job_id}/cancel',
      } as const;
      return data(await api.POST(paths[action], { params }));
    },
    onSettled: refresh,
  });
}

export function useRetryJob() {
  const refresh = useJobRefresh();
  return useMutation({
    mutationFn: async (vars: { id: string } & components['schemas']['RetryRequest']) => {
      const { id, ...body } = vars;
      return data(
        await api.POST('/api/jobs/{job_id}/retry', { params: { path: { job_id: id } }, body }),
      );
    },
    onSettled: refresh,
  });
}

export function useResolveItem() {
  const refresh = useJobRefresh();
  return useMutation({
    mutationFn: async (vars: {
      id: string;
      idx: number;
      action: 'reconcile' | 'failed' | 'resubmit';
      expected_epoch?: number;
    }) =>
      data(
        await api.POST('/api/jobs/{job_id}/items/{idx}/resolve', {
          params: { path: { job_id: vars.id, idx: vars.idx } },
          body: { action: vars.action, expected_epoch: vars.expected_epoch },
        }),
      ) as unknown as Job,
    onSettled: refresh,
  });
}

export function useSaveJobResult() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, idx, epoch }: { id: string; idx: number; epoch: number }) =>
      data(
        await api.POST('/api/jobs/{job_id}/items/{idx}/replay-result', {
          params: { path: { job_id: id, idx }, query: { expected_epoch: epoch } },
        }),
      ) as unknown as Job,
    retry: false,
    // A lost response may still mean a take was saved and adopted.
    onSettled: (_data, _error, { id }) =>
      qc.invalidateQueries({
        predicate: ({ queryKey }) =>
          SYNC_KEYS.has(String(queryKey[0])) && (queryKey[0] !== 'job' || queryKey[1] === id),
      }),
  });
}

// ---------------------------------------------------------- live events (WS)
interface LiveState {
  /** null until the first connection attempt settles. */
  connected: boolean | null;
  /** Latest progress per job item: `${job}:${idx}` → 0..1 */
  progress: Record<string, number>;
  /** Latest live preview (data URL) per job item. */
  previews: Record<string, string>;
  set: (patch: Partial<Omit<LiveState, 'set'>>) => void;
}

export const useLive = create<LiveState>((set) => ({
  connected: null,
  progress: {},
  previews: {},
  set: (patch) => set(patch),
}));

const REFRESH = new Set([
  'state',
  'submitted',
  'canceled',
  'paused',
  'resumed',
  'retried',
  'retry_scheduled',
  'started',
  'failure_limit',
  'reconcile_miss',
]);

/** Item outcomes (`_finish` in jobs/runtime.py emits the item's new state as the event type). */
const ITEM_DONE = new Set(['complete', 'failed', 'uncertain', 'canceled', 'skipped']);
// Auto-adoption can bind a pending reference in another panel's open prompt preview.
const SYNC_KEYS = new Set([
  'jobs',
  'job',
  'episode',
  'episodes',
  'series',
  'prompt',
  keys.queue[0],
]);
const EVENT_REFRESH_DELAY = 75;

function clearLive(jobId?: string, idx?: number) {
  const live = useLive.getState();
  const keep = ([key]: [string, unknown]) =>
    jobId !== undefined &&
    (idx === undefined ? !key.startsWith(`${jobId}:`) : key !== `${jobId}:${idx}`);
  live.set({
    progress: Object.fromEntries(Object.entries(live.progress).filter(keep)),
    previews: Object.fromEntries(Object.entries(live.previews).filter(keep)),
  });
}

/** Connects once (mounted by the shell) and turns engine events into cache invalidations. */
export function useJobEvents() {
  const qc = useQueryClient();
  useEffect(() => {
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshPromise: Promise<void> | undefined;
    let dirty = false;
    let fullRefresh = false;
    const pendingJobIds = new Set<string>();
    let closed = false;
    let connected = false;
    let polling = false;
    let delay = 1000;

    const flush = (): Promise<void> => {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      if (refreshPromise) return refreshPromise;
      if (closed || document.hidden || !dirty) return Promise.resolve();
      refreshPromise = (async () => {
        const followedQueries = new Set<string>();
        while (!closed && !document.hidden && dirty) {
          const allJobs = fullRefresh;
          const jobIds = new Set(pendingJobIds);
          dirty = fullRefresh = false;
          pendingJobIds.clear();
          const filters: QueryFilters = {
            predicate: ({ queryKey }) =>
              SYNC_KEYS.has(String(queryKey[0])) &&
              (queryKey[0] !== 'job' || allJobs || jobIds.has(String(queryKey[1]))),
          };
          for (const query of qc.getQueryCache().findAll({ ...filters, fetchStatus: 'fetching' })) {
            if (followedQueries.has(query.queryHash)) continue;
            followedQueries.add(query.queryHash);
            // Another consumer may have started this snapshot before the event. Reusing it
            // requires one later batch; bound this to once per query in this drain.
            dirty = true;
            fullRefresh ||= allJobs;
            for (const jobId of jobIds) pendingJobIds.add(jobId);
          }
          try {
            await qc.invalidateQueries(filters, { cancelRefetch: false });
          } catch {
            // A failed refresh must release the scheduler for the next event or snapshot.
          }
          // Events received during the request need a fresh snapshot after it settles:
          // cancelRefetch:false alone would otherwise reuse an older in-flight response.
        }
      })().finally(() => {
        refreshPromise = undefined;
        if (!closed && !document.hidden && dirty) return flush();
      });
      return refreshPromise;
    };
    const refresh = (allJobs = false, jobId?: string, immediate = false) => {
      if (closed) return Promise.resolve();
      dirty = true;
      fullRefresh ||= allJobs;
      if (jobId) pendingJobIds.add(jobId);
      if (document.hidden) return Promise.resolve();
      if (immediate) return flush();
      if (!refreshPromise && refreshTimer === undefined)
        refreshTimer = setTimeout(() => void flush(), EVENT_REFRESH_DELAY);
      return refreshPromise ?? Promise.resolve();
    };

    // One fallback for every visible consumer, including newly submitted jobs and adopted takes.
    // Await each round: slow/offline HTTP requests must not accumulate overlapping polls.
    const poll = async () => {
      clearTimeout(pollTimer);
      if (closed || connected || document.hidden || polling) return;
      polling = true;
      try {
        await refresh(true, undefined, true);
      } finally {
        polling = false;
        if (!closed && !connected && !document.hidden) pollTimer = setTimeout(poll, 3000);
      }
    };
    const onVisible = () => {
      clearTimeout(pollTimer);
      clearTimeout(timer);
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      if (document.hidden || closed) return;
      if (connected) void refresh(true, undefined, true);
      else {
        if (!socket) connect();
        if (polling) void refresh(true, undefined, true);
        else void poll();
      }
    };

    const connect = () => {
      if (closed || document.hidden || socket) return;
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const current = new WebSocket(`${proto}://${window.location.host}/api/ws/jobs`);
      socket = current;
      current.onopen = () => {
        if (closed || socket !== current) return;
        connected = true;
        delay = 1000;
        clearTimeout(pollTimer);
        clearLive();
        useLive.getState().set({ connected: true });
        // Events are not replayed. This also closes the first-fetch/first-connection gap.
        void refresh(true, undefined, true);
      };
      current.onmessage = (msg) => {
        if (closed || socket !== current || !connected) return;
        try {
          const event: unknown = JSON.parse(msg.data);
          if (event && typeof event === 'object' && 'type' in event && 'job_id' in event)
            handle(event as JobEvent);
        } catch {
          // Ignore a malformed frame; the next event or snapshot refresh still works.
        }
      };
      current.onclose = () => {
        if (closed || socket !== current) return;
        socket = null;
        connected = false;
        clearLive();
        useLive.getState().set({ connected: false });
        void poll();
        if (!document.hidden) timer = setTimeout(connect, (delay = Math.min(delay * 2, 15000)));
      };
    };

    const handle = (event: JobEvent & { type: string }) => {
      if (event.type === 'hello') return;
      const live = useLive.getState();
      const key = `${event.job_id}:${event.idx}`;
      const d = event.data ?? {};
      if (event.type === 'progress' && typeof d.value === 'number' && typeof d.max === 'number') {
        live.set({ progress: { ...live.progress, [key]: d.max ? d.value / d.max : 0 } });
      }
      if (
        event.type === 'progress' &&
        d.type === 'preview' &&
        typeof d.data === 'string' &&
        d.data
      ) {
        const mime = d.format === 'png' || d.format === 'PNG' ? 'image/png' : 'image/jpeg';
        live.set({ previews: { ...live.previews, [key]: `data:${mime};base64,${d.data}` } });
      }
      const itemDone = ITEM_DONE.has(event.type) && typeof event.idx === 'number';
      if (itemDone || event.type === 'started' || event.type === 'retry_scheduled')
        clearLive(event.job_id, event.idx ?? undefined);
      if (event.type === 'canceled' || event.type === 'retried') clearLive(event.job_id);
      if (REFRESH.has(event.type) || itemDone) {
        // A finished item has already written (and with adopt_first adopted) its take: the
        // reader, its template preview, candidates and the queue card show it right away instead
        // of when the whole job ends.
        void refresh(false, event.job_id);
      }
    };

    document.addEventListener('visibilitychange', onVisible);
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      clearTimeout(refreshTimer);
      document.removeEventListener('visibilitychange', onVisible);
      if (socket) socket.onopen = socket.onmessage = socket.onclose = null;
      socket?.close();
      clearLive();
      useLive.getState().set({ connected: null });
    };
  }, [qc]);
}

export interface PanelRequest {
  jobId: string;
  idx: number;
  retryAfter?: number;
  waitingFor?: string[];
  state:
    | 'pending'
    | 'running'
    | 'paused'
    | 'held'
    | 'savePending'
    | 'uncertain'
    | 'canceledSent'
    | 'failed'
    | 'skipped';
  error?: components['schemas']['ProductionError'] | null;
}

export function isGenerating(item: PanelRequest) {
  return item.state === 'running' || item.state === 'pending';
}

export function needsReview(item: PanelRequest) {
  return ['paused', 'held', 'uncertain', 'savePending'].includes(item.state);
}

/** One summary for this episode, including terminal jobs with a retained result.
 * Only base drafts are shown on the board. Variants and edits have separate owners. */
export function panelRequests(episodeId: string) {
  return queryOptions({
    queryKey: [...keys.jobs(episodeId), 'render-status'],
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const jobs = data(
        await api.GET('/api/episodes/{episode_id}/render-status', {
          params: { path: { episode_id: episodeId } },
          signal,
        }),
      );
      const byPanel: Record<string, PanelRequest[]> = Object.create(null);
      for (const job of jobs) {
        if (job.owner !== episodeId) continue;
        for (const item of job.items) {
          let state: PanelRequest['state'];
          if (item.save_pending) state = 'savePending';
          else if (item.state === 'canceled' && item.error?.kind === 'canceled_after_send')
            state = 'canceledSent';
          else if (item.state === 'skipped' && item.error?.kind === 'dependency_blocked')
            state = 'skipped';
          else if (item.state === 'pending') {
            if (job.state === 'blocked') state = 'held';
            else if (job.paused || job.state === 'paused') state = 'paused';
            else state = 'pending';
          } else if (
            item.state === 'running' ||
            item.state === 'uncertain' ||
            item.state === 'failed'
          )
            state = item.state;
          else continue;
          (byPanel[item.panel_id] ??= []).push({
            jobId: job.id,
            idx: item.idx,
            state,
            error: item.error,
            ...(state === 'pending' && item.retry_after ? { retryAfter: item.retry_after } : {}),
            ...(state === 'pending' && item.waiting_for?.length
              ? { waitingFor: item.waiting_for }
              : {}),
          });
        }
      }
      return byPanel;
    },
  });
}

export function usePanelRequests(episodeId: string) {
  const query = useQuery(panelRequests(episodeId));
  return {
    byPanel: query.data ?? (Object.create(null) as Record<string, PanelRequest[]>),
    checking: query.isPending || query.isError,
    unavailable: query.isError ? query : undefined,
  };
}
