import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePatchEpisode, usePrompt } from '../../api/series';
import type { Episode, Panel } from '../../api/types';
import type { EpisodeDrafts } from '../../app/episodeDrafts';
import { toastError } from '../../components/toast';
import { Select } from '../../components/ui';
import { changedReferencePanels, drawnLines } from './lettering';
import './lettering.css';

export function LetteringControls({
  episode,
  panel,
  beforeChange,
  onSaving,
  drafts,
  onChange,
}: {
  episode: Episode;
  panel: Panel;
  beforeChange: () => Promise<void>;
  onSaving: (request: Promise<void> | null) => void;
  drafts: EpisodeDrafts;
  onChange: (mode: Panel['lettering_mode']) => void;
}) {
  const { t } = useTranslation();
  const patch = usePatchEpisode(episode.id);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const setEpisodeMode = async (mode: Episode['lettering_mode']) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      await beforeChange();
      const request = drafts
        .write(episode.revision, (revision) =>
          patch.mutateAsync({ lettering_mode: mode, revision }),
        )
        .then(() => {});
      onSaving(request);
      await request;
    } catch (error) {
      toastError(error);
    } finally {
      onSaving(null);
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="lettering-controls">
      <Select
        aria-label={t('lettering.episode')}
        value={episode.lettering_mode}
        disabled={busy}
        onChange={(mode) => void setEpisodeMode(mode)}
        options={(['auto', 'model', 'local'] as const).map((mode) => ({
          value: mode,
          label: t('lettering.episodeChoice', { mode: t(`lettering.${mode}`) }),
        }))}
      />
      <Select
        aria-label={t('lettering.panel')}
        value={panel.lettering_mode ?? 'inherit'}
        disabled={busy}
        onChange={(mode) => onChange(mode === 'inherit' ? null : mode)}
        options={(['inherit', 'model', 'local'] as const).map((mode) => ({
          value: mode,
          label: t('lettering.panelChoice', { mode: t(`lettering.${mode}`) }),
        }))}
      />
    </div>
  );
}

/** Only the open editor needs to compare the image with the latest resolved script. */
export function DrawingChanges({ episode, panelId }: { episode: Episode; panelId: string }) {
  const { t } = useTranslation();
  const { previous, changed } = useMemo(() => {
    const take = episode.takes.find(
      (item) => item.panel_id === panelId && !item.variant_id && item.status === 'adopted',
    );
    return {
      previous: drawnLines(take),
      changed: take ? (changedReferencePanels(episode).get(panelId) ?? []) : [],
    };
  }, [episode, panelId]);
  const preview = usePrompt(episode.id, previous ? panelId : undefined);
  const current = preview.data?.tags.lettering_texts;
  const numbered = changed.filter(Boolean);
  return (
    <>
      {numbered.length ? (
        <div className="notice warn small">
          {t('lettering.referenceChanged', { numbers: numbered.join('、') })}
        </div>
      ) : null}
      {changed.includes(0) ? (
        <div className="notice warn small">{t('lettering.missingReference')}</div>
      ) : null}
      {previous &&
      current &&
      !preview.isError &&
      !preview.isFetching &&
      (previous.length !== current.length || previous.some((line, i) => line !== current[i])) ? (
        <div className="notice warn small">
          {t('lettering.letteringChanged')}
          <dl className="lettering-diff">
            <dt>{t('lettering.drawn')}</dt>
            <dd>{previous.join('\n') || t('lettering.noLines')}</dd>
            <dt>{t('lettering.current')}</dt>
            <dd>{current.join('\n') || t('lettering.noLines')}</dd>
          </dl>
        </div>
      ) : null}
    </>
  );
}
