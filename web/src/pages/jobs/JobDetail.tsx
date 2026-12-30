import { QueryError } from '../../app/errors';
import { Ban, CircleAlert, Pause, Play, RotateCcw, Save } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigationType, useSearchParams } from 'react-router-dom';
import { assetUrl, downloadFile } from '../../api/client';
import {
  isJobItemChanged,
  useJob,
  useJobControl,
  useLive,
  useResolveItem,
  useRetryJob,
  useSaveJobResult,
} from '../../api/jobs';
import type { JobItem } from '../../api/types';
import { acknowledgeJob } from '../../api/renderReceipts';
import { overlayBlocksShortcut } from '../../app/shortcuts';
import { toast, toastError } from '../../components/toast';
import { ActionMenu, Loading, Progress, restoreDialogFocus } from '../../components/ui';
import {
  canRetryItem,
  confirmCancel,
  jobControls,
  jobStatus,
  reviewPath,
  useRetryError,
} from './jobControls';
import { attemptKey, retrySelection } from './jobAttempts';
import { ResendReview } from './ResendReview';
import { JobItemFilter } from './JobItemFilter';
import { ResultReview } from './ResultReview';
import { scheduledRetry } from './renderWait';

function ItemRow({
  jobId,
  item,
  holdState,
  busy,
  reveal,
  popFocus,
  parent,
  onRetry,
  onResolve,
  onSave,
  saving,
}: {
  jobId: string;
  item: JobItem;
  holdState?: 'paused' | 'held';
  busy: boolean;
  reveal: 'link' | 'history' | false;
  popFocus?: RefObject<Element | null>;
  parent?: number;
  onRetry?: (i: JobItem) => void;
  onResolve: (i: JobItem, opener: HTMLButtonElement) => void;
  onSave: (i: JobItem) => void;
  saving: boolean;
}) {
  const { t } = useTranslation();
  const row = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    const target = row.current;
    if (!reveal || !target) return;
    // Links replace the focused table. History can leave focus on the toolbar.
    // Consume the handoff once, even if a filter later remounts this row.
    const from = reveal === 'link' ? document.body : popFocus?.current;
    if (popFocus) popFocus.current = null;
    if (from) {
      if (document.activeElement !== from) return;
      if (reveal === 'history' && overlayBlocksShortcut()) return;
      target.focus({ preventScroll: true });
    }
    target.scrollIntoView?.({ block: 'center' });
  }, [reveal, popFocus]);
  const progress = useLive((s) => s.progress[`${jobId}:${item.idx}`]);
  const images = item.result?.images ?? [];
  const waiting = item.state === 'pending' && !!item.auto_retries;
  const scheduled = waiting && !holdState ? scheduledRetry(item.retry_after) : undefined;
  const providerCode = item.error?.detail?.provider_code;
  const earlierUnknown = item.error?.kind === 'previous_attempt_uncertain';
  const lastError = earlierUnknown && item.error?.detail?.last_error?.message;
  const httpCode = item.error?.message?.match(/^HTTP (\d{3})\b/)?.[1];
  const state = item.save_status
    ? 'savePending'
    : item.state === 'pending' && holdState
      ? holdState
      : item.state;
  const canSave = item.save_status === 'ready' && item.epoch != null;
  const sent = item.state === 'canceled' && item.sent;
  const related = item.error?.review_job_id;
  const relatedIndex = item.error?.review_index;
  return (
    <tr
      ref={row}
      className={`item-${item.state}`}
      aria-current={reveal ? true : undefined}
      tabIndex={reveal ? -1 : undefined}
    >
      <td className="mono muted">{item.idx + 1}</td>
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
        {item.upstream ? (
          <div className="small muted">
            {t('jobs.upstream')} <code>{item.upstream}</code>
          </div>
        ) : null}
        {item.error && !(sent && item.error.kind === 'canceled_after_send') ? (
          <div className={waiting || item.state === 'skipped' ? 'small muted' : 'small danger'}>
            {earlierUnknown
              ? t('jobs.previousUnknown')
              : item.error.kind === 'resolved_failed'
                ? t('jobs.noOriginalError')
                : item.error.message}
            {typeof lastError === 'string' && lastError && (
              <div className="muted">{t('jobs.lastAttempt', { message: lastError })}</div>
            )}
            {typeof providerCode === 'string' && providerCode !== httpCode && (
              <code> {providerCode}</code>
            )}
            {item.error.resolution?.action === 'failed' ? (
              <div className="muted">{t(`jobs.resolution.${item.error.resolution.source}`)}</div>
            ) : null}
          </div>
        ) : null}
        {item.save_status && !canSave && (
          <div className="small muted">{t('jobs.saveUnavailable')}</div>
        )}
        {related && typeof relatedIndex === 'number' && (
          <Link className="small" to={reviewPath(related, relatedIndex)}>
            {t('jobs.openRelated')}
          </Link>
        )}
        {parent !== undefined && (
          <Link className="small" to={reviewPath(jobId, parent)}>
            {t(item.state === 'pending' && !holdState ? 'jobs.waitParent' : 'jobs.openParent', {
              n: parent + 1,
            })}
          </Link>
        )}
        {item.auto_retries && item.max_retries && item.state !== 'canceled' ? (
          <div className="small muted">
            {t(waiting ? 'jobs.nextRetry' : 'jobs.autoRetry', {
              n: item.auto_retries,
              max: item.max_retries,
            })}
            {scheduled ? (
              <time dateTime={scheduled.dateTime}>
                {' · '}
                {scheduled.earliest}
              </time>
            ) : null}
          </div>
        ) : null}
      </td>
      <td>
        <div className="job-line-state">
          <span className={`chip state-${sent ? 'sent' : state}`}>
            {sent
              ? t('jobs.sentCanceled')
              : waiting && !holdState
                ? t('jobs.waitingRetry')
                : t(`jobs.states.${state}`)}
          </span>
          {canSave && (
            <button
              type="button"
              className="btn primary sm"
              aria-label={t('jobs.saveOne', { n: item.idx + 1 })}
              aria-busy={saving}
              disabled={busy}
              onClick={() => onSave(item)}
            >
              <Save size={14} aria-hidden />
              {t(saving ? 'common.saving' : 'jobs.saveAgain')}
            </button>
          )}
          {onRetry && canRetryItem(item) && (
            <button
              className="btn sm"
              aria-label={t(holdState === 'paused' ? 'jobs.queueOne' : 'jobs.retryOne', {
                n: item.idx + 1,
              })}
              disabled={busy}
              onClick={() => onRetry(item)}
            >
              {t(holdState === 'paused' ? 'jobs.requeue' : 'common.retry')}
            </button>
          )}
          {item.state === 'running' && progress !== undefined ? (
            <Progress value={progress} />
          ) : null}
          {item.state === 'uncertain' ? (
            <button
              className="btn sm"
              disabled={busy}
              onClick={(event) => onResolve(item, event.currentTarget)}
            >
              {t('jobs.resolve')}
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

export function JobDetail({
  id,
  busy = false,
  popFocus,
}: {
  id: string;
  busy?: boolean;
  popFocus?: RefObject<Element | null>;
}) {
  const { t } = useTranslation();
  const job = useJob(id);
  const control = useJobControl();
  const retry = useRetryJob();
  const save = useSaveJobResult();
  const resolve = useResolveItem();
  const retryError = useRetryError();
  const [params] = useSearchParams();
  const location = useLocation();
  const navigation = useNavigationType();
  const reviewNotice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (params.get('job') !== id || job.isError || job.data?.id !== id) return;
    acknowledgeJob(id);
    // Only hand off focus if the user is still on the review link when details arrive.
    const notice = reviewNotice.current;
    if (
      notice &&
      navigation !== 'POP' &&
      params.get('active') === '1' &&
      document.activeElement?.matches('#statusbar [data-state="reviewJobs"]')
    ) {
      (notice.querySelector<HTMLButtonElement>('button:enabled') ?? notice).focus();
    }
  }, [params, location.key, navigation, id, job.isError, job.data?.id]);
  const focusItem = params.get('job') === id ? params.get('item') : null;
  const heading = useRef<HTMLHeadingElement>(null);
  const [review, setReview] = useState<{ key: string; opener: HTMLButtonElement } | null>(null);
  const reviewKey = review?.key;
  const [miss, setMiss] = useState(false);
  const [reviewSent, setReviewSent] = useState(false);
  const resolving = reviewKey
    ? job.data?.items?.find((item) => item.state === 'uncertain' && attemptKey(item) === reviewKey)
    : undefined;
  const changed = !!reviewKey && !!job.data && !resolving && !resolve.isPending;
  useEffect(() => {
    if (changed) {
      setReview(null);
      toastError(t('jobs.requestChanged'));
    }
  }, [changed, t]);
  if (job.isError) return <QueryError error={job.error} onRetry={job.refetch} />;
  if (job.isLoading || !job.data) return <Loading />;
  const j = job.data;
  const items = j.items ?? [];
  const done = items.filter((i) => i.state === 'complete').length;
  const status = jobStatus(j);
  const failed = items.filter(canRetryItem);
  const saves = items.filter((i) => i.save_status);
  const unsent = items.filter((i) => i.state === 'canceled' && !i.sent);
  const sent = items.filter((i) => i.state === 'canceled' && i.sent);
  const uncertain = items.filter((i) => i.state === 'uncertain');
  const toReview = uncertain.find((i) => String(i.idx) === focusItem) ?? uncertain[0];
  const controls = jobControls(j);
  const holdState = controls.resume
    ? 'paused'
    : j.blocked || j.state === 'blocked'
      ? 'held'
      : undefined;
  const pausedItems = controls.resume ? items.filter((item) => item.state === 'pending').length : 0;
  const pending =
    busy || retry.isPending || control.isPending || resolve.isPending || save.isPending;
  const saveResult = ({ idx, epoch, save_status }: JobItem) => {
    if (pending || save_status !== 'ready' || epoch == null) return;
    save.mutate(
      { id, idx, epoch },
      {
        onSuccess: (updated) => {
          const item = updated.items?.find((i) => i.idx === idx && i.epoch === epoch);
          if (!item) return toastError(t('jobs.requestChanged'));
          if (item.state === 'complete') return toast(t('jobs.saveDone', { n: idx + 1 }));
          toastError(
            t(item.state === 'uncertain' ? 'jobs.saveReview' : 'jobs.saveFailed', { n: idx + 1 }),
          );
        },
        onError: (error) => void retryError(error),
      },
    );
  };
  const retryItems = (targets: JobItem[], confirmed = false) => {
    if (pending || !targets.length) return;
    if (!confirmed && targets.some((item) => item.state === 'canceled' && item.sent)) return;
    retry.mutate(
      { id, ...retrySelection(targets), ...(confirmed ? { confirm_uncertain: true } : {}) },
      {
        onSuccess: () => setReviewSent(false),
        onError: (error) => {
          setReviewSent(false);
          void retryError(error);
        },
      },
    );
  };
  const act = async (action: 'pause' | 'resume' | 'cancel') => {
    if (pending || !controls[action]) return;
    if (action === 'cancel' && !(await confirmCancel(t, [j]))) return;
    control.mutate({ id, action }, { onError: toastError });
  };
  const openReview = (item: JobItem, opener: HTMLButtonElement) => {
    setMiss(false);
    setReview({ key: attemptKey(item), opener });
  };
  const doResolve = (action: 'reconcile' | 'failed' | 'resubmit') =>
    resolving &&
    !pending &&
    resolve.mutate(
      { id, idx: resolving.idx, action, expected_epoch: resolving.epoch },
      {
        onSuccess: (updated) => {
          if (
            action === 'reconcile' &&
            updated.items?.some((i) => attemptKey(i) === reviewKey && i.state === 'uncertain')
          ) {
            setMiss(true);
            return;
          }
          setReview(null);
        },
        onError: (error) => {
          if (action !== 'resubmit' && !isJobItemChanged(error)) return toastError(error);
          setReview(null);
          void retryError(error);
        },
      },
    );

  const retryButton = failed.length ? (
    <button className="btn" disabled={pending} onClick={() => retryItems(failed)}>
      <RotateCcw size={14} />{' '}
      {t(controls.resume ? 'jobs.requeueFailed' : 'jobs.retryFailed', { count: failed.length })}
    </button>
  ) : null;
  return (
    <div className="col job-detail">
      <header className="job-detail-head">
        <div className="job-detail-title">
          <h2 ref={heading} tabIndex={-1}>
            {j.title}
          </h2>
          <div className="job-detail-meta small muted">
            <span className={`chip state-${status}`}>{t(`jobs.states.${status}`)}</span>
            <span>{t('jobs.doneCount', { count: done, total: items.length })}</span>
            <span>{j.kind}</span>
            <code>{j.id}</code>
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
          {controls.pause ? (
            <button
              className="btn"
              title={t('jobs.pauseHint')}
              disabled={pending}
              onClick={() => void act('pause')}
            >
              <Pause size={14} /> {t('jobs.pause')}
            </button>
          ) : null}
          {controls.resume ? (
            <button className="btn" disabled={pending} onClick={() => void act('resume')}>
              <Play size={14} /> {t('jobs.resume')}
            </button>
          ) : null}
          {!controls.resume && retryButton}
          {unsent.length ? (
            <button className="btn" disabled={pending} onClick={() => retryItems(unsent)}>
              <Play size={14} />{' '}
              {t(sent.length ? 'jobs.retryUnsent' : 'jobs.retryCanceled', { count: unsent.length })}
            </button>
          ) : null}
          {controls.cancel ? (
            <ActionMenu
              disabled={pending}
              label={t('jobs.more')}
              actions={[
                {
                  label: t('jobs.cancel'),
                  icon: <Ban size={14} />,
                  danger: true,
                  onSelect: () => void act('cancel'),
                },
              ]}
            />
          ) : null}
        </div>
      </header>
      <Progress value={items.length ? done / items.length : 0} />
      {saves.length > 0 && (
        <div className="notice warn job-review job-sent-review">
          <Save size={17} aria-hidden />
          <span>
            <strong>{t('jobs.saveCount', { count: saves.length })}</strong>
            {t(
              saves.some((i) => i.save_status === 'ready' && i.epoch != null)
                ? 'jobs.saveHint'
                : 'jobs.saveHeld',
            )}
          </span>
        </div>
      )}
      {sent.length > 0 && (
        <div className="notice warn job-review job-sent-review">
          <CircleAlert size={17} aria-hidden />
          <span>
            <strong>{t('jobs.sentCount', { count: sent.length })}</strong>
            {t('jobs.sentHint')}
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={pending}
            onClick={() => setReviewSent(true)}
          >
            {t('jobs.reviewSent')}
          </button>
        </div>
      )}
      {controls.resume && (pausedItems || retryButton) ? (
        <div className="notice warn job-review">
          <Pause size={15} aria-hidden />
          <span role="status">
            {j.error && <span className="job-pause-reason">{j.error} </span>}
            <span className="job-pause-count">{t('jobs.pausedItems', { count: pausedItems })}</span>
          </span>
          {retryButton}
        </div>
      ) : j.error ? (
        <div className="notice error">{j.error}</div>
      ) : null}
      {uncertain.length ? (
        <div className="notice warn job-review" ref={reviewNotice} tabIndex={-1}>
          <CircleAlert size={17} aria-hidden />
          <span>{t('jobs.uncertainHint', { count: uncertain.length })}</span>
          <button
            type="button"
            className="btn sm"
            disabled={pending}
            onClick={(event) => openReview(toReview, event.currentTarget)}
          >
            {t('jobs.reviewFirst', { n: toReview.idx + 1 })}
          </button>
        </div>
      ) : j.state === 'blocked' ? (
        <div className="notice warn" ref={reviewNotice} tabIndex={-1}>
          {t('jobs.blockedHint')}
        </div>
      ) : null}
      <JobItemFilter key={location.key} items={items}>
        {(it, parent) => (
          <ItemRow
            key={it.idx}
            jobId={id}
            item={it}
            parent={parent}
            holdState={holdState}
            busy={pending}
            reveal={focusItem === String(it.idx) && (navigation === 'POP' ? 'history' : 'link')}
            popFocus={popFocus}
            onRetry={failed.length > 1 ? (item) => retryItems([item]) : undefined}
            onResolve={openReview}
            onSave={saveResult}
            saving={save.isPending && save.variables.idx === it.idx}
          />
        )}
      </JobItemFilter>
      {reviewSent && sent.length > 0 && (
        <ResendReview
          items={sent}
          busy={pending}
          onCancel={() => setReviewSent(false)}
          onSubmit={(targets) => retryItems(targets, true)}
        />
      )}
      {resolving && (
        <ResultReview
          key={reviewKey + ':' + resolving.recovery}
          item={resolving}
          paused={j.paused}
          busy={pending}
          miss={miss}
          onClose={() => setReview(null)}
          onCloseAutoFocus={() =>
            restoreDialogFocus(review?.opener.isConnected ? review.opener : heading.current)
          }
          onResolve={doResolve}
        />
      )}
    </div>
  );
}
