import { Check, CircleAlert, Copy } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { copyText } from './clipboard';

export function DraftCopyButton({
  field,
  hint,
  value,
  version,
}: {
  field: string;
  hint: string;
  value: unknown;
  version: string;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  const errorText = t('interaction.copyFailed');
  const attempt = useRef(0);
  const [result, setResult] = useState<{ id: number; copied: boolean }>();

  // A clipboard write may finish after the selected version or the dialog has changed.
  useLayoutEffect(() => {
    setResult(undefined);
    return () => {
      attempt.current++;
    };
  }, [value, version]);

  useEffect(() => {
    if (!result?.copied) return;
    const timer = window.setTimeout(() => setResult(undefined), 2000);
    return () => window.clearTimeout(timer);
  }, [result]);

  const copy = async () => {
    const id = ++attempt.current;
    setResult(undefined);
    try {
      await copyText(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      if (attempt.current === id) setResult({ id, copied: true });
    } catch {
      if (attempt.current === id) setResult({ id, copied: false });
    }
  };

  const failed = result?.copied === false;
  const Icon = failed ? CircleAlert : result?.copied ? Check : Copy;
  return (
    <>
      <span className="draft-copy-hint">
        <span className="muted">{hint}</span>{' '}
        <span
          key={result?.id}
          id={errorId}
          className="draft-copy-error danger"
          role={failed ? 'alert' : undefined}
          data-reserve={errorText}
        >
          {failed ? errorText : null}
        </span>
      </span>
      <button
        type="button"
        className="btn ghost sm"
        aria-label={t('draftReview.copy', { field })}
        aria-describedby={failed ? errorId : undefined}
        onClick={() => void copy()}
      >
        <Icon size={13} className={failed ? 'danger' : undefined} aria-hidden /> {t('common.copy')}
      </button>
      <span role="status" className="sr-only">
        {result?.copied ? <span key={result.id}>{t('common.copied')}</span> : null}
      </span>
    </>
  );
}
