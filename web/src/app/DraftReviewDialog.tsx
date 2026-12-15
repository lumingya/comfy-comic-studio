import { useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { Copy } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../api/client';
import { acceptDraftSource, readDraftSource, resolveDraft } from '../api/series';
import type { Dialogue, Episode, PanelOverrides } from '../api/types';
import { toast, toastError } from '../components/toast';
import { Modal } from '../components/ui';
import { copyText } from './clipboard';
import { compareDraft, reviewedPatch, type DraftSide, type DraftFields } from './draftReview';
import './draft-review.css';

const labels: Record<string, string> = {
  title: 'common.title',
  synopsis: 'episode.synopsis',
  base_prompt: 'ws.story.base',
  'panel.description': 'scriptFind.description',
  'panel.dialogues': 'scriptFind.dialogue',
  'panel.characters': 'script.cast',
  'panel.location_id': 'script.location',
  'panel.time': 'script.sources.time',
  'panel.tags': 'common.tags',
  'panel.lighting': 'draftReview.lighting',
  'panel.props': 'draftReview.props',
  'panel.shot': 'script.shot',
  'panel.angle': 'script.angle',
  'panel.lettering_mode': 'lettering.panel',
  'panel.aspect_ratio': 'script.ratio',
  'panel.gap_after': 'script.gapAfter',
  'panel.width_mode': 'script.widthMode',
  'panel.inset_align': 'script.insetAlign',
  'panel.inset_scale': 'script.insetScale',
  'panel.transition_background': 'script.transition',
  'panel.locked': 'history.lock',
  'panel.reference_mode': 'history.references',
  'panel.references': 'draftReview.references',
  'panel.controls': 'composition.controls',
  'panel.regional': 'draftReview.regional',
  'panel.preset_values': 'history.presets',
  'overrides.raw_prompt': 'scriptFind.positive',
  'overrides.raw_negative': 'scriptFind.negative',
  'overrides.append_prompt': 'script.appendPrompt',
  'overrides.negative_prompt': 'script.negativePrompt',
  'overrides.seed': 'script.seed',
  'overrides.width': 'render.width',
  'overrides.height': 'render.height',
  'overrides.values': 'history.settings',
  'overrides.profile_id': 'render.profile',
  'overrides.slot_overrides': 'history.workflow',
  'overrides.node_overrides': 'script.nodeOverrides',
  promptMode: 'classic.editor.promptMode',
};

function display(key: string, value: unknown, t: TFunction): string {
  if (value === null || value === undefined) return t('common.none');
  if (value === '') return t('draftReview.blank');
  if (key === 'promptMode') {
    const p = value as PanelOverrides;
    const raw = p.raw_prompt != null;
    const lines = [
      t(raw ? 'classic.editor.modeRaw' : 'classic.editor.modeAppend'),
      t('scriptFind.positive') + ' · ' + display('', raw ? p.raw_prompt : p.append_prompt, t),
      t('scriptFind.negative') + ' · ' + display('', raw ? p.raw_negative : p.negative_prompt, t),
    ];
    const other = raw ? p.negative_prompt : p.raw_negative;
    if (raw && p.append_prompt)
      lines.push(t('classic.editor.modeAppend') + ' · ' + p.append_prompt);
    if (other) lines.push(t('draftReview.otherNegative') + ' · ' + other);
    return lines.join('\n');
  }
  if (key === 'panel.dialogues') {
    const lines = value as Dialogue[];
    return (
      lines
        .map((line, index) =>
          [
            String(index + 1),
            t(`script.kinds.${line.kind}`),
            line.speaker_id,
            line.bridge ? t('script.bridge') : '',
            display('', line.text, t),
          ]
            .filter(Boolean)
            .join(' · '),
        )
        .join('\n') || t('common.none')
    );
  }
  if (key === 'panel.shot') return t(`script.shots.${value}`);
  if (key === 'panel.angle') return t(`script.angles.${value}`);
  if (key === 'panel.time') return t(`script.times.${value}`);
  if (key === 'panel.width_mode') return t(`script.widths.${value}`);
  if (key === 'panel.inset_align') return t(`script.align.${value}`);
  if (typeof value === 'boolean') return t(value ? 'draftReview.on' : 'draftReview.off');
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

export function DraftReviewDialog({
  base,
  fields,
  onClose,
}: {
  base: Episode;
  fields: DraftFields;
  onClose: (saved?: Episode) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [latest, setLatest] = useState<Episode>();
  const [choices, setChoices] = useState<Record<string, DraftSide>>({});
  const [error, setError] = useState('');
  const [request, setRequest] = useState(0);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setLatest(undefined);
    setChoices({});
    setError('');
    void readDraftSource(base.id, controller.signal)
      .then((saved) => {
        if (!controller.signal.aborted) setLatest(saved);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(String(reason.message ?? reason));
      });
    return () => controller.abort();
  }, [base.id, request]);
  const review = useMemo(
    () => latest && compareDraft(base, fields, latest),
    [base, fields, latest],
  );
  const selection = latest && review && reviewedPatch(latest.revision, review.options, choices);
  const reload = () => setRequest((n) => n + 1);
  const save = async () => {
    if (!latest || !selection || lock.current) return;
    lock.current = true;
    setPending(true);
    try {
      if (!selection.count) {
        const confirmed = await readDraftSource(base.id);
        if (confirmed.revision !== latest.revision) {
          reload();
          return;
        }
        acceptDraftSource(qc, confirmed);
        onClose(confirmed);
      } else {
        const saved = await resolveDraft(qc, base.id, selection.body);
        onClose(saved);
        toast(t('draftReview.saved', { n: selection.count }));
      }
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) reload();
      else toastError(reason);
    } finally {
      lock.current = false;
      setPending(false);
    }
  };
  const remaining =
    review?.options.filter((item) => item.conflict && !choices[item.key]).length ?? 0;
  return (
    <Modal
      open
      id="draft-review"
      size="lg"
      title={t('draftReview.title')}
      description={t('draftReview.description')}
      closeDisabled={pending}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          {remaining ? (
            <span role="status" className="muted small">
              {t('draftReview.remaining', { n: remaining })}
            </span>
          ) : null}
          <span className="grow" />
          <button className="btn ghost" disabled={pending} onClick={() => onClose()}>
            {t('common.cancel')}
          </button>
          <button
            className="btn primary"
            disabled={!selection || pending}
            onClick={() => void save()}
          >
            {pending
              ? t('common.saving')
              : selection?.count === 0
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
      ) : !review || !latest ? (
        <p role="status">{t('common.loading')}</p>
      ) : (
        <>
          {request > 0 ? (
            <p role="alert" className="notice warn">
              {t('draftReview.refreshed')}
            </p>
          ) : null}
          <div className="draft-version muted small">
            <span>{t('draftReview.revisions', { from: base.revision, to: latest.revision })}</span>
            {review.order !== null ? (
              <span>{t('script.panelNo', { n: review.order + 1 })}</span>
            ) : null}
          </div>
          {review.deleted ? (
            <p className="notice warn">{t('draftReview.deleted')}</p>
          ) : review.moved ? (
            <p className="notice warn">{t('draftReview.reordered')}</p>
          ) : null}
          {!review.options.length ? <p role="status">{t('draftReview.same')}</p> : null}
          {review.options.map((item) => {
            const selected = choices[item.key] ?? (item.conflict ? undefined : 'mine');
            const name = labels[item.key] ? t(labels[item.key]) : item.key.split('.').at(-1)!;
            return (
              <fieldset key={item.key} disabled={pending} className="draft-comparison">
                <legend>{name}</legend>
                <div className="draft-tools small">
                  <span className="muted">
                    {t(item.conflict ? 'draftReview.choose' : 'draftReview.localOnly')}
                  </span>
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-label={t('draftReview.copy', { field: name })}
                    onClick={() =>
                      void copyText(
                        typeof item.mine === 'string'
                          ? item.mine
                          : JSON.stringify(item.mine, null, 2),
                      )
                        .then(() => toast(t('common.copied')))
                        .catch(toastError)
                    }
                  >
                    <Copy size={13} /> {t('common.copy')}
                  </button>
                </div>
                <div className="draft-sides">
                  {(['mine', 'latest'] as const).map((side) => {
                    const label =
                      item.missing && side === 'latest'
                        ? t('draftReview.drop')
                        : t(side === 'mine' ? 'draftReview.mine' : 'draftReview.latest');
                    return (
                      <label key={side} className={selected === side ? 'selected' : ''}>
                        <span>
                          <input
                            type="radio"
                            name={item.key}
                            disabled={item.missing && side === 'mine'}
                            checked={selected === side}
                            aria-label={name + ' · ' + label}
                            onChange={() => setChoices((prev) => ({ ...prev, [item.key]: side }))}
                          />
                          {label}
                        </span>
                        <pre tabIndex={0}>
                          {item.missing && side === 'latest'
                            ? t('draftReview.noPanel')
                            : display(item.key, item[side], t)}
                        </pre>
                      </label>
                    );
                  })}
                </div>
                {item.conflict && !item.missing ? (
                  <details>
                    <summary>{t('draftReview.original')}</summary>
                    <pre tabIndex={0}>{display(item.key, item.before, t)}</pre>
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
