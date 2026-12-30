import { useMemo, useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { api, data } from '../../api/client';
import { useSeriesList } from '../../api/series';
import type { QueueStatus, SeriesCard } from '../../api/types';
import {
  ACTIVE_JOB,
  isPaused,
  pageProgress,
  type ProductionEpisode,
  type ProductionJob,
} from './taskProgress';
import { orderByQueue } from './queueView';
import { retainedFailureKey, useRetainedFailures } from './retainedFailures';
import { useRenderReceipts } from '../../api/renderReceipts';

export { isPaused };

type TaskState = 'standby' | 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'savePending';

interface Chapter {
  episode: ProductionEpisode;
  jobs: ProductionJob[];
  adopted: Set<string>;
  state: TaskState;
  uncertain: boolean;
  needsAttention: boolean;
  retainedKey?: string;
  failuresSeen?: boolean;
}

export interface Task {
  album: SeriesCard;
  episode: ProductionEpisode | undefined;
  /** Only this chapter's jobs may be controlled from the card. */
  jobs: ProductionJob[];
  recent: ProductionJob[];
  adopted: Set<string>;
  state: TaskState;
  ready: boolean;
  position: number;
  stopped: boolean;
  hasUnconfirmedSubmission?: boolean;
  pendingPanels?: ReadonlyMap<string, string>;
  chapters?: Chapter[];
  selectChapter?: (id: string) => void;
  dismissFailure?: () => void;
  failuresSeen?: boolean;
}

export function activeJobs(task: Task) {
  return task.chapters?.flatMap((chapter) => chapter.jobs) ?? task.jobs;
}

export function missingPanels(task: Task) {
  const pages = pageProgress(task.episode);
  return (task.episode?.panels ?? [])
    .filter(
      (panel) => !panel.locked && !panel.has_candidate && pages.get(panel.id)?.state === 'standby',
    )
    .map((panel) => panel.id);
}

export function access(task: Task) {
  const busy = task.jobs.length > 0;
  const queued = task.position > 0;
  const missing = missingPanels(task);
  const canStart = !busy && !queued && task.state !== 'done' && task.ready && !!missing.length;
  // The lane operates on a whole album's first episode. Send it only albums where
  // its missing-image selection is identical to the explicit chapter selection.
  const canQueue =
    canStart &&
    task.album.status === 'draft' &&
    !task.hasUnconfirmedSubmission &&
    (task.chapters?.length ?? task.album.episode_count) === 1 &&
    missing.length + task.adopted.size === task.episode?.panels.length;
  const dispatchable = task.jobs.filter(canDispatch);
  const canPause = dispatchable.some((job) => !isPaused(job));
  return {
    busy,
    queued,
    missingCount: missing.length,
    canStart,
    canQueue,
    canPause,
    canResume: !canPause && dispatchable.some(isPaused),
    canStop: busy,
  };
}

/** A blocked job needs a result check or a missing dependency, not a resume command. */
export function canDispatch(job: ProductionJob) {
  return (
    job.state !== 'blocked' &&
    job.items.some((item) => item.state === 'pending' || item.state === 'running')
  );
}

// A job stays active while it waits for a retry, a reference, or a free slot.
function waitingForDispatch(jobs: ProductionJob[]) {
  return (
    jobs.some((job) => canDispatch(job) && !isPaused(job)) &&
    !jobs.some((job) => job.items.some((item) => item.state === 'running'))
  );
}

function chapterStatus(episode: ProductionEpisode, seen: string[]): Chapter {
  const jobs = episode.jobs.filter((job) => ACTIVE_JOB.includes(job.state));
  const progress = pageProgress(episode);
  const pages = [...progress.values()];
  const adopted = new Set(episode.panels.filter((panel) => panel.asset_id).map((p) => p.id));
  const uncertain = pages.some((page) => page.state === 'uncertain');
  const savePending = pages.some((page) => page.state === 'savePending');
  const retainedKey =
    !jobs.length && !savePending && !uncertain ? retainedFailureKey(episode, progress) : undefined;
  const failuresSeen = !!retainedKey && seen.includes(retainedKey);
  const failed = !failuresSeen && pages.some((page) => page.state === 'failed');
  const blocked = pages.some((page) => page.state === 'paused' && !!page.error && !page.asset);
  let state: TaskState = 'standby';
  if (savePending) state = 'savePending';
  else if (jobs.length)
    state = jobs.every(isPaused) ? 'paused' : waitingForDispatch(jobs) ? 'queued' : 'running';
  else if (failed || blocked) state = 'failed';
  else if (pages.length && adopted.size === pages.length) state = 'done';
  const needsAttention =
    savePending ||
    failed ||
    blocked ||
    pages.some((page) => page.resumable || (page.state === 'canceledSent' && !page.asset));
  return { episode, jobs, adopted, state, uncertain, needsAttention, retainedKey, failuresSeen };
}

const BATCH_SIZE = 100;

export function useAssemblyTasks(queue: QueueStatus | undefined) {
  const list = useSeriesList();
  const { seen, dismiss } = useRetainedFailures();
  const receipts = useRenderReceipts();
  const unconfirmed = new Set(receipts.map((entry) => entry.episodeId));
  const albums = useMemo(
    () => (list.data ?? []).filter((s) => s.status === 'draft' || s.status === 'active'),
    [list.data],
  );
  const [selection, select] = useState<Record<string, string>>({});
  const batches = useMemo(() => {
    const ids = albums.map((s) => s.id).sort();
    const groups: string[][] = [];
    for (let start = 0; start < ids.length; start += BATCH_SIZE)
      groups.push(ids.slice(start, start + BATCH_SIZE));
    return groups;
  }, [albums]);
  const snapshots = useQueries({
    queries: batches.map((series_ids) => ({
      queryKey: ['jobs', 'workshop-production', series_ids],
      // Manual adoption and panel locks update episode data outside the jobs cache.
      // Refresh on every visit, even inside the global ten-second stale window.
      staleTime: 0,
      refetchOnMount: 'always' as const,
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        data(
          await api.GET('/api/workshop/production', { params: { query: { series_ids } }, signal }),
        ),
    })),
  });
  const lane = queue?.lane ?? [];
  const bySeries = new Map<string, ProductionEpisode[]>();
  const ready = new Set<string>();
  snapshots.forEach((query, i) => {
    if (
      query.isSuccess &&
      query.fetchStatus === 'idle' &&
      list.isSuccess &&
      list.fetchStatus === 'idle'
    )
      for (const id of batches[i]) ready.add(id);
    for (const episode of query.data ?? []) {
      const chapters = bySeries.get(episode.series_id) ?? [];
      chapters.push(episode);
      bySeries.set(episode.series_id, chapters);
    }
  });
  const tasks: Task[] = [];
  for (const album of albums) {
    const chapters = (bySeries.get(album.id) ?? []).map((episode) => chapterStatus(episode, seen));
    const live = chapters.find((chapter) => chapter.jobs.length);
    const attention = chapters.find((chapter) => chapter.needsAttention);
    const pending = chapters.find(({ episode }) => unconfirmed.has(episode.id));
    if (album.status === 'active' && !live && !attention && !pending) continue;
    const current =
      chapters.find(({ episode }) => episode.id === selection[album.id]) ??
      chapters.find(({ uncertain }) => uncertain) ??
      chapters.find(({ state }) => state === 'savePending') ??
      live ??
      pending ??
      attention ??
      [...chapters].reverse().find(({ state }) => state !== 'done') ??
      chapters.at(-1);
    const pendingPanels = new Map<string, string>();
    if (pending && current) {
      for (const entry of receipts) {
        if (entry.episodeId !== current.episode.id) continue;
        for (const panelId of entry.ids ?? current.episode.panels.map((p) => p.id))
          pendingPanels.set(panelId, entry.key);
      }
    }
    const retainedKey = current?.retainedKey;
    const recent = current?.episode.jobs ?? [];
    const jobs = current?.jobs ?? [];
    const state = current?.state ?? 'standby';
    tasks.push({
      album,
      episode: current?.episode,
      recent,
      jobs,
      adopted: current?.adopted ?? new Set<string>(),
      state,
      chapters,
      hasUnconfirmedSubmission: !!pending,
      pendingPanels,
      failuresSeen: current?.failuresSeen,
      dismissFailure:
        retainedKey && !current?.failuresSeen ? () => dismiss(retainedKey) : undefined,
      selectChapter: (id) => select((old) => ({ ...old, [album.id]: id })),
      ready: ready.has(album.id),
      position: live ? 0 : lane.indexOf(album.id) + 1,
      stopped: !jobs.length && recent[0]?.state === 'canceled' && state !== 'done',
    });
  }
  return {
    tasks: orderByQueue(
      tasks,
      queue?.order,
      (x) => x.album.id,
      (x) => x.album.created_at ?? '',
    ),
    isLoading: list.isLoading || snapshots.some((q) => q.isLoading),
    error: list.error || snapshots.find((q) => q.error)?.error,
    retry: () => {
      void list.refetch();
      snapshots.forEach((q) => void q.refetch());
    },
  };
}

export function assemblyQueueState(tasks: Task[], queue: QueueStatus | undefined) {
  const auto = queue?.auto_concurrency ?? 1;
  const globalConcurrency = queue?.concurrency ?? auto;
  const active = tasks.filter((task) => activeJobs(task).length);
  const running = active.filter((task) => activeJobs(task).some(canDispatch));
  const blocked = active.filter((task) => !activeJobs(task).some(canDispatch));
  const held = running.filter((task) => activeJobs(task).filter(canDispatch).every(isPaused));
  const waiting = running.filter((task) => waitingForDispatch(activeJobs(task)));
  const queued = tasks.filter((task) => task.position > 0);
  const lanePaused = !!queue?.paused;
  return {
    auto,
    globalConcurrency,
    running,
    waiting,
    blocked,
    failed: tasks.filter(
      (task) =>
        task.state === 'failed' || task.chapters?.some((chapter) => chapter.state === 'failed'),
    ),
    awaitingSave: tasks.filter(
      (task) =>
        task.state === 'savePending' ||
        task.chapters?.some((chapter) => chapter.state === 'savePending'),
    ),
    held,
    queued,
    lanePaused,
    sequenceable: tasks.filter((task) => access(task).canQueue),
    done: tasks.filter(
      (task) =>
        task.album.status === 'draft' &&
        task.state === 'done' &&
        !task.hasUnconfirmedSubmission &&
        !task.position &&
        task.ready &&
        (!task.chapters || task.chapters.every((x) => x.state === 'done')),
    ),
    canPause: running.length > held.length || (queued.length > 0 && !lanePaused),
    canResume:
      running.some((task) => activeJobs(task).some((job) => canDispatch(job) && isPaused(job))) ||
      (queued.length > 0 && lanePaused),
    canCancel: active.length + queued.length > 0 || !!queue?.active_job,
  };
}
