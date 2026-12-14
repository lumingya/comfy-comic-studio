import { useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  ANGLES,
  SHOTS,
  TIMES,
  type Episode,
  type Panel,
  type PanelPromptEdit,
  type Series,
} from '../../api/types';
import { ApiError } from '../../api/client';
import { episodeQuery, useBatchPatchPanels } from '../../api/series';
import { QueryError } from '../../app/errors';
import { toast } from '../../components/toast';
import { Modal, Select, TextArea } from '../../components/ui';
import { authoredPrompt } from './authoredPrompt';
import { RATIOS, WIDTHS } from './options';

interface Draft {
  shot?: Panel['shot'];
  angle?: Panel['angle'];
  location_id?: string | null;
  time?: Panel['time'];
  aspect_ratio?: string;
  width_mode?: Panel['width_mode'];
  locked?: boolean;
  positive?: string;
  negative?: string;
}

interface BatchBody {
  changes: Record<string, unknown>;
  promptEdit?: PanelPromptEdit;
}

type Mode = 'append' | 'replace' | 'clear';
const directions = ['positive', 'negative'] as const;

function batchChanges(draft: Draft, mode: Mode): BatchBody {
  const { positive, negative, ...changes } = draft;
  if (positive === undefined && negative === undefined) return { changes };
  const promptEdit: PanelPromptEdit = { mode: mode === 'append' ? 'append' : 'replace' };
  for (const key of directions) {
    const value = draft[key];
    if (value !== undefined)
      promptEdit[key] = mode === 'clear' ? '' : mode === 'append' ? value.trim() : value;
  }
  return { changes, promptEdit };
}

function PromptChanges({ edit, panels }: { edit: PanelPromptEdit; panels: Panel[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <details className="batch-prompt-preview" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t('batch.previewPrompts', { count: panels.length })}</summary>
      {open && (
        <ol>
          {panels.map((panel) => {
            const old = authoredPrompt(panel.overrides);
            return (
              <li key={panel.id}>
                <strong>{t('batch.previewPanel', { n: panel.order + 1 })}</strong>
                <span className="small muted">
                  {t(old.raw ? 'classic.editor.modeRaw' : 'classic.editor.modeAppend')}
                </span>
                {directions.map((key) => {
                  const value = edit[key];
                  if (value == null) return null;
                  const next =
                    edit.mode === 'append' ? [old[key], value].filter(Boolean).join(', ') : value;
                  return (
                    <div key={key}>
                      <div className="small soft">
                        {t(key === 'positive' ? 'script.appendPrompt' : 'script.negativePrompt')}
                      </div>
                      <dl className="batch-prompt-pair">
                        <dt>{t('batch.before')}</dt>
                        <dd dir="auto">{old[key] || t('common.none')}</dd>
                        <dt>{t('batch.after')}</dt>
                        <dd dir="auto">{next || t('common.none')}</dd>
                      </dl>
                    </div>
                  );
                })}
              </li>
            );
          })}
        </ol>
      )}
    </details>
  );
}

