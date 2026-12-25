import type { components } from '../../api/schema';
import i18n from '../../i18n';

export type ProductionEpisode = components['schemas']['ProductionEpisode'];
export type ProductionJob = components['schemas']['ProductionJob'];
export type ProductionItem = components['schemas']['ProductionItem'];

export type PageState =
  'done' | 'running' | 'queued' | 'paused' | 'failed' | 'uncertain' | 'canceledSent' | 'standby';

export interface PageProgress {
  state: PageState;
  asset?: string;
  error?: { kind: string; message: string };
  jobId?: string;
  idx?: number;
  locked?: boolean;
  retryMessage?: string;
  /** A prior dependency skip now has adopted references. Submit a new request explicitly. */
  resumable?: boolean;
}

export interface FailureSummary {
  count: number;
  kind: string;
  message: string;
  jobId: string;
  /** Each item index is local to its original job. */
  retries: { id: string; indexes: number[] }[];
  held: boolean;
  note: string | null;
}

export const ACTIVE_JOB = ['queued', 'running', 'paused', 'blocked'];
export const isPaused = (job: ProductionJob) => job.paused || job.state === 'paused';

function canceledAfterSend(item: ProductionItem) {
  return item.state === 'canceled' && item.error?.kind === 'canceled_after_send';
}

function terminalPriority(item: ProductionItem) {
  return canceledAfterSend(item) ? 2 : item.state === 'failed' ? 1 : 0;
}

function priority(job: ProductionJob, item: ProductionItem): number {
  if (item.state === 'uncertain') return 3;
  if (item.state === 'running') return 2;
  if (item.state === 'pending' && ACTIVE_JOB.includes(job.state)) return 1;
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
    if (item.state === 'running') out.set(id, { ...base, ...ref, state: 'running' });
    else if (item.state === 'pending' && ACTIVE_JOB.includes(job.state))
      out.set(id, {
        ...base,
        ...ref,
        state: isPaused(job) || job.state === 'blocked' ? 'paused' : 'queued',
        ...(item.error?.message ? { retryMessage: item.error.message } : {}),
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
      const state = asset && item.state === 'failed' ? 'done' : item.state;
      out.set(id, { ...base, ...ref, error, state });
    } else out.set(id, base);
  }
  return out;
}

/** Never retry a sibling candidate of an unresolved attempt, or a locked panel. */
export function failureSummary(
  pages: Map<string, PageProgress>,
  jobs: ProductionJob[],
): FailureSummary | null {
  const failed = [...pages.values()].filter((p) => p.state === 'failed');
  const held = jobs.find((j) => ACTIVE_JOB.includes(j.state) && isPaused(j) && j.error);
  if (!failed.length && !held) return null;
  const first = failed.find((p) => p.error?.message) ?? failed[0];
  const jobId = held?.id ?? first?.jobId ?? jobs[0]?.id ?? '';
  const retries: FailureSummary['retries'] = [];
  for (const job of jobs) {
    const indexes: number[] = [];
    for (const item of job.items) {
      if (item.state !== 'failed') continue;
      const page = pages.get(item.panel_id);
      if (page?.jobId === job.id && page.state === 'failed' && !page.locked) indexes.push(item.idx);
    }
    if (indexes.length) retries.push({ id: job.id, indexes });
  }
  return {
    count: failed.length,
    kind: first?.error?.kind ?? 'other',
    message: first?.error?.message || held?.error || '',
    jobId,
    retries,
    held: !!held,
    note: held?.error && held.error !== first?.error?.message ? held.error : null,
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
