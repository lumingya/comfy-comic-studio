import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, isNetworkError } from '../../api/client';

export type PreviewQuery = {
  error: Error | null;
  isPaused: boolean;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
};

/** Preview requests are safe to retry. Keep template validation details actionable. */
export function PreviewProblem(props: {
  query: PreviewQuery;
  focusTarget: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const { error, isPaused, isFetching } = props.query;
  if (isPaused) return t('reader.previewPaused');
  if (isFetching || !error) return t('reader.previewing');
  const offline = isNetworkError(error);
  const retryable =
    offline ||
    (error instanceof ApiError &&
      (error.status >= 500 || error.status === 408 || error.status === 429));
  return (
    <>
      {offline
        ? t('reader.previewDisconnected')
        : t('reader.previewFailed', { message: error.message })}
      {retryable && (
        <button
          type="button"
          className="link-button preview-retry"
          onClick={() => {
            // This control disappears when the new request starts.
            props.focusTarget.current?.focus({ preventScroll: true });
            void props.query.refetch();
          }}
        >
          {t('reader.retryPreview')}
        </button>
      )}
    </>
  );
}
