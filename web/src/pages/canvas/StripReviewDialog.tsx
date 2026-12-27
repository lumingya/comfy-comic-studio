import { useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { Copy } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, assetUrl } from '../../api/client';
import { useSaveStrip } from '../../api/production';
import { acceptDraftSource, readDraftSource } from '../../api/series';
import type { Episode, Series, Strip, Take } from '../../api/types';
import { copyText } from '../../app/clipboard';
import type { DraftSide } from '../../app/draftReview';
import { toast, toastError } from '../../components/toast';
import { Modal } from '../../components/ui';
import { stripBackground } from './backdrop';
import { compareStrip, reviewedStrip, type StripChange, type StripValue } from './stripReview';
import { AUTO_TOP } from './crop';
import '../../app/draft-review.css';
import './strip-review.css';

function label(item: StripChange, t: TFunction) {
  if (item.field === 'panel')
    return item.number ? t('canvas.reviewPanel', { n: item.number }) : t('canvas.crop');
  if (item.field === 'layer') return t('canvas.reviewLayer', { n: item.number });
  return t(item.field === 'text_direction' ? 'canvas.direction' : `canvas.${item.field}`);
}

const coordinates = (values: number[], factor = 1) =>
  values.map((v) => Number((v * factor).toFixed(2))).join(', ');

function display(value: StripValue, t: TFunction, series: Series) {
  if (value === undefined) return t('common.none');
  if (value === 'horizontal' || value === 'vertical') return t(`canvas.directions.${value}`);
  if (typeof value !== 'object') return String(value);
  const box = t('canvas.reviewPosition', { value: coordinates(value.box) });
  if (!('kind' in value))
    return [
      box,
      value.crop
        ? t('canvas.reviewCrop', { value: coordinates(value.crop, 100) })
        : t('canvas.cropReset'),
    ].join('\n');
  return [
    value.source_text ?? value.text,
    [
      t(`script.kinds.${value.kind}`),
      value.vertical && t('canvas.vertical'),
      value.font_size && `${value.font_size}px`,
      value.locked && t('script.lock'),
      value.bridge_to && t('canvas.bridge'),
      value.speaker_id &&
        (series.bible.characters.find((c) => c.id === value.speaker_id)?.name ?? value.speaker_id),
    ]
      .filter(Boolean)
      .join(' · '),
    box,
    value.tail_to && t('canvas.reviewTail', { value: coordinates(value.tail_to) }),
    value.style &&
      [
        value.style.fill,
        value.style.stroke,
        `${value.style.stroke_width}px`,
        `${value.style.rotation}°`,
        t(`sfx.effects.${value.style.effect}`),
        `${t('sfx.spacing')} ${value.style.letter_spacing}`,
      ].join(' · '),
  ]
    .filter(Boolean)
    .join('\n');
}

function ReviewPreview({ item, side }: { item: StripChange; side: DraftSide }) {
  const { t } = useTranslation();
  const value = item[side];
  if (item.field === 'background' && typeof value === 'string')
    return (
      <span
        className="strip-review-color"
        style={{ backgroundColor: stripBackground(value) }}
        aria-hidden
      />
    );
  if (!item.previewAsset || typeof value !== 'object' || 'kind' in value) return null;
  const [x0, y0, x1, y1] = value.box;
  const ratio = (x1 - x0) / (y1 - y0);
  const [left, top, right, bottom] = value.crop ?? [0, 0, 1, 1];
  if (!(ratio > 0 && Number.isFinite(ratio) && right > left && bottom > top)) return null;
  return (
    <span
      className="strip-review-crop"
      style={{ aspectRatio: String(ratio), width: `min(100%, ${Math.min(320, 154 * ratio)}px)` }}
    >
      <img
        src={assetUrl(item.previewAsset, 1200)}
        alt={t('canvas.reviewCropPreview')}
        loading="lazy"
        style={{
          objectFit: value.crop ? 'fill' : 'cover',
          objectPosition: `50% ${AUTO_TOP * 100}%`,
          width: `${100 / (right - left)}%`,
          height: `${100 / (bottom - top)}%`,
          left: `${(-100 * left) / (right - left)}%`,
          top: `${(-100 * top) / (bottom - top)}%`,
        }}
      />
    </span>
  );
}

