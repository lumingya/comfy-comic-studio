import { CancelledError, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { confirm } from '../components/confirm';
import i18n from '../i18n';
import { api, ApiError, data } from './client';
import { isJobItemChanged } from './jobs';
import { trackSubmission, receiptUncertain } from './renderReceipts';
import { keys } from './keys';
import type { Episode, Job, Series, Strip } from './types';

function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `k${Date.now()}${Math.random().toString(16).slice(2)}`;
}

const ep = (episode_id: string) => ({ path: { episode_id } });

export interface RenderVars {
  panel_ids?: string[] | null;
  profile_id?: string | null;
  candidates?: number | null;
  variant_ids?: (string | null)[] | null;
  /** Queue flow: the first image of each panel without one goes straight into the album. */
  adopt_first?: boolean;
  /** Base panels expected to remain empty for a mixed explicit rerun. */
  expected_blank_ids?: string[] | null;
  /** 单幕重跑: the first new image replaces the album image (the old one stays a candidate). */
  adopt_replace?: boolean;
}

export function sentFrames(numbers: number[]) {
  if (!numbers.length) return i18n.t('ws.queue.sentSelection');
  if (numbers.length === 1) return i18n.t('ws.queue.sentOne', { numbers: numbers[0] });
  return i18n.t(numbers.length > 6 ? 'ws.queue.sentMany' : 'ws.queue.sentFrames', {
    numbers: numbers.slice(0, 6).join(i18n.t('ws.queue.frameSeparator')),
    count: numbers.length,
  });
}

async function submitRender(
  episodeId: string,
  vars: RenderVars,
  panels: readonly { id: string; order: number }[] | undefined,
  onCancelAutoFocus: () => void,
) {
  const key = newKey();
  const send = (reviewVersion?: string) =>
    trackSubmission(
      { operation: 'render', episodeId, key, ids: vars.panel_ids ?? null },
      panels,
      async () => {
        const job = data(
          await api.POST('/api/episodes/{episode_id}/render', {
            params: ep(episodeId),
            body: {
              qa: false,
              ...vars,
              idempotency_key: key,
              ...(reviewVersion ? { confirm_uncertain: true, review_version: reviewVersion } : {}),
            },
          }),
        ) as unknown as Job;
        if (typeof job?.id !== 'string' || !job.id.trim())
          throw new Error(i18n.t('ws.queue.receipt.interrupted'));
        return job;
      },
    );
  try {
    return await send();
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      error.status !== 409 ||
      error.kind !== 'canceled_after_send'
    )
      throw error;
    const description = i18n.t('ws.queue.resendRisk', {
      frames: sentFrames(error.frameNumbers ?? []),
    });
    if (!error.reviewVersion) throw new Error(i18n.t('ws.queue.reviewUnavailable'));
    const accepted = await confirm({
      title:
        vars.panel_ids?.length === 1
          ? i18n.t('ws.queue.confirmResendOne')
          : vars.panel_ids?.length
            ? i18n.t('ws.queue.confirmResendTitle', { count: vars.panel_ids.length })
            : i18n.t('ws.queue.confirmResendAll'),
      description,
      confirmLabel: i18n.t('jobs.resubmit'),
      danger: true,
      onCancelAutoFocus,
    });
    if (!accepted) throw new CancelledError({ silent: true });
    return send(error.reviewVersion);
  }
}

function useRefreshRender() {
  const qc = useQueryClient();
  return (episodeId: string) =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['jobs'] }),
      qc.invalidateQueries({ queryKey: keys.episode(episodeId) }),
    ]);
}

