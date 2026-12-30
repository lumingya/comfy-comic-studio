import type { components } from '../../api/schema';
import i18n from '../../i18n';
import { retrySelection } from '../jobs/jobAttempts';

export type ProductionEpisode = components['schemas']['ProductionEpisode'];
export type ProductionJob = components['schemas']['ProductionJob'];
export type ProductionItem = components['schemas']['ProductionItem'];

export type PageState =
  | 'done'
  | 'running'
  | 'queued'
  | 'paused'
  | 'held'
  | 'failed'
  | 'savePending'
  | 'uncertain'
  | 'canceledSent'
  | 'standby';

export interface PageProgress {
  state: PageState;
  asset?: string;
  error?: { kind: string; message: string };
  jobId?: string;
  idx?: number;
  locked?: boolean;
  retryMessage?: string;
  retryAfter?: number;
  waitingFor?: string[];
  /** A prior dependency skip now has adopted references. Submit a new request explicitly. */
  resumable?: boolean;
}

export interface FailureSummary {
  count: number;
  kind: string;
  message: string;
  jobId: string;
  idx?: number;
  /** Each item index is local to its original job. */
  retries: ({ id: string } & ReturnType<typeof retrySelection>)[];
}

export const ACTIVE_JOB = ['queued', 'running', 'paused', 'blocked'];
export const isPaused = (job: ProductionJob) => job.paused || job.state === 'paused';

function canceledAfterSend(item: ProductionItem) {
  return item.state === 'canceled' && item.error?.kind === 'canceled_after_send';
}

function terminalPriority(item: ProductionItem) {
  if (canceledAfterSend(item)) return 3;
  if (item.state !== 'failed') return 0;
  return item.error?.message && item.error.kind !== 'resolved_failed' ? 2 : 1;
}

function priority(job: ProductionJob, item: ProductionItem): number {
  if (item.save_pending) return 6;
  if (item.state === 'uncertain') return 5;
  if (item.state === 'running') return 4;
  if (item.state === 'pending' && ACTIVE_JOB.includes(job.state)) {
    // A queued sibling must not hide another candidate's scheduled retry.
    if (item.retry_after || item.error?.message) return 3;
    return item.waiting_for?.length ? 2 : 1;
  }
  return 0;
}

/** One owner per panel. Retrying a prior job does not change its creation time. */
export function pageProgress(
  episode: ProductionEpisode | undefined,
  jobs = episode?.jobs ?? [],
): Map<string, PageProgress> {
  const out = new Map<string, PageProgress>();
  if (!episode) return out;
  const current = new Map<string, { job: ProductionJob; item: ProductionItem; rank: number }>();
  for (const job of jobs) {
    if (job.owner !== episode.id) continue;
    for (const item of job.items) {
      const previous = current.get(item.panel_id);
      const rank = priority(job, item);
      if (
        !previous ||
        rank > previous.rank ||
        (previous.job === job &&
          previous.rank === 0 &&
          terminalPriority(item) > terminalPriority(previous.item))
      )
        current.set(item.panel_id, { job, item, rank });
    }
  }
  for (const panel of episode.panels) {
    const id = panel.id;
    const asset = panel.asset_id ?? undefined;
    const hit = current.get(id);
    const base: PageProgress = { state: asset ? 'done' : 'standby', asset };
    if (panel.locked) base.locked = true;
    if (!hit) {
      out.set(id, base);
      continue;
    }
    const { job, item } = hit;
    const ref = { jobId: job.id, idx: item.idx };
    if (item.save_pending)
      out.set(id, {
        ...base,
        ...ref,
        state: 'savePending',
        ...(item.error?.message ? { error: item.error } : {}),
      });
    else if (item.state === 'running') out.set(id, { ...base, ...ref, state: 'running' });
    else if (item.state === 'pending' && ACTIVE_JOB.includes(job.state))
      out.set(id, {
        ...base,
        ...ref,
        state: job.state === 'blocked' ? 'held' : isPaused(job) ? 'paused' : 'queued',
        ...(item.error?.message ? { retryMessage: item.error.message } : {}),
        ...(item.retry_after ? { retryAfter: item.retry_after } : {}),
        ...(item.waiting_for?.length ? { waitingFor: item.waiting_for } : {}),
      });
    else if (canceledAfterSend(item))
      out.set(id, {
        ...base,
        ...ref,
        state: 'canceledSent',
        ...(item.error?.message ? { error: item.error } : {}),
      });
    else if (item.state === 'skipped' && item.error?.kind === 'dependency_ready')
      out.set(id, { ...base, resumable: !asset && !panel.locked && !panel.has_candidate });
    else if (item.state === 'skipped' && item.error?.kind === 'dependency_blocked')
      out.set(id, { ...base, ...ref, state: 'paused', error: item.error });
    else if (item.state === 'failed' || item.state === 'uncertain') {
      const error =
        item.error?.kind === 'resolved_failed'
          ? { kind: item.error.kind, message: i18n.t('jobs.noOriginalError') }
          : (item.error ?? {
              kind: item.state,
              message: item.state === 'uncertain' ? '' : (job.error ?? ''),
            });
      // An adopted image says what the reader sees, not whether the latest request succeeded.
      out.set(id, { ...base, ...ref, error, state: item.state });
    } else out.set(id, base);
  }
  return out;
}

export function pendingSaves(
  panels: ProductionEpisode['panels'],
  pages: Map<string, PageProgress>,
) {
  return panels.flatMap((panel, index) => {
    const page = pages.get(panel.id);
    if (page?.state !== 'savePending' || !page.jobId || page.idx == null) return [];
    return [{ frame: index + 1, jobId: page.jobId, idx: page.idx }];
  });
}

/** Never retry a sibling candidate of an unresolved attempt, or a locked panel. */
export function failureSummary(
  pages: Map<string, PageProgress>,
  jobs: ProductionJob[],
  pendingPanels?: ReadonlyMap<string, string>,
): FailureSummary | null {
  const failed = [...pages.values()].filter((p) => p.state === 'failed');
  if (!failed.length) return null;
  const first =
    failed.find((p) => !p.asset && !p.locked && p.error?.message) ??
    failed.find((p) => p.error?.message) ??
    failed[0];
  const retries: FailureSummary['retries'] = [];
  for (const job of jobs) {
    const failedItems = job.items.filter((item) => {
      if (item.state !== 'failed' || item.save_pending || pendingPanels?.has(item.panel_id))
        return false;
      const page = pages.get(item.panel_id);
      // The chapter retry only fills failures without an adopted image. A rerun is explicit.
      return page?.jobId === job.id && page.state === 'failed' && !page.locked && !page.asset;
    });
    if (failedItems.length) retries.push({ id: job.id, ...retrySelection(failedItems) });
  }
  return {
    count: failed.length,
    kind: first?.error?.kind ?? 'other',
    message: first?.error?.message ?? '',
    jobId: first?.jobId ?? '',
    idx: first.idx,
    retries,
  };
}

export function errorCategory(
  kind: string,
): 'connection' | 'workflow' | 'channel' | 'rate' | 'other' {
  if (['unreachable', 'no_instance', 'connection_lost', 'timeout'].includes(kind))
    return 'connection';
  if (['rejected', 'execution_error', 'no_image', 'bad_input', 'upload_failed'].includes(kind))
    return 'workflow';
  if (kind === 'cloud_error' || kind === 'content_filter') return 'channel';
  if (kind === 'rate_limited') return 'rate';
  return 'other';
}
