import { useMemo, useSyncExternalStore } from 'react';
import { browserStorage } from '../app/browserStorage';
import i18n from '../i18n';
import { api, ApiError, data } from './client';

type Operation = 'render' | 'render-missing';
type PanelPosition = { id: string; order: number };
interface Submission {
  episodeId: string;
  operation: Operation;
  key: string;
  ids: string[] | null;
}

export interface RenderReceipt extends Submission {
  time: number;
  frames: number[];
  status?: number;
  jobId?: string;
}

// No prompts, album names, service responses or image data are saved in the browser.
const storeKey = 'mio.unconfirmed-renders.v1';
const live = new Map<string, Submission>();
const changed = new Set<() => void>();
let volatile: string | null = null;
const snapshot = () => volatile ?? browserStorage.getItem(storeKey);

function read(value = snapshot()): RenderReceipt[] {
  try {
    const entries: unknown = JSON.parse(value ?? '[]');
    if (!Array.isArray(entries)) return [];
    return entries.filter(
      (v) =>
        v &&
        typeof v.episodeId === 'string' &&
        typeof v.key === 'string' &&
        !!v.key &&
        ['render', 'render-missing'].includes(v.operation) &&
        (v.ids === null ||
          (Array.isArray(v.ids) && v.ids.every((id: unknown) => typeof id === 'string'))) &&
        (!('jobId' in v) || typeof v.jobId === 'string') &&
        (!('status' in v) || Number.isSafeInteger(v.status)) &&
        Number.isFinite(v.time) &&
        Array.isArray(v.frames) &&
        v.frames.every(Number.isSafeInteger),
    );
  } catch {
    return [];
  }
}

function update(entries: RenderReceipt[]) {
  const value = JSON.stringify(entries);
  if (entries.length) browserStorage.setItem(storeKey, value);
  else browserStorage.removeItem(storeKey);
  volatile = (browserStorage.getItem(storeKey) ?? '[]') === value ? null : value;
  changed.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  changed.add(notify);
  const sync = (event: StorageEvent) => {
    if (event.key === null || event.key === storeKey) notify();
  };
  window.addEventListener('storage', sync);
  return () => {
    changed.delete(notify);
    window.removeEventListener('storage', sync);
  };
}

export function useRenderReceipts() {
  const value = useSyncExternalStore(subscribe, snapshot);
  return useMemo(() => read(value), [value]);
}

export function forgetReceipt(key: string) {
  const entries = read();
  if (entries.some((v) => v.key === key)) update(entries.filter((v) => v.key !== key));
}

/** Keep the link until the user can actually see the selected job. */
export function acknowledgeJob(jobId: string) {
  const entries = read();
  if (entries.some((v) => v.jobId === jobId)) update(entries.filter((v) => v.jobId !== jobId));
}

export async function lookupReceipt(receipt: RenderReceipt) {
  const result = data(
    await api.POST('/api/episodes/{episode_id}/render-receipt', {
      params: { path: { episode_id: receipt.episodeId } },
      body: { idempotency_key: receipt.key, operation: receipt.operation },
    }),
  );
  if (result?.job_id === null) return null;
  if (typeof result?.job_id !== 'string' || !result.job_id.trim())
    throw new Error(i18n.t('ws.queue.receipt.unavailable'));
  const entries = read();
  if (entries.some((v) => v.key === receipt.key))
    update(entries.map((v) => (v.key === receipt.key ? { ...v, jobId: result.job_id! } : v)));
  return result.job_id;
}

export function reviewSubmission(key: string) {
  window.dispatchEvent(new CustomEvent('mio:review-submission', { detail: key }));
}

export const receiptUncertain = (error: unknown) =>
  !(error instanceof ApiError) || error.status >= 500 || error.status === 408;

/** An interrupted POST can already have committed. Never silently change keys for those frames. */
export async function trackSubmission<T>(
  request: Submission,
  panels: readonly PanelPosition[] | undefined,
  send: () => Promise<T>,
): Promise<T> {
  const { ids, key, episodeId } = request;
  const selected = ids && new Set(ids);
  const overlaps = (v: Submission) =>
    episodeId === v.episodeId && (!selected || !v.ids || v.ids.some((id) => selected.has(id)));
  const prior = read();
  // Filling the exact same blanks on an explicit retry already carries the original key.
  if ([...live.values()].some(overlaps))
    throw new ApiError(i18n.t('ws.queue.receipt.inFlight'), 409, 'already_submitting');
  const blocked = prior.find((v) => v.key !== key && overlaps(v));
  if (blocked) {
    reviewSubmission(blocked.key);
    throw new ApiError(i18n.t('ws.queue.receipt.blocked'), 409, 'pending_receipt');
  }
  const time = Date.now();
  const remember = (status?: number) => {
    const other = read().filter((v) => v.key !== key);
    const frames =
      selected && panels
        ? [...panels]
            .sort((a, b) => a.order - b.order)
            .flatMap((p, i) => (selected.has(p.id) ? [i + 1] : []))
        : [];
    update([{ ...request, frames, time, status }, ...other]);
  };
  // A reload or closed tab may prevent the fetch promise from ever settling.
  const interrupted = () => remember();
  live.set(key, request);
  window.addEventListener('pagehide', interrupted);
  try {
    const result = await send();
    forgetReceipt(key);
    return result;
  } catch (error) {
    if (receiptUncertain(error)) {
      remember(error instanceof ApiError ? error.status : undefined);
      if (
        error instanceof TypeError &&
        /^(Failed to fetch|Load failed|NetworkError(?: when attempting to fetch resource)?)[.]?$/i.test(
          error.message,
        )
      )
        throw new Error(i18n.t('ws.queue.receipt.interrupted'));
    } else if (!prior.some((v) => v.key === key)) forgetReceipt(key);
    throw error;
  } finally {
    live.delete(key);
    window.removeEventListener('pagehide', interrupted);
  }
}
