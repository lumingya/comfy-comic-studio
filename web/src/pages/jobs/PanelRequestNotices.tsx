import { ArrowUpRight, CircleAlert, CircleHelp, Clock, Pause, Save } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { isGenerating, type PanelRequest } from '../../api/jobs';
import { reviewPath } from './jobControls';
import { isWaiting, scheduledRetry, waitingForReference } from './renderWait';
import './panel-requests.css';

/** Waiting for a scheduled retry or reference does not produce live preview frames. */
export function PanelRequestNotices({
  items,
  sceneNumbers,
  panelId,
}: {
  items: PanelRequest[];
  sceneNumbers: ReadonlyMap<string, number>;
  panelId: string;
}) {
  const { t } = useTranslation();
  const notices = items.filter((item) => !isGenerating(item) || isWaiting(item));
  if (!notices.length) return null;
  return (
    <div className="panel-requests">
      {notices.map(({ jobId, idx, state, error, retryAfter, waitingFor }) => {
        const saving = state === 'savePending';
        const held = state === 'paused' || state === 'held';
        const waiting = state === 'pending';
        const retry = waiting && scheduledRetry(retryAfter);
        const Icon = waiting
          ? Clock
          : saving
            ? Save
            : held
              ? Pause
              : state === 'failed'
                ? CircleAlert
                : CircleHelp;
        const label = waiting
          ? (waitingForReference(waitingFor, sceneNumbers, panelId) ??
            (retry ? <time dateTime={retry.dateTime}>{retry.label}</time> : t('jobs.waitingRetry')))
          : state === 'canceledSent'
            ? t('jobs.sentCanceled')
            : t(`jobs.states.${state}`);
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
                {label}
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
