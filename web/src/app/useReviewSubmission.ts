import { useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, isNetworkError } from '../api/client';
import { dismissErrorToast, toastError } from '../components/toast';
import { overlayBlocksShortcut } from './shortcuts';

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
