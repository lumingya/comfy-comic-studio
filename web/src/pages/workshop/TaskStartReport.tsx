import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { sentFrames } from '../../api/production';
import { Modal } from '../../components/ui';
import { reviewPath } from '../jobs/jobControls';
import type { TaskReceipt } from './useTaskStarts';

const missingReceipt = (error: unknown) =>
  !(error instanceof ApiError) || error.status >= 500 || error.status === 408;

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
        {skipped ? <p>{t('ws.queue.fill.skipHelp')}</p> : null}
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