export function StripReviewDialog(props: {
  episode: Episode;
  series: Series;
  baseTakes: Take[];
  base: Strip;
  revision: number;
  draft: Strip;
  onClose: () => void;
  onResolved: (latest: Episode, saved: Strip, revision: number) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const save = useSaveStrip(props.episode.id);
  const [latest, setLatest] = useState<Episode>();
  const [choices, setChoices] = useState<Record<string, DraftSide>>({});
  const [error, setError] = useState('');
  const [request, setRequest] = useState(0);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const { id, series_id } = props.episode;
  const invalid = t('canvas.reviewUnavailable');

  useEffect(() => {
    const controller = new AbortController();
    setLatest(undefined);
    setChoices({});
    setError('');
    void readDraftSource(id, controller.signal)
      .then((source) => {
        if (controller.signal.aborted) return;
        if (source.id !== id || source.series_id !== series_id || source.revision < props.revision)
          setError(invalid);
        else setLatest(source);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(String(reason.message ?? reason));
      });
    return () => controller.abort();
  }, [id, series_id, props.revision, request, invalid]);

  const changes = useMemo(
    () => latest && compareStrip(props.base, props.draft, latest, props.baseTakes),
    [props.base, props.draft, latest, props.baseTakes],
  );
  const remaining = changes?.filter((c) => c.conflict && !choices[c.key]).length ?? 0;
  const selected = latest && changes && reviewedStrip(latest.strip, changes, choices);
  const reload = () => setRequest((n) => n + 1);
  const apply = async () => {
    if (!latest || !selected || busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      if (!selected.count) {
        const fresh = await readDraftSource(id);
        if (fresh.id !== id || fresh.series_id !== series_id) throw new Error(invalid);
        if (fresh.revision !== latest.revision) return reload();
        acceptDraftSource(qc, fresh);
        props.onResolved(fresh, fresh.strip, fresh.revision);
      } else {
        const stored = await save.mutateAsync({
          strip: selected.strip,
          baseRevision: latest.revision,
        });
        props.onResolved(latest, stored, latest.revision + 1);
        toast(t('draftReview.saved', { n: selected.count }));
      }
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) reload();
      else toastError(reason);
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  return (
    <Modal
      open
      id="draft-review"
      size="lg"
      title={t('draftReview.title')}
      description={t('draftReview.description')}
      closeDisabled={pending}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      footer={
        <>
          {remaining ? (
            <span role="status" className="muted small">
              {t('draftReview.remaining', { n: remaining })}
            </span>
          ) : null}
          <span className="grow" />
          <button className="btn ghost" disabled={pending} onClick={props.onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn primary"
            disabled={!selected || pending}
            onClick={() => void apply()}
          >
            {pending
              ? t('common.saving')
              : selected?.count === 0
                ? t('draftReview.useLatest')
                : t('draftReview.confirm')}
          </button>
        </>
      }
    >
      {error ? (
        <div className="notice error" role="alert">
          {error}
          <button className="btn sm" onClick={reload}>
            {t('common.retry')}
          </button>
        </div>
      ) : !latest || !changes ? (
        <p role="status">{t('common.loading')}</p>
      ) : (
        <>
          {request > 0 ? (
            <p className="notice warn" role="alert">
              {t('draftReview.refreshed')}
            </p>
          ) : null}
          <div className="draft-version muted small">
            {t('draftReview.revisions', { from: props.revision, to: latest.revision })}
          </div>
          {!changes.length ? <p role="status">{t('draftReview.same')}</p> : null}
          {changes.map((item) => {
            const name = label(item, t);
            const picked = choices[item.key] ?? (item.conflict ? undefined : 'mine');
            const layer =
              typeof item.mine === 'object' && 'kind' in item.mine ? item.mine : undefined;
            return (
              <fieldset key={item.key} className="draft-comparison" disabled={pending}>
                <legend>{name}</legend>
                <div className="draft-tools small">
                  <span className="muted">
                    {t(
                      item.missing
                        ? 'canvas.reviewMissing'
                        : item.imageChanged
                          ? 'canvas.reviewImageChanged'
                          : item.conflict
                            ? 'draftReview.choose'
                            : 'draftReview.localOnly',
                    )}
                  </span>
                  {layer ? (
                    <button
                      type="button"
                      className="btn ghost sm"
                      aria-label={t('draftReview.copy', { field: name })}
                      onClick={() =>
                        void copyText(layer.source_text ?? layer.text)
                          .then(() => toast(t('common.copied')))
                          .catch(toastError)
                      }
                    >
                      <Copy size={13} /> {t('common.copy')}
                    </button>
                  ) : null}
                </div>
                <div className="draft-sides">
                  {(['mine', 'latest'] as const).map((side) => {
                    const sideName = t(side === 'mine' ? 'draftReview.mine' : 'draftReview.latest');
                    return (
                      <label key={side} className={picked === side ? 'selected' : ''}>
                        <span>
                          <input
                            type="radio"
                            name={item.key}
                            aria-label={name + ' · ' + sideName}
                            disabled={item.missing && side === 'mine'}
                            checked={picked === side}
                            onChange={() => setChoices((prev) => ({ ...prev, [item.key]: side }))}
                          />
                          {sideName}
                        </span>
                        <ReviewPreview item={item} side={side} />
                        <pre tabIndex={0}>
                          {item[side] === undefined && item.before
                            ? t('canvas.reviewDeleted')
                            : display(item[side], t, props.series)}
                        </pre>
                      </label>
                    );
                  })}
                </div>
                {item.conflict ? (
                  <details>
                    <summary>{t('draftReview.original')}</summary>
                    <pre tabIndex={0}>{display(item.before, t, props.series)}</pre>
                  </details>
                ) : null}
              </fieldset>
            );
          })}
        </>
      )}
    </Modal>
  );
}
