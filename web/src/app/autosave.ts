import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker } from 'react-router-dom';
import { confirm } from '../components/confirm';
import { dismissErrorToast, toastError } from '../components/toast';

export type SaveState = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

/** Ask the browser to confirm closing / reloading the tab while `active()` is true. */
function useBeforeUnload(active: () => boolean) {
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!active()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [active]);
}

/**
 * Debounced autosave for a local draft.  Call `touch()` after every edit; `save` always sees the
 * latest render's draft.  Saves never overlap (the next one waits), a pending edit is flushed when
 * the editor unmounts (switching panels / tabs), and closing the tab asks first.
 */
export function useAutosave(save: () => Promise<unknown>, delay: number | null = 800) {
  const [state, setState] = useState<SaveState>('idle');
  const saveRef = useRef(save);
  saveRef.current = save;
  // A fresh edit needs a last chance to save on unmount. A failed request must
  // stay retryable, but unmount alone must not resubmit the same rejected draft.
  const dirty = useRef(false);
  const running = useRef<Promise<unknown> | null>(null);
  const failure = useRef<{ error: unknown } | null>(null);
  const clearFailure = useCallback(() => {
    if (failure.current) dismissErrorToast(failure.current.error);
    failure.current = null;
  }, []);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const flush = useCallback(async (): Promise<void> => {
    clearTimeout(timer.current);
    timer.current = undefined;
    // A timer queued while a save is in flight must not turn a failed request into an
    // implicit retry. The original failure is still pending; an explicit flush
    // can retry it, while this queued invocation should propagate the same failure.
    while (running.current) await running.current;
    if (!dirty.current && !failure.current) return;
    dirty.current = false;
    setState('saving');
    try {
      // Also capture synchronous validation errors, so dirty/error/retry remain truthful.
      const run = Promise.resolve().then(() => saveRef.current());
      running.current = run;
      await run;
      clearFailure();
      setState(dirty.current ? 'pending' : 'saved');
    } catch (error) {
      clearFailure();
      failure.current = { error };
      setState('error');
      throw error;
    } finally {
      running.current = null;
    }
  }, [clearFailure]);

  const touch = useCallback(() => {
    dirty.current = true;
    setState('pending');
    clearTimeout(timer.current);
    // Cancellable inline edits stay pending until blur, an explicit save or navigation.
    if (delay !== null) timer.current = setTimeout(() => flush().catch(toastError), delay);
  }, [delay, flush]);

  /** Drop pending edits (e.g. the item was deleted). */
  const discard = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    dirty.current = false;
    clearFailure();
    setState('idle');
  }, [clearFailure]);

  const busy = useCallback(
    () => dirty.current || failure.current !== null || running.current !== null,
    [],
  );

  /** Stop only a scheduled save while its draft is being reviewed. Never retry an error. */
  const hold = useCallback(() => {
    const scheduled = timer.current !== undefined;
    clearTimeout(timer.current);
    timer.current = undefined;
    return () => {
      if (scheduled && dirty.current && timer.current === undefined) touch();
    };
  }, [touch]);

  useEffect(
    () => () => {
      if (dirty.current) flush().catch(toastError);
    },
    [flush],
  );
  useBeforeUnload(busy);

  return { state, touch, flush, discard, busy, hold };
}

/** For editors with an explicit Save: confirm before leaving the route with unsaved changes. */
export function useUnsavedGuard(dirty: boolean, includeSearch = false) {
  const { t } = useTranslation();
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty &&
      (currentLocation.pathname !== nextLocation.pathname ||
        (includeSearch && currentLocation.search !== nextLocation.search)),
  );
  const latest = useRef(blocker);
  latest.current = blocker;
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    confirm({
      title: t('common.unsavedTitle'),
      description: t('common.unsavedBody'),
      confirmLabel: t('common.leave'),
      danger: true,
    }).then((leave) => (leave ? latest.current.proceed?.() : latest.current.reset?.()));
  }, [blocker.state, t]);
  const active = useCallback(() => dirty, [dirty]);
  useBeforeUnload(active);
}
