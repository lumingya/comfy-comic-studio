import type { TFunction } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { isJobItemChanged } from '../../api/jobs';
import type { Job, JobItem } from '../../api/types';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';

export function reviewPath(id: string, index: number) {
  return '/jobs?' + new URLSearchParams({ job: id, item: String(index) });
}

export function canRetryItem(item: JobItem) {
  return item.state === 'failed' && !item.save_status;
}

export function retryCount(job?: Job) {
  return Math.max(0, (job?.failed ?? 0) - (job?.pending_saves ?? 0));
}

/** Terminal queue state and successful output are two different questions. */
export function jobStatus(job: Job) {
  if (job.state === 'failed' && job.pending_saves && !retryCount(job)) return 'savePending';
  if (job.state !== 'completed') return job.state;
  const skipped = job.items?.filter((item) => item.state === 'skipped').length ?? job.skipped;
  if (skipped && skipped === (job.items?.length ?? job.total)) return 'allSkipped';
  const canceled = job.items?.some((item) => item.state === 'canceled') ?? job.canceled_count;
  return skipped || canceled ? 'partial' : job.state;
}

export function useRetryError() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return useCallback(
    async (error: unknown, submitted = 0) => {
      const partial = submitted ? t('jobs.batch.retryPartial', { count: submitted }) : '';
      if (isJobItemChanged(error)) return toastError(partial + t('jobs.requestChanged'));
      if (!(error instanceof ApiError) || !error.review) {
        if (partial) toast(partial);
        toastError(error);
        return;
      }
      const { job_id, index, state } = error.review;
      const open = await confirm({
        title:
          'frame_number' in error.review
            ? t('jobs.saveConflictTitle', { n: error.review.frame_number })
            : t('jobs.conflictTitle', { n: error.review.retry_index + 1 }),
        description: partial + t(`jobs.conflict.${state}`, { n: index + 1 }),
        confirmLabel: t('jobs.openRelated'),
      });
      if (open) navigate(reviewPath(job_id, index));
    },
    [t, navigate],
  );
}

export function jobControls(job?: Job) {
  const active = !!job && ['queued', 'running', 'paused', 'blocked'].includes(job.state);
  // Clearing "paused" cannot resolve a missing dependency or an unconfirmed request.
  const dispatchable = active && !job.blocked && job.state !== 'blocked';
  const held = job?.paused || job?.state === 'paused';
  return { pause: dispatchable && !held, resume: dispatchable && !!held, cancel: active };
}

export function confirmCancel(t: TFunction, jobs: Job[]) {
  return confirm({
    title:
      jobs.length === 1
        ? t('jobs.cancelOne', { name: jobs[0].title })
        : t('interaction.cancelTasks', { count: jobs.length }),
    description: t('jobs.cancelHint'),
    confirmLabel: t('jobs.confirmCancel'),
    danger: true,
  });
}
