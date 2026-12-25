import { ArrowUpRight, CircleHelp, Save } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Modal } from '../../components/ui';
import { reviewPath } from '../jobs/jobControls';
import type { ResumeReport } from './shelf';

/** Keep all original job links available together, even for archived albums. */
export function MissingFrameReport({
  report,
  onClose,
}: {
  report: ResumeReport;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { reviews, queued, failures } = report;
  const saves = reviews.filter((r) => r.state === 'savePending').length;
  const checks = reviews.length - saves;
  const first = failures[0];
  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('classic.shelf.resumeResults')}
      description={[
        queued && !first && t('classic.shelf.resumed', { count: queued }),
        saves && t('classic.shelf.resumeSaveCount', { count: saves }),
        checks && t('classic.shelf.resumeCheckCount', { count: checks }),
      ]
        .filter(Boolean)
        .join(' · ')}
    >
      <div className="col shelf-fill-report">
        {first && (
          <div className="notice error" role="alert">
            {t('classic.shelf.resumeFailed', {
              queued,
              count: failures.length,
              title: first.title,
              reason: first.reason,
            })}{' '}
            {first.book.status !== 'archived' && (
              <Link to={'/workshop/assembly?task=' + encodeURIComponent(first.book.id)}>
                {t('classic.shelf.resumeReview')}
              </Link>
            )}
          </div>
        )}
        {saves > 0 && <div className="notice warn">{t('ws.queue.saveHint')}</div>}
        <ul>
          {reviews.map((row) => {
            const save = row.state === 'savePending';
            const episode = t('series.episodeNo', { n: row.chapterNumber });
            const chapter = row.chapter.trim();
            const numbered =
              chapter.startsWith(episode) ||
              /^第\s*[零〇一二三四五六七八九十百千\d]+\s*话/.test(chapter);
            return (
              <li key={reviewPath(row.jobId, row.idx)}>
                {row.interrupted && (
                  <div role="alert" className="warn-text small">
                    {t('classic.shelf.resumeInterrupted')}
                  </div>
                )}
                <Link className="shelf-fill-row" to={reviewPath(row.jobId, row.idx)}>
                  {save ? <Save size={16} aria-hidden /> : <CircleHelp size={16} aria-hidden />}
                  <span>
                    <strong>
                      {t('ws.story.frameN', { n: row.frame })} · {t(`ws.queue.state.${row.state}`)}
                    </strong>
                    <span className="small muted">
                      {[row.title, !numbered && episode, chapter].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  <span className="small">
                    {t(save ? 'ws.queue.saveFrame' : 'jobs.openRelated')}
                    <ArrowUpRight size={14} aria-hidden />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      </div>
    </Modal>
  );
}
