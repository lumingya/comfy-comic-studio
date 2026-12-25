import { ArrowUpRight, CircleAlert, CircleHelp, Pause, Save } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { isGenerating, type PanelRequest } from '../../api/jobs';
import { reviewPath } from './jobControls';
import './panel-requests.css';

/** A finished or held request needs a decision, not a live preview spinner. */
export function PanelRequestNotices({ items }: { items: PanelRequest[] }) {
  const { t } = useTranslation();
  const notices = items.filter((item) => !isGenerating(item));
  if (!notices.length) return null;
  return (
    <div className="panel-requests">
      {notices.map(({ jobId, idx, state, error }) => {
        const saving = state === 'savePending';
        const held = state === 'paused' || state === 'held';
        const Icon = saving ? Save : held ? Pause : state === 'failed' ? CircleAlert : CircleHelp;
        const detail =
          error?.kind === 'resolved_failed' ? t('jobs.noOriginalError') : error?.message;
        return (
          <Link
            key={`${jobId}:${idx}`}
            to={reviewPath(jobId, idx)}
            className={`panel-request ${state}`}
          >
            <Icon size={17} aria-hidden />
            <span className="panel-request-content">
              <strong>
                {state === 'canceledSent' ? t('jobs.sentCanceled') : t(`jobs.states.${state}`)}
                {notices.length > 1 && <> · {t('jobs.itemNumber', { n: idx + 1 })}</>}
              </strong>
              {detail && <span>{detail}</span>}
              {saving && <span>{t('ws.queue.saveHint')}</span>}
              {(state === 'uncertain' || state === 'canceledSent') && (
                <span>{t('jobs.sentHint')}</span>
              )}
            </span>
            <span className="panel-request-action">
              {saving
                ? t('ws.queue.openSave')
                : state === 'uncertain'
                  ? t('board.checkResult')
                  : t('jobs.openRelated')}
              <ArrowUpRight size={14} aria-hidden />
            </span>
          </Link>
        );
      })}
    </div>
  );
}
