import { useRef, useState, type MouseEvent } from 'react';
import { ApiError } from '../api/client';
import { dismissErrorToast, toastError } from '../components/toast';

export function useReviewSubmission(reload: () => void, apply: () => Promise<void>) {
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const lastFailure = useRef<Error | undefined>(undefined);

  const submit = async ({ currentTarget: button }: MouseEvent<HTMLButtonElement>) => {
    // The button stays focusable while saving. Guard pointer and keyboard repeats synchronously.
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    const hadFocus = document.activeElement === button;
    let failure: Error | undefined;
    try {
      await apply();
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) reload();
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
