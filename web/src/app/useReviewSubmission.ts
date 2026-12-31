import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, isNetworkError } from '../api/client';
import { readDraftSource } from '../api/series';
import type { Episode } from '../api/types';
import { dismissErrorToast, toastError } from '../components/toast';
import type { DraftSide } from './draftReview';
import { sameDraftValue } from './draftValue';
import { overlayBlocksShortcut } from './shortcuts';

type ReviewItem = { key: string; latest: unknown; conflict: boolean };

/** Keep the write and the revision it targeted together across conflicts and failed reads. */
export function useReviewSource<T>(id: string, seriesId: string, revision: number) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState<Episode>();
  const [choices, setChoices] = useState<Record<string, DraftSide>>({});
  const [error, setError] = useState('');
  const [request, setRequest] = useState(0);
  const [intent, setIntent] = useState<{ base: Episode; draft: T }>();
  const [accepted, setAccepted] = useState<Map<string, unknown>>();
  const invalid = t('canvas.reviewUnavailable');
  const minimum = Math.max(revision, intent?.base.revision ?? 0);
  const latest =
    loaded?.id === id && loaded.series_id === seriesId && loaded.revision >= minimum
      ? loaded
      : undefined;

  useEffect(() => {
    if (latest) return;
    const controller = new AbortController();
    setChoices({});
    setError('');
    void readDraftSource(id, controller.signal)
      .then((source) => {
        if (controller.signal.aborted) return;
        if (source.id !== id || source.series_id !== seriesId || source.revision < minimum)
          setError(invalid);
        else setLoaded(source);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(String(reason.message ?? reason));
      });
    return () => controller.abort();
  }, [id, seriesId, minimum, request, invalid, latest]);

  const reload = () => {
    // Do not announce a completed refresh while the old options are still mounted.
    setLoaded(undefined);
    setRequest((n) => n + 1);
  };
  const recheck = (items: ReviewItem[], draft?: T) => {
    if (!latest) return;
    if (draft !== undefined) {
      setIntent({ base: latest, draft });
      setAccepted(undefined);
    } else {
      // A read-only confirmation raced another edit. Reconfirm changed values only.
      const confirmed = new Map(accepted);
      for (const item of items) confirmed.set(item.key, item.latest);
      setAccepted(confirmed);
    }
    reload();
  };
  const remainingChanges = <C extends ReviewItem>(items: C[]) =>
    accepted
      ? items
          .filter(
            (item) =>
              !accepted.has(item.key) || !sameDraftValue(item.latest, accepted.get(item.key)),
          )
          .map((item) => ({ ...item, conflict: true }))
      : items;
  return {
    latest,
    choices,
    setChoices,
    error,
    refreshed: request > 0,
    intent,
    invalid,
    reload,
    recheck,
    remainingChanges,
  };
}

export function useReviewSubmission(
  reload: () => void,
  apply: (refresh: () => void) => Promise<void>,
) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const lastFailure = useRef<Error | undefined>(undefined);

  const submit = async ({ currentTarget: button }: MouseEvent<HTMLButtonElement>) => {
    // The button stays focusable while saving. Guard pointer and keyboard repeats synchronously.
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    const hadFocus = document.activeElement === button;
    const refresh = () => {
      // Reloading disables the submit button and replaces the choices. Move focus
      // before the browser drops it, keeping both Tab directions inside the modal.
      const body = button
        .closest('[role="dialog"]')
        ?.querySelector<HTMLElement>(':scope > .dialog-body');
      const active = document.activeElement;
      if (
        body?.isConnected &&
        (active === button || active === document.body || body.contains(active)) &&
        !overlayBlocksShortcut(button)
      ) {
        body.focus({ preventScroll: true });
      }
      reload();
    };
    let failure: Error | undefined;
    try {
      await apply(refresh);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) refresh();
      else if (isNetworkError(reason))
        failure = new Error(t('draftReview.interrupted'), { cause: reason });
      else failure = reason instanceof Error ? reason : new Error(String(reason ?? ''));
    } finally {
      busy.current = false;
      setPending(false);
      // Another editor can report the same message. Only replace this review's own error.
      dismissErrorToast(lastFailure.current);
      lastFailure.current = failure;
      if (failure) {
        toastError(failure);
        if (hadFocus && button.isConnected && document.activeElement === document.body) {
          button.focus({ preventScroll: true });
        }
      }
    }
  };
  return { pending, submit };
}
