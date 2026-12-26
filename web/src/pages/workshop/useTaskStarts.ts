import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { keys } from '../../api/keys';
import { toast } from '../../components/toast';
import { useRetryError } from '../jobs/jobControls';
import { AssemblyIntents } from './assemblyIntent';
import { access, missingPanels, type Task } from './assemblyTasks';
import { fillMissing, type FillReceipt } from './fillMissing';

export interface TaskReceipt extends FillReceipt {
  episodeId: string;
  title: string;
  frames: Map<string, number>;
}

export function useTaskStarts(busy: boolean) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const retryError = useRetryError();
  const intents = useRef(new AssemblyIntents());
  const submitting = useRef(false);
  const [starting, setStarting] = useState<Set<string>>(() => new Set());
  const [report, setReport] = useState<TaskReceipt[]>([]);

  const startMany = async (tasks: Task[], only?: string[]) => {
    if (busy || submitting.current) return;
    const targets = tasks.flatMap((task) => {
      // A selected blank can run alongside a different frame. The server rechecks each
      // selected ID for late arrivals. Whole-chapter starts still require an idle chapter.
      const canSelect = only?.length && task.ready && !task.position;
      if (!task.episode || (!canSelect && !access(task).canStart)) return [];
      const ids = missingPanels(task).filter((pid) => !only || only.includes(pid));
      return ids.length ? [{ task, episode: task.episode, ids }] : [];
    });
    if (!targets.length) return;
    submitting.current = true;
    setStarting(new Set(targets.map(({ task }) => task.album.id!)));
    try {
      const receipts: TaskReceipt[] = await Promise.all(
        targets.map(async ({ task, episode, ids }) => ({
          episodeId: episode.id,
          title:
            (task.chapters?.length ?? task.album.episode_count) > 1
              ? `${task.album.title} · ${episode.title}`
              : task.album.title,
          frames: new Map(
            [...episode.panels]
              .sort((a, b) => a.order - b.order)
              .map((panel, index) => [panel.id, index + 1] as const),
          ),
          ...(await fillMissing(
            intents.current,
            task.album.id!,
            episode.id,
            ids,
            'configured',
            episode.panels,
          )),
        })),
      );
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['jobs'] }),
        ...targets.map(({ episode }) =>
          qc.invalidateQueries({ queryKey: keys.episode(episode.id) }),
        ),
      ]);
      const [first] = receipts;
      if (!receipts.some((r) => r.failure || r.skipped.length)) {
        toast(
          t('classic.shelf.resumed', { count: receipts.reduce((total, r) => total + r.queued, 0) }),
        );
      } else if (
        receipts.length === 1 &&
        !first.queued &&
        !first.skipped.length &&
        !first.failure?.remaining &&
        first.failure?.error instanceof ApiError &&
        first.failure.error.review
      ) {
        await retryError(first.failure.error);
      } else {
        // Present all exceptions together. Opening one confirmation per album loses earlier conflicts.
        setReport(receipts);
      }
    } finally {
      setStarting(new Set());
      submitting.current = false;
    }
  };

  return {
    starting,
    report,
    closeReport: () => setReport([]),
    startMany,
    startTask: (task: Task, only?: string[]) => startMany([task], only),
  };
}
