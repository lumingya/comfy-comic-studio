import { useQueries } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { receiptUncertain as missingReceipt } from '../../api/renderReceipts';
import { sentFrames } from '../../api/production';
import { promptQuery } from '../../api/series';
import { Modal } from '../../components/ui';
import { reviewPath } from '../jobs/jobControls';
import type { TaskReceipt } from './useTaskStarts';

// Bound reads across the entire batch. One source can block several skipped frames.
function useWaitingReferences(report: TaskReceipt[]) {
  const targets: { receipt: TaskReceipt; panel: string }[] = [];
  for (const receipt of report) {
    for (const panel of receipt.skipped.slice(0, 4 - targets.length)) {
      targets.push({ receipt, panel });
    }
    if (targets.length === 4) break;
  }
  const previews = useQueries({
    queries: targets.map(({ receipt, panel }) => ({
      ...promptQuery(receipt.episodeId, panel),
      staleTime: 0,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    })),
  });
  const byEpisode = new Map<string, Map<string, Set<number>>>();
  let explained = 0;
  previews.forEach((preview, index) => {
    // A cached preview can predate an adoption. Only use a fresh, successful read.
    if (!preview.isSuccess || preview.fetchStatus !== 'idle') return;
    const refs = preview.data?.references;
    const { receipt, panel } = targets[index];
    const frame = receipt.frames.get(panel);
    if (!frame || !Array.isArray(refs)) return;
    const sources = byEpisode.get(receipt.episodeId) ?? new Map<string, Set<number>>();
    let waiting = false;
    for (const ref of refs) {
      if (ref?.asset_id !== '' || typeof ref.owner !== 'string' || !ref.owner.startsWith('panel:'))
        continue;
      const id = ref.owner.slice('panel:'.length);
      if (id === panel || !receipt.frames.has(id)) continue;
      sources.set(id, (sources.get(id) ?? new Set<number>()).add(frame));
      waiting = true;
    }
    if (waiting) {
      explained++;
      byEpisode.set(receipt.episodeId, sources);
    }
  });
  return { byEpisode, explained };
}

export function TaskStartReport({
  report,
  onClose,
}: {
  report: TaskReceipt[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queued = report.reduce((sum, result) => sum + result.queued, 0);
  const skipped = report.reduce((sum, result) => sum + result.skipped.length, 0);
  const { byEpisode, explained } = useWaitingReferences(report);
  let unknown = 0;
  let rejected = 0;
  for (const { failure } of report) {
    if (!failure) continue;
    rejected += failure.remaining;
    if (missingReceipt(failure.error)) unknown += failure.batch.length;
    else rejected += failure.batch.length;
  }
  return (
    <Modal
      open
      title={t('ws.queue.fill.title')}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className="production-receipt">
        <div className="production-receipt-summary">
          <strong>{t('ws.queue.fill.queued', { count: queued })}</strong>
          {skipped ? <span>{t('ws.queue.fill.skips', { count: skipped })}</span> : null}
          {rejected ? <span>{t('ws.queue.fill.rejected', { count: rejected })}</span> : null}
          {unknown ? <span>{t('ws.queue.fill.pending', { count: unknown })}</span> : null}
        </div>
        {skipped > explained ? <p>{t('ws.queue.fill.skipHelp')}</p> : null}
        <ul>
          {report.map(({ episodeId, title, frames, queued, skipped, failure }) => {
            const format = (ids: string[]) => sentFrames(ids.map((id) => frames.get(id)!));
            const error = failure?.error;
            const review = error instanceof ApiError ? error.review : undefined;
            const uncertain = missingReceipt(error);
            return (
              <li key={episodeId}>
                <div>
                  <strong>{title}</strong>
                  {queued ? <span>{t('ws.queue.fill.queued', { count: queued })}</span> : null}
                </div>
                {skipped.length ? (
                  <p>{t('ws.queue.fill.skipped', { frames: format(skipped) })}</p>
                ) : null}
                {Array.from(byEpisode.get(episodeId) ?? [], ([id, waiting]) => {
                  const source = frames.get(id)!;
                  return (
                    <div key={id}>
                      <p>
                        {t('ws.queue.fill.waitingFor', {
                          frames: sentFrames([...waiting]),
                          source,
                        })}
                      </p>
                      <Link
                        className="btn sm"
                        to={`/workshop/assembly/${encodeURIComponent(episodeId)}/board?panel=${encodeURIComponent(id)}`}
                      >
                        {t('ws.queue.fill.openSource', { source })}
                      </Link>
                    </div>
                  );
                })}
                {failure ? (
                  <>
                    {review && 'frame_number' in review ? (
                      <>
                        <p className="warn-text">
                          {t(
                            review.state === 'failed'
                              ? 'ws.queue.fill.save'
                              : 'ws.queue.fill.review',
                            { n: review.frame_number },
                          )}
                        </p>
                        <Link className="btn small" to={reviewPath(review.job_id, review.index)}>
                          {t('jobs.openRelated')}
                        </Link>
                      </>
                    ) : (
                      <>
                        <p className="warn-text">
                          {t(uncertain ? 'ws.queue.fill.unknown' : 'ws.queue.fill.refused', {
                            frames: format(failure.batch),
                          })}
                        </p>
                        {error instanceof Error && error.message ? <p>{error.message}</p> : null}
                        {uncertain ? (
                          <Link className="btn small" to="/jobs">
                            {t('ws.queue.fill.check')}
                          </Link>
                        ) : null}
                      </>
                    )}
                    {failure.remaining ? (
                      <p>{t('ws.queue.fill.remaining', { count: failure.remaining })}</p>
                    ) : null}
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </Modal>
  );
}
