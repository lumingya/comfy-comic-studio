import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { JobItem } from '../../api/types';
import { Modal } from '../../components/ui';

// A refreshed job can have the same canceled index after a different attempt.
// A check mark only approves the request the user actually reviewed.
const attemptKey = (item: JobItem) => `${item.idx}:${item.epoch ?? item.attempts}`;

export function ResendReview({
  items,
  busy,
  onCancel,
  onSubmit,
}: {
  items: JobItem[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (items: JobItem[]) => void;
}) {
  const { t } = useTranslation();
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const selected = items.filter((item) => checked.has(attemptKey(item)));
  return (
    <Modal
      open
      closeDisabled={busy}
      onOpenChange={(open) => !open && onCancel()}
      title={t('jobs.sentReviewTitle')}
      description={t('jobs.sentReviewHint')}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn danger solid"
            disabled={busy || !selected.length}
            onClick={() => onSubmit(selected)}
          >
            {t('jobs.resendSelected', { count: selected.length })}
          </button>
        </>
      }
    >
      <div className="job-resend-items">
        {items.map((item) => {
          const key = attemptKey(item);
          return (
            <label key={key}>
              <input
                type="checkbox"
                disabled={busy}
                checked={checked.has(key)}
                onChange={(event) => {
                  const next = new Set(checked);
                  if (event.target.checked) next.add(key);
                  else next.delete(key);
                  setChecked(next);
                }}
              />
              <span>
                <strong>{item.label || t('jobs.itemNumber', { n: item.idx + 1 })}</strong>
                {item.upstream && (
                  <small>
                    {t('jobs.upstream')} <code>{item.upstream}</code>
                  </small>
                )}
                {item.error && item.error.kind !== 'canceled_after_send' && (
                  <small>{item.error.message}</small>
                )}
              </span>
            </label>
          );
        })}
      </div>
      <p className="notice warn">{t('jobs.resubmitWarn')}</p>
    </Modal>
  );
}
