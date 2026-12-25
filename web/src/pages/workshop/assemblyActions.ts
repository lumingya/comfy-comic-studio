import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, data } from '../../api/client';
import { useJobControl, type JobControl } from '../../api/jobs';
import { useRenderEpisode } from '../../api/production';
import { useCloneTask, useQueueAction } from '../../api/workshop';
import { useTrashSeries } from '../../api/series';
import type { QueueStatus } from '../../api/types';
import type { Selection } from '../../app/selection';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';
import { useRetryError } from '../jobs/jobControls';
import { cloneRestriction } from './taskChapter';
import {
  access,
  activeJobs,
  assemblyQueueState,
  canDispatch,
  isPaused,
  missingPanels,
  type Task,
} from './assemblyTasks';
import { ACTIVE_JOB, type ProductionJob } from './taskProgress';

export type AssemblyActions = ReturnType<typeof useAssemblyActions>;

/** Queue mutations and their pending state share one owner. */
export function useAssemblyActions(
  tasks: Task[],
  queue: QueueStatus | undefined,
  selection: Selection,
) {
  const { t } = useTranslation();
  const act = useQueueAction();
  const control = useJobControl();
  const renderEpisode = useRenderEpisode();
  const retryError = useRetryError();
  const clone = useCloneTask();
  const trash = useTrashSeries();
  const [starting, setStarting] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [controllingAll, setControllingAll] = useState(false);
  const { queued, lanePaused } = assemblyQueueState(tasks, queue);
  const byIds = (ids: string[]) => tasks.filter((task) => ids.includes(task.album.id!));
  // ---------------------------------------------------------------- actions
  const startTask = async (task: Task, only?: string[]) => {
    const id = task.album.id!;
    if (controllingAll || !task.episode || starting.has(id) || !access(task).canStart) return;
    const missing = missingPanels(task).filter((pid) => !only || only.includes(pid));
    if (!missing.length) return;
    setStarting((s) => new Set(s).add(id));
    try {
      await renderEpisode.mutateAsync({
        episodeId: task.episode.id!,
        panel_ids: missing,
        adopt_first: true,
      });
    } catch (e) {
      await retryError(e);
    } finally {
      setStarting((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  };
  const applyControl = async (list: ProductionJob[], action: JobControl, lane?: QueueStatus) => {
    const laneJob = lane?.active_job;
    const ids = new Set(
      list
        .filter(
          (job) =>
            action === 'cancel' || (canDispatch(job) && isPaused(job) === (action === 'resume')),
        )
        .map((job) => job.id),
    );
    // The lane can start a job before its chapter appears in the production snapshot.
    if (laneJob && !list.some((job) => job.id === laneJob)) ids.add(laneJob);
    const results = await Promise.allSettled(
      [...ids].map(async (id) => {
        if (lane && id === queue?.active_job && id !== laneJob) {
          // The old job may already be complete, or still require a result check.
          const job = data(
            await api.GET('/api/jobs/{job_id}', { params: { path: { job_id: id } } }),
          );
          if (!ACTIVE_JOB.includes(job.state as string) || (action !== 'cancel' && job.blocked))
            return;
        }
        await control.mutateAsync({ id, action });
      }),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  };
  const jobs = (list: Task[], action: 'pause' | 'resume') =>
    applyControl(
      list.flatMap((task) => task.jobs),
      action,
    );
  const run = (p: Promise<unknown>) => void p.catch(toastError);
  const queueRun = (ids: string[]) => {
    if (!ids.length || controllingAll) return;
    act.mutate(
      { action: 'start', ids },
      {
        onSuccess: () => toast(t('ws.queue.sequenceStarted', { count: ids.length })),
        onError: toastError,
      },
    );
  };
  const dequeue = (task: Task) =>
    act.mutate(
      { action: 'remove', id: task.album.id! },
      {
        onError: toastError,
        // The button is replaced: keep the keyboard on this card.
        onSuccess: () => {
          if (document.activeElement === document.body)
            document
              .querySelector<HTMLElement>(`[data-production-task="${task.album.id}"]`)
              ?.focus({ preventScroll: true });
        },
      },
    );
  const reorder = (next: string[] | null) => {
    if (next) act.mutate({ action: 'order', ids: next }, { onError: toastError });
  };
  const cancelTasks = async (list: Task[]) => {
    const targets = list.filter((task) => task.jobs.length);
    if (!targets.length || bulkBusy || controllingAll) return;
    const [first] = targets;
    const title =
      first.chapters && first.chapters.length > 1 && first.episode
        ? `${first.album.title} · ${first.episode.title}`
        : first.album.title;
    if (
      !(await confirm({
        title:
          targets.length === 1
            ? t('ws.queue.cancelOneConfirm', { title })
            : t('ws.queue.cancelManyConfirm', { count: targets.length }),
        description: t('ws.queue.cancelHelp'),
        confirmLabel: t('ws.queue.confirmCancel'),
        danger: true,
      }))
    )
      return;
    setBulkBusy(true);
    try {
      await applyControl(
        targets.flatMap((task) => task.jobs),
        'cancel',
      );
    } catch (error) {
      toastError(error);
    } finally {
      setBulkBusy(false);
    }
  };
  const controlAll = async (action: JobControl) => {
    if (controllingAll || bulkBusy) return;
    if (
      action === 'cancel' &&
      !(await confirm({
        title: t('ws.queue.cancelConfirm'),
        description: t('ws.queue.cancelAllHelp'),
        confirmLabel: t('ws.queue.confirmCancel'),
        danger: true,
      }))
    )
      return;
    setControllingAll(true);
    try {
      // Canceling the current job wakes the lane immediately. Hold it first to capture
      // any job started since the last poll, then empty it before stopping the workers.
      const lane =
        action !== 'resume' && !lanePaused && (!queue || queued.length || queue.lane?.length)
          ? await act.mutateAsync({ action: 'pause' })
          : queue;
      if (action === 'cancel') await act.mutateAsync({ action: 'clear' });
      await applyControl(tasks.flatMap(activeJobs), action, lane);
      if (action === 'resume' && lanePaused) await act.mutateAsync({ action: 'resume' });
    } catch (error) {
      toastError(error);
    } finally {
      setControllingAll(false);
    }
  };
  const removeTasks = async (ids: string[]) => {
    const targets = byIds(ids);
    if (
      bulkBusy ||
      controllingAll ||
      !targets.length ||
      targets.some((task) => !task.ready || task.album.status !== 'draft') ||
      !(await confirm({
        title:
          targets.length === 1
            ? t('ws.queue.removeConfirm', { title: targets[0].album.title })
            : t('classic.shelf.bulkDeleteTitle', { count: targets.length }),
        description: t(
          targets.some((task) => activeJobs(task).length)
            ? 'ws.queue.removeActiveHelp'
            : 'ws.queue.removeHelp',
        ),
        danger: true,
      }))
    )
      return;
    setBulkBusy(true);
    try {
      for (const task of targets) {
        for (const job of activeJobs(task))
          await control.mutateAsync({ id: job.id, action: 'cancel' });
        await trash.mutateAsync(task.album.id!);
      }
      selection.clear();
    } catch (error) {
      toastError(error);
    } finally {
      setBulkBusy(false);
    }
  };
  const cloneTasks = async (ids: string[]) => {
    if (bulkBusy || cloneRestriction(byIds(ids), ids.length)) return;
    setBulkBusy(true);
    try {
      for (const id of ids) {
        const out = await clone.mutateAsync(id);
        if (ids.length === 1) toast(t('ws.queue.cloned', { title: out.series.title }));
      }
    } catch (error) {
      toastError(error);
    } finally {
      setBulkBusy(false);
    }
  };

  return {
    act,
    starting,
    bulkBusy,
    controllingAll,
    byIds,
    startTask,
    jobs,
    run,
    queueRun,
    dequeue,
    reorder,
    pauseAll: () => controlAll('pause'),
    resumeAll: () => controlAll('resume'),
    cancelAll: () => controlAll('cancel'),
    cancelTasks,
    removeTasks,
    cloneTasks,
  };
}
