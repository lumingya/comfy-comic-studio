import { Check, RotateCcw, X } from 'lucide-react';
import { memo, useState, type CSSProperties, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { assetUrl } from '../../api/client';
import type { PanelRequest } from '../../api/jobs';
import { useLive } from '../../api/jobs';
import type { Take } from '../../api/types';
import type { TakeAction } from '../../api/series';

function imageRatio(width: number | null, height: number | null) {
  if (!width || !height || width < 0 || height < 0) return;
  const ratio = width / height;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : undefined;
}

export const TakeCard = memo(function TakeCard(props: {
  take: Take;
  checked?: boolean;
  picking?: boolean;
  context?: boolean;
  onAction: (take: Take, action: TakeAction) => void;
  onZoom: (id: string) => void;
  /** Ctrl / Shift click on the image (plain click zooms). */
  onSelect?: (mods: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => void;
  onContextMenu?: (e: MouseEvent) => void;
}) {
  const { t } = useTranslation();
  const take = props.take;
  const [preview, setPreview] = useState<{ assetId: string; ratio: number }>();
  const ratio =
    imageRatio(take.width, take.height) ??
    (preview?.assetId === take.asset_id ? preview.ratio : undefined);
  const oldDraft = take.status !== 'adopted' && take.parameter_snapshot?.previous_draft === true;
  const imageAction = props.picking ? t('board.batch.pick') : t('board.zoom');
  const stage =
    take.stage === 'final' || take.stage === 'shape' ? t(`board.stage.${take.stage}`) : take.stage;
  return (
    <figure
      className={`take ${take.status} ${props.checked ? 'checked' : ''} ${props.context ? 'is-context' : ''}`}
      style={{ '--take-ratio': ratio } as CSSProperties}
      data-selection-id={take.id}
      tabIndex={0}
      aria-selected={props.checked || undefined}
      onContextMenu={props.onContextMenu}
    >
      <button
        className="take-image"
        data-selection-open
        onClick={(e) => {
          if (props.onSelect && (e.ctrlKey || e.metaKey || e.shiftKey)) {
            e.preventDefault();
            props.onSelect({ ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey });
          } else props.onZoom(take.id);
        }}
        aria-label={imageAction}
        aria-pressed={props.picking ? !!props.checked : undefined}
        title={imageAction}
      >
        <img
          key={take.asset_id}
          draggable={false}
          src={assetUrl(take.asset_id, 480)}
          alt=""
          loading="lazy"
          onLoad={
            ratio
              ? undefined
              : ({ currentTarget }) => {
                  const measured = imageRatio(
                    currentTarget.naturalWidth,
                    currentTarget.naturalHeight,
                  );
                  if (measured) setPreview({ assetId: take.asset_id, ratio: measured });
                }
          }
        />
        {props.checked && <Check className="take-check" size={24} aria-hidden />}
      </button>
      <figcaption className="take-actions">
        {take.stage !== 'draft' || oldDraft ? (
          <div className="take-badges">
            {take.stage !== 'draft' ? <span>{stage}</span> : null}
            {oldDraft ? <span className="chip">{t('lettering.oldDraft')}</span> : null}
          </div>
        ) : null}
        {take.status === 'rejected' ? (
          <button className="btn ghost sm" onClick={() => props.onAction(take, 'restore')}>
            <RotateCcw size={13} /> {t('board.restore')}
          </button>
        ) : (
          <>
            <button
              className={`btn sm ${take.status === 'adopted' ? 'is-adopted' : ''}`}
              onClick={() => props.onAction(take, 'adopt')}
              disabled={take.status === 'adopted'}
            >
              <Check size={13} />{' '}
              {take.status === 'adopted' ? t('board.adopted') : t('board.adopt')}
            </button>
            <button
              className="btn ghost sm take-reject"
              aria-label={t('board.reject')}
              title={t('board.reject')}
              onClick={() => props.onAction(take, 'reject')}
            >
              <X size={14} /> {t('board.reject')}
            </button>
          </>
        )}
      </figcaption>
    </figure>
  );
});

/** Placeholder for a queued / running item: live sampler preview + progress when available. */
export function PendingCard({ item }: { item: PanelRequest }) {
  const { t } = useTranslation();
  const key = `${item.jobId}:${item.idx}`;
  const progress = useLive((s) => s.progress[key]);
  const preview = useLive((s) => s.previews[key]);
  return (
    <figure className={`take pending ${item.state}`}>
      <div className="take-image">
        {preview ? <img src={preview} alt="" /> : <span className="spinner" />}
      </div>
      <figcaption className="take-actions small muted">
        <span className="ellipsis grow">
          {t(item.state === 'pending' ? 'jobs.states.queued' : 'jobs.states.running')}
        </span>
        {progress !== undefined ? (
          <span className="mono">{Math.round(progress * 100)}%</span>
        ) : null}
      </figcaption>
      {progress !== undefined ? (
        <div className="progress thin">
          <i style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      ) : null}
    </figure>
  );
}
