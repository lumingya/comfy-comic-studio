import { useQueryClient } from '@tanstack/react-query';
import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { CircleHelp, CheckCircle, Search, ArrowUpRight } from 'lucide-react';
import { shortDateTime } from '../../app/format';
import { confirm } from '../../components/confirm';
import { keys } from '../../api/keys';
import { sentFrames } from '../../api/production';
import {
  forgetReceipt,
  lookupReceipt,
  useRenderReceipts,
  type RenderReceipt,
} from '../../api/renderReceipts';
import './render-receipts.css';

type ReceiptState = 'waiting' | 'checking' | 'unknown' | 'unavailable' | 'found';

function ReceiptRow({ receipt, title }: { receipt: RenderReceipt; title?: string }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [status, setStatus] = useState<ReceiptState>('waiting');
  const { jobId } = receipt;
  const row = useRef<HTMLLIElement>(null);
  const { episodeId, key, ids, frames } = receipt;
  const summary = !ids
    ? t('ws.queue.receipt.all')
    : frames.length === ids.length
      ? sentFrames(frames)
      : t('ws.queue.receipt.count', { count: ids.length });
  useEffect(() => {
    function review(event: Event) {
      if ((event as CustomEvent).detail !== key) return;
      row.current?.focus({ preventScroll: true });
      row.current?.scrollIntoView?.({ block: 'nearest' });
    }
    window.addEventListener('mio:review-submission', review);
    return () => window.removeEventListener('mio:review-submission', review);
  }, [key]);
  const lookup = async () => {
    if (status === 'checking') return;
    setStatus('checking');
    try {
      const id = await lookupReceipt(receipt);
      if (!id) {
        setStatus('unknown');
        return;
      }
      setStatus('found');
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      void qc.invalidateQueries({ queryKey: keys.episode(episodeId) });
    } catch {
      setStatus('unavailable');
    }
  };
  const clear = async () => {
    if (
      await confirm({
        title: t('ws.queue.receipt.clearTitle'),
        description: t('ws.queue.receipt.clearHint'),
        confirmLabel: t('ws.queue.receipt.clearConfirm'),
        danger: true,
      })
    )
      forgetReceipt(key);
  };
  return (
    <li ref={row} tabIndex={-1} className={jobId ? 'is-found' : undefined}>
      <div className="receipt-summary">
        <div>
          <strong>
            {title ? title + ' · ' : null}
            {summary}
          </strong>
          <span>
            {t(
              receipt.operation === 'render-missing'
                ? 'ws.queue.receipt.fill'
                : 'ws.queue.receipt.generate',
            )}{' '}
            · {shortDateTime(receipt.time / 1000, i18n.language)}
            {receipt.status ? ' · HTTP ' + receipt.status : null}
          </span>
        </div>
        <p role="status">{t(`ws.queue.receipt.${jobId ? 'found' : status}`)}</p>
      </div>
      <div className="receipt-actions">
        {jobId ? (
          <Link className="btn sm primary" to={'/jobs?' + new URLSearchParams({ job: jobId })}>
            <CheckCircle size={15} />
            {t('ws.queue.receipt.open')}
          </Link>
        ) : (
          <button
            type="button"
            className="btn sm"
            disabled={status === 'checking'}
            onClick={() => void lookup()}
          >
            <Search size={15} />
            {t(status === 'waiting' ? 'ws.queue.receipt.lookup' : 'ws.queue.receipt.again')}
          </button>
        )}
        {!title && !jobId ? (
          <Link
            className="btn sm ghost"
            to={`/workshop/assembly/${encodeURIComponent(episodeId)}/board`}
          >
            {t('ws.queue.receipt.chapter')}
            <ArrowUpRight size={14} />
          </Link>
        ) : null}
        {status !== 'checking' ? (
          <button type="button" className="btn sm ghost" onClick={() => void clear()}>
            {t('ws.queue.receipt.clear')}
          </button>
        ) : null}
      </div>
    </li>
  );
}

export function RenderReceipts({
  episodeId,
  titles,
}: {
  episodeId?: string;
  titles?: ReadonlyMap<string, string>;
}) {
  const { t } = useTranslation();
  const receipts = useRenderReceipts();
  const visible = episodeId ? receipts.filter((entry) => entry.episodeId === episodeId) : receipts;
  const section = useRef<HTMLElement>(null);
  const first = visible[0]?.key;
  const last = useRef(first);
  useEffect(() => {
    if (first && !last.current && !document.querySelector('[role="dialog"]'))
      section.current?.scrollIntoView?.({ block: 'nearest' });
    last.current = first;
  }, [first]);
  if (!visible.length) return null;
  return (
    <section ref={section} className="render-receipts" aria-label={t('ws.queue.receipt.heading')}>
      <h2>
        <CircleHelp size={17} />
        {t('ws.queue.receipt.heading')} <span>{visible.length}</span>
      </h2>
      <ul>
        {visible.map((entry) => (
          <ReceiptRow receipt={entry} title={titles?.get(entry.episodeId)} key={entry.key} />
        ))}
      </ul>
    </section>
  );
}
