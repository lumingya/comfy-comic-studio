import { shortcutBlocked } from '../../app/shortcuts';
import { flushEditors } from '../../app/useAutoDraft';
import { Check, Clock, Maximize2, RotateCcw, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { assetUrl } from '../../api/client';
import {
  isGenerating,
  needsReview,
  usePanelRequests,
  useLive,
  type PanelRequest,
} from '../../api/jobs';
import { QueryError } from '../../app/errors';
import { PanelRequestNotices } from '../jobs/PanelRequestNotices';
import { isWaiting } from '../jobs/renderWait';
import { useTakeAction, type TakeAction } from '../../api/series';
import type { Episode, RenderProfile, Take } from '../../api/types';
import { useRenderRoute } from '../../app/renderRoute';
import { toastError } from '../../components/toast';
import { Modal } from '../../components/ui';
import { CloudRequestDetails, TakeParameterSummary } from '../../components/CloudRequestDetails';

/** One queued / sampling image: the ComfyUI WebSocket preview streams in as it denoises. */
function LiveCard({ item }: { item: PanelRequest }) {
  const { t } = useTranslation();
  const key = `${item.jobId}:${item.idx}`;
  const progress = useLive((s) => s.progress[key]);
  const preview = useLive((s) => s.previews[key]);
  const pct = progress !== undefined ? Math.round(progress * 100) : null;
  const label =
    item.state === 'pending'
      ? t('classic.stage.queued')
      : pct !== null
        ? t('classic.stage.sampling', { pct })
        : t('classic.stage.starting');
  return (
    <figure className={`stage-card live ${item.state}`} aria-busy="true">
      <div className="stage-img">
        {preview ? <img src={preview} alt="" /> : <span className="stage-shimmer" aria-hidden />}
        <span className="stage-scan" aria-hidden />
      </div>
      <figcaption>
        <span className="beacon" aria-hidden />
        <span className="grow ellipsis">{label}</span>
      </figcaption>
      <div className="progress thin">
        <i style={{ width: `${pct ?? 4}%` }} />
      </div>
    </figure>
  );
}

function CandidateCard(props: { take: Take; onZoom: () => void; onAct: (a: TakeAction) => void }) {
  const { t } = useTranslation();
  const take = props.take;
  const adopted = take.status === 'adopted';
  return (
    <figure className={`stage-card ${adopted ? 'adopted' : ''}`}>
      <button className="stage-img" onClick={props.onZoom} aria-label={t('board.zoom')}>
        <img src={assetUrl(take.asset_id, 480)} alt="" loading="lazy" />
        {adopted ? (
          <span className="stage-badge">
            <Check size={11} /> {t('classic.stage.picked')}
          </span>
        ) : take.parameter_snapshot?.previous_draft === true ? (
          <span className="stage-badge">{t('lettering.oldDraft')}</span>
        ) : null}
      </button>
      <figcaption>
        <button
          className={`btn sm ${adopted ? 'is-adopted' : 'pick'}`}
          disabled={adopted}
          onClick={() => props.onAct('adopt')}
        >
          <Check size={13} /> {adopted ? t('classic.stage.picked') : t('classic.stage.pick')}
        </button>
        <span className="grow" />
        <button
          className="btn ghost icon sm"
          title={t('board.zoom')}
          aria-label={t('board.zoom')}
          onClick={props.onZoom}
        >
          <Maximize2 size={13} />
        </button>
        <button
          className="btn ghost icon sm"
          title={t('board.reject')}
          aria-label={t('board.reject')}
          onClick={() => props.onAct('reject')}
        >
          <X size={14} />
        </button>
      </figcaption>
    </figure>
  );
}

/**
 * The classic "draw and pick" stage under the prompt: choose how many, press Generate, watch
 * the samples stream in over WebSocket, click the one you like.  Everything goes through the
 * same job engine as the board (idempotent render jobs, pause / cancel on the Jobs page).
 */
export function GenerateStage(props: {
  episode: Episode;
  panelId: string;
  profileId?: string | null;
  defaultProfileId?: string | null;
  candidates?: number;
  taskProfile?: RenderProfile | null;
  onGenerate: (count: number) => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const route = useRenderRoute(
    props.profileId,
    props.defaultProfileId,
    false,
    true,
    props.taskProfile,
  );
  const count = props.candidates ?? route.profile?.candidates ?? 1;
  const action = useTakeAction(props.episode.id!);
  const [zoomId, setZoomId] = useState<string | null>(null);
  const { byPanel, checking, unavailable } = usePanelRequests(props.episode.id);
  const requests = byPanel[props.panelId] ?? [];
  const live = requests.filter(isGenerating);
  const waiting = requests.some(isWaiting);
  const previews = live.filter((item) => !isWaiting(item));
  const sceneNumbers = useMemo(
    () =>
      new Map(
        [...props.episode.panels].sort((a, b) => a.order - b.order).map((p, i) => [p.id, i + 1]),
      ),
    [props.episode.panels],
  );
  const canceled = requests.some((item) => item.state === 'canceledSent');
  const takes = props.episode.takes
    .filter((tk) => tk.panel_id === props.panelId && !tk.variant_id && tk.status !== 'rejected')
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const shown = takes.slice(0, 12);
  const zoom = takes.find((tk) => tk.id === zoomId) ?? null;
  const zoomAt = zoom ? shown.indexOf(zoom) : -1;

  const act = (take: Take, a: TakeAction) =>
    void flushEditors()
      .then(() => action.mutateAsync({ takeId: take.id, action: a }))
      .catch(toastError);

  // Zoom view: ←/→ browse, A picks, X discards (same keys as the board).
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        shortcutBlocked(e, document.getElementById('stage-zoom')) ||
        e.repeat ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey
      )
        return;
      const k = e.key.toLowerCase();
      if (k === 'arrowright' || k === 'arrowleft') {
        const next = shown[(zoomAt + (k === 'arrowright' ? 1 : -1) + shown.length) % shown.length];
        if (next) setZoomId(next.id);
      } else if (k === 'a' && zoom.status !== 'adopted') act(zoom, 'adopt');
      else if (k === 'x') {
        act(zoom, 'reject');
        setZoomId(null);
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const blocked = ['offline', 'unset', 'missing'].includes(route.state);
  return (
    <section
      className={`stage ${live.length ? 'is-live' : ''}`}
      aria-label={t('classic.stage.title')}
    >
      <header className="stage-head">
        <div className="grow">
          <div className="eyebrow">{t('classic.stage.eyebrow')}</div>
          <h3>{t('classic.stage.title')}</h3>
        </div>
        {!requests.some(needsReview) && (
          <button
            className={`btn primary generate ${live.length ? 'is-live' : ''}`}
            disabled={props.busy || checking || waiting}
            onClick={() => props.onGenerate(count)}
            title={waiting ? undefined : 'Ctrl+Enter'}
          >
            {waiting ? <Clock size={16} /> : <Sparkles size={16} />}
            {waiting
              ? t('classic.stage.queued')
              : canceled
                ? t('ws.queue.resendOne')
                : live.length
                  ? t('classic.stage.generateMore', { count })
                  : t('classic.stage.generate', { count })}
          </button>
        )}
      </header>
      {unavailable && <QueryError error={unavailable.error} onRetry={unavailable.refetch} />}
      <PanelRequestNotices items={requests} sceneNumbers={sceneNumbers} panelId={props.panelId} />

      {blocked ? (
        <div className="notice warn stage-notice">
          {route.detail} <Link to={route.to}>{t('route.configure')}</Link>
        </div>
      ) : (
        <p className="small muted" title={route.detail}>
          {route.summary} · {t(`route.state.${route.state}`)}
        </p>
      )}

      {route.kind === 'cloud' || route.kind === 'hybrid' ? (
        <p className="small muted">{t('cloudRequest.generationHint')}</p>
      ) : null}

      {previews.length || shown.length ? (
        <div className="stage-grid">
          {previews.map((it) => (
            <LiveCard key={`${it.jobId}:${it.idx}`} item={it} />
          ))}
          {shown.map((tk) => (
            <CandidateCard
              key={tk.id}
              take={tk}
              onZoom={() => setZoomId(tk.id)}
              onAct={(a) => act(tk, a)}
            />
          ))}
        </div>
      ) : requests.length || checking ? null : (
        <div className="stage-empty">
          <span className="stage-empty-art" aria-hidden>
            <i />
            <i />
            <i />
          </span>
          <strong>{t('classic.stage.emptyTitle')}</strong>
          <span>{t('classic.stage.emptyBody')}</span>
        </div>
      )}

      <footer className="stage-foot">
        <span className="grow" />
        {takes.length > shown.length ? (
          <span className="muted">
            {t('classic.stage.more', { count: takes.length - shown.length })}
          </span>
        ) : null}
        <Link to={`../board?panel=${props.panelId}`}>{t('classic.stage.toBoard')} →</Link>
      </footer>

      <Modal
        id="stage-zoom"
        open={!!zoom}
        onOpenChange={(o) => !o && setZoomId(null)}
        size="lg"
        title={zoom ? `${zoomAt + 1} / ${shown.length}` : ''}
        description={zoom ? <TakeParameterSummary take={zoom} /> : undefined}
        footer={
          zoom ? (
            <>
              <button
                className="btn ghost danger"
                onClick={() => {
                  act(zoom, 'reject');
                  setZoomId(null);
                }}
              >
                <X size={15} /> {t('board.reject')} <span className="kbd">X</span>
              </button>
              <span className="grow" />
              {zoom.status === 'rejected' ? (
                <button className="btn" onClick={() => act(zoom, 'restore')}>
                  <RotateCcw size={15} /> {t('board.restore')}
                </button>
              ) : null}
              <button
                className="btn primary"
                disabled={zoom.status === 'adopted'}
                onClick={() => act(zoom, 'adopt')}
              >
                <Check size={15} />
                {zoom.status === 'adopted' ? t('classic.stage.picked') : t('classic.stage.pick')}
                {zoom.status === 'adopted' ? null : <span className="kbd">A</span>}
              </button>
            </>
          ) : null
        }
      >
        {zoom ? (
          <>
            <div className="zoom">
              <img src={assetUrl(zoom.asset_id)} alt="" />
            </div>
            <CloudRequestDetails snapshot={zoom.cloud_request} />
          </>
        ) : null}
      </Modal>
    </section>
  );
}
