import { Check, Copy, History, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { JobItem } from '../../api/types';
import { copyText } from '../../app/clipboard';
import { toastError } from '../../components/toast';
import { Modal } from '../../components/ui';

export function ResultReview({
  item,
  paused,
  busy,
  miss,
  onClose,
  onCloseAutoFocus,
  onResolve,
}: {
  item: JobItem;
  paused: boolean;
  busy: boolean;
  miss: boolean;
  onClose: () => void;
  onCloseAutoFocus: () => void;
  onResolve: (action: 'failed' | 'reconcile' | 'resubmit') => void;
}) {
  const { t, i18n } = useTranslation();
  const [verified, setVerified] = useState(false);
  const [copied, setCopied] = useState(false);
  const recovery = item.recovery ?? 'manual';
  const local = recovery === 'local';
  const canResolve = recovery === 'history' || recovery === 'manual';
  const request = item.input?.request;
  const rows = [
    [
      t('jobs.review.start'),
      item.started ? new Date(item.started * 1000).toLocaleString(i18n.language) : null,
    ],
    [t('jobs.review.attempt'), item.attempts ? String(item.attempts) : null],
    [t('jobs.review.channel'), request?.channel_id || item.instance_id],
    [t('jobs.review.model'), request?.model],
    [t('jobs.upstream'), item.upstream],
    [t('jobs.review.code'), item.error?.detail?.provider_code],
  ].filter((pair): pair is [string, string] => typeof pair[1] === 'string' && !!pair[1]);
  const copy = async () => {
    try {
      await copyText(rows.map(([name, value]) => name + '\t' + value).join('\n'));
      setCopied(true);
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <Modal
      open
      closeDisabled={busy}
      onOpenChange={(open) => !open && onClose()}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('jobs.resolveTitle', {
        label: item.label || t('jobs.itemNumber', { n: item.idx + 1 }),
      })}
      description={t(`jobs.review.${recovery}`)}
      footer={
        canResolve ? (
          <>
            <button className="btn" disabled={busy} onClick={() => onResolve('failed')}>
              {t('jobs.markFailed')}
            </button>
            <button
              className="btn danger"
              disabled={busy || !verified}
              onClick={() => verified && onResolve('resubmit')}
            >
              {t(paused ? 'jobs.confirmRequeue' : 'jobs.resubmit')}
            </button>
          </>
        ) : (
          <>
            <button className="btn ghost" disabled={busy} onClick={onClose}>
              {t('common.close')}
            </button>
            {local && (
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => onResolve('reconcile')}
              >
                <RotateCcw size={15} /> {t('jobs.review.restore')}
              </button>
            )}
          </>
        )
      }
    >
      <div className="job-receipt">
        {item.error?.message && <div className="notice error">{item.error.message}</div>}
        {rows.length > 0 && (
          <section>
            <div className="job-receipt-head">
              <strong>{t('jobs.review.details')}</strong>
              <button className="btn ghost sm" onClick={copy}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {t(copied ? 'common.copied' : 'jobs.review.copy')}
              </button>
            </div>
            <dl>
              {rows.map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        {recovery === 'history' && (
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => {
              setVerified(false);
              onResolve('reconcile');
            }}
          >
            <History size={15} /> {t('jobs.reconcile')}
          </button>
        )}
        {miss && (
          <div className="notice warn" role="status">
            {t(local ? 'jobs.review.restoreMiss' : 'jobs.reconcileMiss')}
          </div>
        )}
        {canResolve && (
          <>
            <div className="small muted">{t('jobs.markFailedHint')}</div>
            <label>
              <input
                type="checkbox"
                checked={verified}
                disabled={busy}
                onChange={(event) => setVerified(event.target.checked)}
              />
              <span>
                {t('jobs.review.verified')}
                <small>{t(paused ? 'jobs.resolvePaused' : 'jobs.resubmitWarn')}</small>
              </span>
            </label>
          </>
        )}
      </div>
    </Modal>
  );
}
