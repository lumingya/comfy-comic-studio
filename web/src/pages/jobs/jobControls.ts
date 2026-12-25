import type { TFunction } from 'i18next';
import type { Job } from '../../api/types';
import { confirm } from '../../components/confirm';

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