function Row(props: {
  label: string;
  on: boolean;
  onToggle: (on: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className={`batch-row ${props.on ? 'on' : ''}`}>
      <label className="batch-label">
        <input
          type="checkbox"
          checked={props.on}
          onChange={(e) => props.onToggle(e.target.checked)}
        />
        {props.label}
      </label>
      <span className="batch-control">{props.children}</span>
    </div>
  );
}

/**
 * Same edit for every selected panel.  Each field has a "change this" tick so a batch can set
 * the time of day without touching anything else; the prompt can replace or append.
 */
export function BatchEditDialog(props: {
  onClose: () => void;
  initial: Episode;
  ids: string[];
  series: Series;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [snapshot, setSnapshot] = useState(props.initial);
  const patch = useBatchPatchPanels(snapshot.id);
  const [error, setError] = useState<unknown>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const selected = new Set(props.ids);
  const panels = snapshot.panels
    .filter((p) => selected.has(p.id))
    .sort((a, b) => a.order - b.order);
  const count = selected.size;
  const incomplete = panels.length !== count || count === 0;
  const [draft, setDraft] = useState<Draft>({});
  const [promptMode, setPromptMode] = useState<Mode>('append');
  const on = (k: keyof Draft) => draft[k] !== undefined;
  const setOn = (k: keyof Draft, value: Draft[keyof Draft]) => (checked: boolean) =>
    setDraft((d) => {
      const next = { ...d };
      if (checked) (next as Record<string, unknown>)[k] = value;
      else delete next[k];
      return next;
    });
  const set = (changes: Draft) => setDraft((d) => ({ ...d, ...changes }));
  const touched = Object.keys(draft).length > 0;
  const body = batchChanges(draft, promptMode);
  const clear = !!body.promptEdit && promptMode === 'clear';
  const blank = !clear && directions.some((key) => on(key) && !draft[key]?.trim());
  const canApply = touched && !blank && !busy && !incomplete && !stale;

  const run = async (refresh: boolean) => {
    if (lock.current || (!refresh && !canApply)) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      if (refresh) {
        const next = await qc.fetchQuery({ ...episodeQuery(snapshot.id), staleTime: 0 });
        setSnapshot(next);
        setStale(false);
      } else {
        await patch.mutateAsync({
          panelIds: panels.map((p) => p.id),
          revision: snapshot.revision,
          ...body,
        });
        toast(t('batch.applied', { count }));
        props.onClose();
      }
    } catch (failure) {
      if (!refresh && failure instanceof ApiError && failure.status === 409) setStale(true);
      else setError(failure);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const locations = [
    { value: '', label: t('common.none') },
    ...props.series.bible.locations.map((l) => ({ value: l.id!, label: l.name })),
  ];
  const enumSelect = <T extends string>(
    key: 'time' | 'shot' | 'angle' | 'width_mode',
    values: T[],
    labelOf: (v: T) => string,
    current: T | undefined,
  ) => (
    <Select
      aria-label={t(
        key === 'time' ? 'bible.time' : key === 'width_mode' ? 'script.widthMode' : `script.${key}`,
      )}
      disabled={!on(key)}
      value={(current ?? values[0]) || 'unset'}
      onChange={(v) => set({ [key]: v === 'unset' ? '' : v } as Draft)}
      options={values.map((v) => ({ value: v || 'unset', label: labelOf(v) }))}
    />
  );

  return (
    <Modal
      open
      closeDisabled={busy}
      onOpenChange={(open) => !open && props.onClose()}
      title={t('batch.title', { count })}
      description={t('batch.hint')}
      footer={
        <>
          <button className="btn ghost" disabled={busy} onClick={props.onClose}>
            {t('common.cancel')}
          </button>
          {stale ? (
            <button className="btn" disabled={busy} onClick={() => void run(true)}>
              {t('recovery.refresh')}
            </button>
          ) : (
            <button
              className={clear ? 'btn danger' : 'btn primary'}
              disabled={!canApply}
              onClick={() => void run(false)}
            >
              {t(clear ? 'batch.applyClear' : 'batch.apply', { count })}
            </button>
          )}
        </>
      }
    >
      {error ? <QueryError error={error} /> : null}
      {incomplete || stale ? (
        <p role="alert" className="notice warn">
          {t(incomplete ? 'batch.reviewMissing' : 'batch.reviewChanged')}
        </p>
      ) : null}
      <fieldset className="col batch-form" disabled={busy}>
        <div className="batch-mode">
          <span>{t('batch.promptAction')}</span>
          <div className="segmented" role="group" aria-label={t('batch.promptAction')}>
            {(['append', 'replace', 'clear'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={promptMode === mode}
                className={promptMode === mode ? 'active' : ''}
                onClick={() => setPromptMode(mode)}
              >
                {t(`batch.${mode}Mode`)}
              </button>
            ))}
          </div>
        </div>
        {directions.map((key) => {
          const label = t(key === 'positive' ? 'script.appendPrompt' : 'script.negativePrompt');
          return (
            <Row key={key} label={label} on={on(key)} onToggle={setOn(key, '')}>
              {promptMode === 'clear' ? (
                <span className="small">{t(on(key) ? 'batch.willClear' : 'batch.unchanged')}</span>
              ) : (
                <TextArea
                  mono
                  aria-label={label}
                  rows={2}
                  disabled={!on(key)}
                  placeholder={t(
                    promptMode === 'append' ? 'batch.appendHint' : 'batch.replaceHint',
                  )}
                  value={draft[key] ?? ''}
                  onChange={(value) => set({ [key]: value })}
                />
              )}
            </Row>
          );
        })}
        {body.promptEdit && !blank && !incomplete ? (
          <PromptChanges edit={body.promptEdit} panels={panels} />
        ) : null}
        <Row label={t('script.shot')} on={on('shot')} onToggle={setOn('shot', '')}>
          {enumSelect('shot', SHOTS, (v) => t(`script.shots.${v || 'unset'}`), draft.shot)}
        </Row>
        <Row label={t('script.angle')} on={on('angle')} onToggle={setOn('angle', '')}>
          {enumSelect('angle', ANGLES, (v) => t(`script.angles.${v || 'unset'}`), draft.angle)}
        </Row>
        <Row
          label={t('script.location')}
          on={on('location_id')}
          onToggle={setOn('location_id', null)}
        >
          <Select
            aria-label={t('script.location')}
            disabled={!on('location_id')}
            value={draft.location_id ?? ''}
            onChange={(v) => set({ location_id: v || null })}
            options={locations}
          />
        </Row>
        <Row label={t('bible.time')} on={on('time')} onToggle={setOn('time', '')}>
          {enumSelect('time', TIMES, (v) => t(`script.times.${v || 'unset'}`), draft.time)}
        </Row>
        <Row
          label={t('script.ratio')}
          on={on('aspect_ratio')}
          onToggle={setOn('aspect_ratio', RATIOS[0])}
        >
          <Select
            aria-label={t('script.ratio')}
            disabled={!on('aspect_ratio')}
            value={draft.aspect_ratio ?? RATIOS[0]}
            onChange={(aspect_ratio) => set({ aspect_ratio })}
            options={RATIOS.map((r) => ({ value: r, label: r }))}
          />
        </Row>
        <Row
          label={t('script.widthMode')}
          on={on('width_mode')}
          onToggle={setOn('width_mode', 'full')}
        >
          {enumSelect('width_mode', WIDTHS, (v) => t(`script.widths.${v}`), draft.width_mode)}
        </Row>
        <Row label={t('script.locked')} on={on('locked')} onToggle={setOn('locked', true)}>
          <Select
            aria-label={t('script.locked')}
            disabled={!on('locked')}
            value={draft.locked === false ? 'no' : 'yes'}
            onChange={(v) => set({ locked: v === 'yes' })}
            options={[
              { value: 'yes', label: t('script.lock') },
              { value: 'no', label: t('script.unlock') },
            ]}
          />
        </Row>
      </fieldset>
    </Modal>
  );
}
