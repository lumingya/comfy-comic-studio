import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { assetUrl } from '../../api/client';
import { reviewSubmission } from '../../api/renderReceipts';
import { Icon } from '../../app/icons';
import { Modal } from '../../components/ui';
import { reviewPath } from '../jobs/jobControls';
import { scheduledRetry, waitingForReference } from '../jobs/renderWait';
import type { PageProgress, ProductionEpisode } from './taskProgress';
import type { Task } from './assemblyTasks';

export function AssemblyTaskPages({
  task,
  panels,
  pages,
  openOnFailure,
  rerunning,
  onRerun,
}: {
  task: Task;
  panels: ProductionEpisode['panels'];
  pages: Map<string, PageProgress>;
  openOnFailure: boolean;
  rerunning: boolean;
  onRerun: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { album, episode, adopted } = task;
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [preview, setPreview] = useState<{ asset: string; n: number } | null>(null);
  const pageOf = (id: string): PageProgress => pages.get(id) ?? { state: 'standby' };
  const sceneNumbers = new Map(panels.map((panel, i) => [panel.id, i + 1]));
  const isIssue = (page: PageProgress) =>
    ['failed', 'uncertain', 'canceledSent', 'savePending'].includes(page.state) ||
    (page.state === 'paused' && !!page.error);
  const needsReview = (id: string) => task.pendingPanels?.has(id) || isIssue(pageOf(id));
  const issueCount = panels.filter((p) => needsReview(p.id)).length;
  const canFilter = issueCount > 0 && issueCount < panels.length && panels.length > 4;
  const isBusy = (id: string) =>
    ['running', 'queued', 'paused', 'held', 'uncertain', 'savePending'].includes(pageOf(id).state);
  return (
    <>
      <details className="production-pages" open={openOnFailure ? true : undefined}>
        <summary>{t('ws.queue.pages')}</summary>
        {task.position > 0 ? (
          <p className="production-lane-hint">{t('ws.queue.inLaneHint')}</p>
        ) : null}
        {canFilter ? (
          <label className="production-issues-only">
            <input
              type="checkbox"
              checked={issuesOnly}
              onChange={(event) => setIssuesOnly(event.target.checked)}
            />
            {t('ws.queue.issuesOnly', { count: issueCount })}
          </label>
        ) : null}
        <div className="production-page-list">
          {panels.map((p, i) => {
            const page = pageOf(p.id!);
            const st = page.state;
            const wait =
              st === 'queued'
                ? (waitingForReference(page.waitingFor, sceneNumbers, p.id) ??
                  scheduledRetry(page.retryAfter)?.label ??
                  (page.retryMessage || page.retryAfter ? t('jobs.waitingRetry') : undefined))
                : undefined;
            if (canFilter && issuesOnly && !needsReview(p.id)) return null;
            const pending = task.pendingPanels?.get(p.id);
            const kept = (st === 'failed' || !!pending) && !!page.asset;
            const showStatus = !pending || !['done', 'standby'].includes(st);
            const saveLink =
              st === 'savePending' && page.jobId && page.idx != null
                ? reviewPath(page.jobId, page.idx)
                : null;
            // Legacy canRerun: a scene the engine still owns (running, queued or held) is not rerun.
            const busy = isBusy(p.id!);
            const pendingTail =
              task.pendingPanels?.size &&
              panels.slice(i).some((x) => !x.locked && task.pendingPanels?.has(x.id));
            const tries = p.tries;
            const again = !!page.asset || !!p.has_candidate;
            const tail = panels.slice(i).filter((x) => !x.locked);
            const tailAgain = tail.some((x) => adopted.has(x.id!) || x.has_candidate);
            const tailBusy = tail.some((x) => isBusy(x.id!));
            return (
              <div className={`production-page${needsReview(p.id) ? ' has-issue' : ''}`} key={p.id}>
                <div className="production-page-number">{String(i + 1).padStart(2, '0')}</div>
                {page.asset ? (
                  <button
                    type="button"
                    className="production-page-preview"
                    aria-label={t('ws.queue.previewOf', { n: i + 1 })}
                    title={t('ws.queue.previewOf', { n: i + 1 })}
                    onClick={() => setPreview({ asset: page.asset!, n: i + 1 })}
                  >
                    <img src={assetUrl(page.asset, 160)} alt="" loading="lazy" />
                  </button>
                ) : (
                  <span className="production-page-blank" />
                )}
                <div className="grow production-page-main">
                  <button
                    type="button"
                    className="production-page-body"
                    disabled={st === 'running'}
                    title={st === 'running' ? t('ws.queue.pageBusy') : t('ws.queue.pageEdit')}
                    onClick={() =>
                      navigate(`/workshop/assembly/${episode!.id}/script?panel=${p.id}`)
                    }
                  >
                    <span className="production-page-status">
                      {showStatus ? (
                        <strong className={`page-${st}`}>
                          {wait ??
                            (page.resumable
                              ? t('ws.queue.state.ready')
                              : st === 'standby' && p.has_candidate
                                ? t('composition.takeStatus.candidate')
                                : kept || (!!pending && st === 'failed')
                                  ? t('ws.queue.fail.retainedBadge')
                                  : t(`ws.queue.state.${st}`))}
                        </strong>
                      ) : null}
                      {pending ? (
                        <small className="receipt-badge">{t('ws.queue.receipt.pending')}</small>
                      ) : null}
                      {p.locked ? <small>{t('longform.locked')}</small> : null}
                      {kept ? (
                        <small className="production-kept">{t('ws.queue.keptOriginal')}</small>
                      ) : null}
                      {st !== 'savePending' && tries > 0 && !kept && !pending && (
                        <small>{t('ws.queue.tries', { count: tries })}</small>
                      )}
                    </span>
                    <span className="production-page-excerpt">
                      <b title={p.description || undefined}>
                        {p.description || t('ws.story.frameN', { n: i + 1 })}
                      </b>
                      <span className="production-page-prompt">{p.prompt}</span>
                    </span>
                  </button>
                  {page.error?.message || st === 'failed' ? (
                    <p className="production-error">
                      {page.error?.message || t('ws.queue.fail.noReason')}
                    </p>
                  ) : null}
                  {(st === 'canceledSent' || st === 'failed' || st === 'uncertain') &&
                    page.jobId &&
                    page.idx != null && (
                      <button
                        type="button"
                        className="production-original-job"
                        onClick={() => navigate(reviewPath(page.jobId!, page.idx!))}
                      >
                        <Icon name="list" sm />
                        {t('ws.queue.originalJob')}
                      </button>
                    )}
                </div>
                <div>
                  {pending ? (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => reviewSubmission(pending)}
                    >
                      <Icon name="list" sm />
                      {t('ws.queue.receipt.review')}
                    </button>
                  ) : saveLink ? (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => navigate(saveLink)}
                      aria-label={`${t('ws.story.frameN', { n: i + 1 })} · ${t('ws.queue.saveFrame')}`}
                    >
                      <Icon name="disk" sm />
                      {t('ws.queue.saveFrame')}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={rerunning || busy || p.locked}
                        title={again ? t('ws.queue.rerunHint') : undefined}
                        onClick={() => onRerun([p.id!])}
                      >
                        <Icon name={again ? 'refresh' : 'play'} sm />
                        {st === 'canceledSent'
                          ? t('ws.queue.resendOne')
                          : again
                            ? t('ws.queue.rerunOne')
                            : t('ws.queue.runOne')}
                      </button>
                      {!(canFilter && issuesOnly) && !p.locked && tail.length > 1 ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          disabled={rerunning || tailBusy || !!pendingTail}
                          aria-description={t('ws.queue.tailCount', { count: tail.length })}
                          title={
                            pendingTail
                              ? t('ws.queue.receipt.blockedTail')
                              : tailAgain
                                ? t('ws.queue.rerunHint')
                                : undefined
                          }
                          onClick={() => onRerun(tail.map((x) => x.id!))}
                        >
                          <Icon name="list" sm />
                          {tailAgain ? t('ws.queue.rerunFrom') : t('ws.queue.runFrom')}
                          <span className="production-tail-count" aria-hidden="true">
                            {t('ws.queue.tailCount', { count: tail.length })}
                          </span>
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </details>
      {preview ? (
        <Modal
          open
          size="lg"
          onOpenChange={(open) => !open && setPreview(null)}
          title={`${album.title} · ${t('ws.story.frameN', { n: preview.n })}`}
        >
          <img
            className="production-page-full-image"
            src={assetUrl(preview.asset)}
            alt={t('ws.story.frameN', { n: preview.n })}
          />
        </Modal>
      ) : null}
    </>
  );
}