export function useRender(episodeId: string, panels?: readonly { id: string; order: number }[]) {
  const refresh = useRefreshRender();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [dismissed, setDismissed] = useState<RenderVars>();
  const mutation = useMutation({
    onMutate: () => {
      // The board and queue disable the trigger as soon as the request is pending.
      const active = document.activeElement;
      trigger.current = active instanceof HTMLButtonElement ? active : null;
      setDismissed(undefined);
    },
    mutationFn: (vars: RenderVars) =>
      submitRender(episodeId, vars, panels, () => setDismissed(vars)),
    retry: false,
    onSuccess: () => refresh(episodeId),
    onError: (error) => {
      if (
        isJobItemChanged(error) ||
        (error instanceof ApiError && error.review) ||
        (!(error instanceof CancelledError) && receiptUncertain(error))
      )
        return refresh(episodeId);
    },
  });
  useLayoutEffect(() => {
    // The mutation and Radix's closing animation may finish in either order.
    if (mutation.isPending) return;
    const button = trigger.current;
    if (mutation.error instanceof CancelledError) {
      if (dismissed !== mutation.variables) return;
      if (button?.isConnected && !button.disabled && document.activeElement === document.body)
        button.focus({ preventScroll: true });
    }
    trigger.current = null;
  }, [dismissed, mutation.isPending, mutation.error, mutation.variables]);
  return mutation;
}

// ------------------------------------------------------------------- strip
export function useLayoutStrip(episodeId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      baseRevision,
      ...vars
    }: {
      relayout_lettering?: boolean;
      baseRevision: number;
    }) =>
      data(
        await api.POST('/api/episodes/{episode_id}/strip/layout', {
          params: { ...ep(episodeId), query: { base_revision: baseRevision } },
          body: { relayout_lettering: true, ...vars },
        }),
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.episode(episodeId) }),
  });
}

export function useSaveStrip(episodeId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ strip, baseRevision }: { strip: Strip; baseRevision: number }) =>
      data(
        await api.PUT('/api/episodes/{episode_id}/strip', {
          params: {
            ...ep(episodeId),
            query: { base_revision: baseRevision },
          },
          body: strip,
        }),
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.episode(episodeId) }),
  });
}

export function stripUrl(episodeId: string, bust: string | number) {
  const q = new URLSearchParams({ v: String(bust) });
  return `/api/episodes/${episodeId}/strip.png?${q}`;
}

// TanStack hashes the key on each render. An immutable cached document needs only a
// small identity here, even when it contains every candidate and workflow snapshot.
// Replacing a document with a restored copy can change content at the same revision.
const readingSnapshots = new WeakMap<Episode | Series, number>();
let nextReadingSnapshot = 0;
function readingSnapshot(document?: Episode | Series) {
  if (!document) return null;
  let snapshot = readingSnapshots.get(document);
  if (snapshot === undefined) {
    snapshot = ++nextReadingSnapshot;
    readingSnapshots.set(document, snapshot);
  }
  return { id: document.id, snapshot };
}

/** Native reading uses the compositor's geometry and expanded captions for this saved snapshot. */
export function useReadingPreview(
  episode: Episode | undefined,
  series: Series | undefined,
  enabled: boolean,
) {
  const id = episode?.id;
  return useQuery({
    queryKey: ['reading-preview', readingSnapshot(episode), readingSnapshot(series)],
    enabled: enabled && !!id && !!series,
    retry: false,
    queryFn: async ({ signal }) =>
      data(
        await api.GET('/api/episodes/{episode_id}/reading', {
          params: { path: { episode_id: id! }, query: { width: 1600 } },
          signal,
        }),
      ),
  });
}

export function readingPanelUrl(
  episodeId: string,
  panelId: string,
  revision: string,
  width = 1600,
) {
  const query = new URLSearchParams({ width: String(width), revision });
  return `/api/episodes/${encodeURIComponent(episodeId)}/panels/${encodeURIComponent(panelId)}/image?${query}`;
}

export function readingStripUrl(episodeId: string, revision: string) {
  return `/api/episodes/${encodeURIComponent(episodeId)}/strip.png?${new URLSearchParams({ width: '1600', revision })}`;
}

export function useExportPresets() {
  return useQuery({
    queryKey: keys.presets,
    staleTime: Infinity,
    queryFn: async () =>
      data(await api.GET('/api/export/presets')) as unknown as {
        id: string;
        label: string;
        width: number;
        max_height: number;
        format: string;
      }[],
  });
}
