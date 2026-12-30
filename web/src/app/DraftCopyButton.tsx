import { Check, Copy } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toastError } from '../components/toast';
import { copyText } from './clipboard';

export function DraftCopyButton({
  field,
  value,
  version,
}: {
  field: string;
  value: unknown;
  version: string;
}) {
  const { t } = useTranslation();
  const attempt = useRef(0);
  const [copied, setCopied] = useState(0);

  // A clipboard write may finish after the selected version or the dialog has changed.
  useLayoutEffect(() => {
    setCopied(0);
    return () => {
      attempt.current++;
    };
  }, [value, version]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(0), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    const id = ++attempt.current;
    try {
      await copyText(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      if (attempt.current === id) setCopied(id);
    } catch (error) {
      if (attempt.current !== id) return;
      setCopied(0);
      toastError(error);
    }
  };

  const Icon = copied ? Check : Copy;
  return (
    <>
      <button
        type="button"
        className="btn ghost sm"
        aria-label={t('draftReview.copy', { field })}
        onClick={() => void copy()}
      >
        <Icon size={13} aria-hidden /> {t('common.copy')}
      </button>
      <span role="status" className="sr-only">
        {copied ? <span key={copied}>{t('common.copied')}</span> : null}
      </span>
    </>
  );
}
