import { QueryError } from '../../app/errors';
import { Ban, Pause, Play, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { assetUrl, downloadFile } from '../../api/client';
import { useJob, useJobControl, useLive, useResolveItem, useRetryJob } from '../../api/jobs';
import type { JobItem } from '../../api/types';
import { toastError } from '../../components/toast';
import { Loading, Modal, Progress } from '../../components/ui';

const ACTIVE = ['queued', 'running', 'paused', 'blocked'];

function ItemRow({
  jobId,
  item,
  held,
  onResolve,
}: {
  jobId: string;
  item: JobItem;
  held: boolean;
  onResolve: (i: JobItem) => void;
}) {
  const { t } = useTranslation();
  const progress = useLive((s) => s.progress[`${jobId}:${item.idx}`]);
  const images = item.result?.images ?? [];
  const waiting = item.state === 'pending' && !!item.auto_retries;
  const scheduled =
    waiting && !held && item.retry_after && item.retry_after * 1000 > Date.now()
      ? new Date(item.retry_after * 1000)
      : null;
  const providerCode = item.error?.detail?.provider_code;
  return (
    <tr className={`item-${item.state}`}>
      <td className="mono muted">{item.idx}</td>
      <td>
        <div className="job-line">
          <span>
            {item.label}
            {item.attempts > 1 ? <span className="small muted"> ×{item.attempts}</span> : null}
          </span>
          {images.length ? (
            <div className="job-line-images">
              {images.slice(0, 3).map((im) => (
                <img key={im.asset_id} className="thumb" src={assetUrl(im.asset_id, 96)} alt="" />
              ))}
            </div>
          ) : null}
        </div>
        {item.error ? (
          <div className={waiting ? 'small muted' : 'small danger'}>
            {item.error.kind === 'resolved_failed' ? t('jobs.noOriginalError') : item.error.message}
            {typeof providerCode === 'string' && <code> {providerCode}</code>}
            {item.error.resolution?.action === 'failed' ? (
              <div className="muted">{t(`jobs.resolution.${item.error.resolution.source}`)}</div>
            ) : null}
          </div>
        ) : null}
        {item.auto_retries && item.max_retries && item.state !== 'canceled' ? (
          <div className="small muted">
            {t(waiting ? 'jobs.nextRetry' : 'jobs.autoRetry', {
              n: item.auto_retries,
              max: item.max_retries,
            })}
            {scheduled ? (
              <time dateTime={scheduled.toISOString()}>
                {' · '}
                {scheduled.toLocaleTimeString()}
              </time>
            ) : null}
          </div>
        ) : null}
      </td>
      <td>
        <div className="job-line-state">
          <span className={`chip state-${item.state}`}>
            {waiting
              ? t(held ? 'jobs.states.paused' : 'jobs.waitingRetry')
              : t(`jobs.states.${item.state}`)}
          </span>
          {item.state === 'running' && progress !== undefined ? (
            <Progress value={progress} />
          ) : null}
          {item.state === 'uncertain' ? (
            <button className="btn sm" onClick={() => onResolve(item)}>
              {t('jobs.resolve')}
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

export function JobDetail({ id }: { id: string }) {
  const { t } = useTranslation();
  const job = useJob(id);
  const control = useJobControl();
  const retry = useRetryJob();
  const resolve = useResolveItem();
  const [resolving, setResolving] = useState<JobItem | null>(null);
  const [confirmRetry, setConfirmRetry] = useState(false);
  if (job.isError) return <QueryError error={job.error} onRetry={job.refetch} />;
  if (job.isLoading || !job.data) return <Loading />;
  const j = job.data;
  const items = j.items ?? [];
  const done = items.filter((i) => ['complete', 'skipped'].includes(i.state)).length;
  const failed = items.filter((i) => ['failed', 'canceled'].includes(i.state));
  const uncertain = items.filter((i) => i.state === 'uncertain');
  const retryFailed = (confirmed = false) => {
    if (retry.isPending) return;
    if (!confirmed && failed.some((item) => item.state === 'canceled' && item.sent)) {
      setConfirmRetry(true);
      return;
    }
    retry.mutate(
      { id, indexes: failed.map((i) => i.idx), ...(confirmed ? { confirm_uncertain: true } : {}) },
      { onSuccess: () => setConfirmRetry(false), onError: toastError },
    );
  };
  const act = (action: 'pause' | 'resume' | 'cancel') =>
    !control.isPending && control.mutate({ id, action }, { onError: toastError });
  const doResolve = (action: 'reconcile' | 'failed' | 'resubmit') =>
    resolving &&
    !resolve.isPending &&
    resolve.mutate(
      { id, idx: resolving.idx, action },
      { onSuccess: () => setResolving(null), onError: toastError },
    );

  return (
    <div className="col job-detail">
      <header className="job-detail-head">
        <div className="job-detail-title">
          <h2>{j.title}</h2>
          <div className="job-detail-meta small muted">
            <span className={`chip state-${j.state}`}>{t(`jobs.states.${j.state}`)}</span>
            <span>
              {done}/{items.length}
            </span>
            <span>{j.kind}</span>
            {j.owner ? (
              <Link to={`/workshop/${j.owner}/board`}>{t('jobs.openEpisode')}</Link>
            ) : null}
          </div>
        </div>
        <div className="job-detail-actions">
          {j.kind === 'export.render' && j.state === 'completed' ? (
            <button
              className="btn"
              onClick={() =>
                void downloadFile(`/api/export/jobs/${id}/file`, j.title).catch(toastError)
              }
            >
              {t('common.download')}
            </button>
          ) : null}
          {ACTIVE.includes(j.state) && !j.paused ? (
            <button className="btn" disabled={control.isPending} onClick={() => act('pause')}>
              <Pause size={14} /> {t('jobs.pause')}
            </button>
          ) : null}
          {j.paused || j.state === 'blocked' ? (
            <button className="btn" disabled={control.isPending} onClick={() => act('resume')}>
              <Play size={14} /> {t('jobs.resume')}
            </button>
          ) : null}
          {ACTIVE.includes(j.state) ? (
            <button
              className="btn danger"
              disabled={control.isPending}
              onClick={() => act('cancel')}
            >
              <Ban size={14} /> {t('jobs.cancel')}
            </button>
          ) : null}
          {failed.length ? (
            <button className="btn" disabled={retry.isPending} onClick={() => retryFailed()}>
              <RotateCcw size={14} /> {t('jobs.retryFailed', { count: failed.length })}
            </button>
          ) : null}
        </div>
      </header>
      <Progress value={items.length ? done / items.length : 0} />
      {j.error ? <div className="notice error">{j.error}</div> : null}
      {uncertain.length ? (
        <div className="notice warn">{t('jobs.uncertainHint', { count: uncertain.length })}</div>
      ) : null}
      <table className="table">
        <thead>
          <tr>
            <th>#</th>
            <th>{t('jobs.item')}</th>
            <th>{t('jobs.state')}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <ItemRow
              key={it.idx}
              jobId={id}
              item={it}
              held={j.paused || j.blocked}
              onResolve={setResolving}
            />
          ))}
        </tbody>
      </table>
      <Modal
        open={confirmRetry}
        onOpenChange={(open) => !retry.isPending && setConfirmRetry(open)}
        title={t('jobs.resubmit')}
        description={t('jobs.resubmitWarn')}
        footer={
          <button
            className="btn danger"
            disabled={retry.isPending}
            onClick={() => retryFailed(true)}
          >
            {t('jobs.resubmit')}
          </button>
        }
      >
        <p className="small muted">{t('jobs.resolveHint')}</p>
      </Modal>
      <Modal
        open={!!resolving}
        onOpenChange={(o) => !resolve.isPending && !o && setResolving(null)}
        title={t('jobs.resolveTitle', { label: resolving?.label ?? '' })}
        description={t('jobs.resolveHint')}
        footer={
          <>
            <button
              className="btn"
              disabled={resolve.isPending}
              onClick={() => doResolve('failed')}
            >
              {t('jobs.markFailed')}
            </button>
            <button
              className="btn"
              disabled={resolve.isPending}
              onClick={() => doResolve('reconcile')}
            >
              {t('jobs.reconcile')}
            </button>
            <button
              className="btn danger"
              disabled={resolve.isPending}
              onClick={() => doResolve('resubmit')}
            >
              {t('jobs.resubmit')}
            </button>
          </>
        }
      >
        <p className="small muted">{t('jobs.resubmitWarn')}</p>
      </Modal>
    </div>
  );
}
