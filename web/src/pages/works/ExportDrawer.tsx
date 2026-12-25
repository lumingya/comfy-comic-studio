import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { raw } from '../../api/client';
import {
  continueExport,
  submitExport,
  waitForExport,
  type ExportKind,
} from '../../api/exportTasks';
import { useLive } from '../../api/jobs';
import type { Job } from '../../api/types';
import { exportCreationKit } from '../../api/creationKits';
import { ConceptHint } from '../../components/ConceptHint';
import { useSeries } from '../../api/series';
import { Icon } from '../../app/icons';
import { QueryError } from '../../app/errors';
import { toastError } from '../../components/toast';
import { Field, Select, TextInput } from '../../components/ui';
import { albumBody, QUALITIES, useReport } from './presentation';
import { TemplateStudio } from './TemplateStudio';
import { useEpisodeDirectory } from '../../api/episodeDirectory';
import { AlbumExportOptions, PlatformExportOptions } from './ExportOptions';
import { ExportPreviewDialog } from './ExportPreviewDialog';
import { FORMATS, type Format, type PresentationDrawerProps } from './exportTypes';
import './export-drawer.css';

// The kit uses selection order. A refreshed directory may no longer contain every checked ID.
function availableKitIds(ids: string[], items: readonly { id: string }[] | undefined) {
  if (!items || !ids.length) return ids;
  const available = new Set(items.map((item) => item.id));
  return ids.filter((id) => available.has(id));
}

export function PresentationDrawer(props: PresentationDrawerProps) {
  const { t } = useTranslation();
  const { draft: d } = props;
  const template = props.infos.find((item) => item.id === props.look);
  const edition = template?.edition;
  const [format, setFormat] = useState<Format>('html');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [failure, setFailure] = useState('');
  const [exportJob, setExportJob] = useState<Job | null>(null);
  const [canceling, setCanceling] = useState(false);
  const ticket = useRef<{ signature: string; key: string; id?: string } | null>(null);
  const waiting = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const progress = useLive((state) =>
    exportJob ? state.progress[`${exportJob.id}:0`] : undefined,
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      waiting.current?.abort();
    };
  }, []);
  const [studio, setStudio] = useState(false);
  const [trialReading, setTrialReading] = useState(false);
  const [kitTitle, setKitTitle] = useState<string | null>(null);
  const [episodeSelection, setEpisodes] = useState<string[] | null>(null);
  const [presetSelection, setPresets] = useState<string[]>([]);
  const source = useSeries(props.open && format === 'kit' ? props.seriesId : undefined);
  const allEpisodes = useEpisodeDirectory(
    props.open && format === 'kit' ? props.seriesId : undefined,
  );
  const requestedEpisodes = episodeSelection ?? (props.episodeId ? [props.episodeId] : []);
  const selectedEpisodes = availableKitIds(requestedEpisodes, allEpisodes.data);
  const selectedPresets = availableKitIds(presetSelection, source.data?.presets);
  const kitReady =
    source.isSuccess && allEpisodes.isSuccess && !source.isFetching && !allEpisodes.isFetching;
  const kitChanged =
    selectedEpisodes.length !== requestedEpisodes.length ||
    selectedPresets.length !== presetSelection.length;
  let kitHint = '';
  if (format === 'kit' && kitReady) {
    if (!allEpisodes.data.length) kitHint = t('exportUi.noEpisodes');
    else if (!selectedEpisodes.length) kitHint = t('exportUi.selectEpisode');
    else if (kitChanged) kitHint = t('exportUi.kitChanged');
  }
  const report = useReport();
  const slices = format === 'slices';
  useEffect(() => {
    props.onPlatform(props.open && slices);
  }, [props.open, slices, props.onPlatform]);
  useEffect(() => {
    setEpisodes(null);
    setPresets([]);
    setKitTitle(null);
    setStatus('');
    setFailure('');
  }, [props.seriesId]);
  useEffect(() => {
    waiting.current?.abort();
    waiting.current = null;
    ticket.current = null;
    setExportJob(null);
    setBusy(false);
    setCanceling(false);
    setStatus('');
    setFailure('');
  }, [props.seriesId, props.episodeId, props.title]);
  useEffect(() => {
    if (!props.open) {
      waiting.current?.abort();
      waiting.current = null;
      setBusy(false);
      setCanceling(false);
      // Reopen on the full template gallery, unless an export can still be resumed.
      if (!ticket.current) {
        setFormat('html');
        setStatus('');
        setFailure('');
      }
    }
  }, [props.open]);
  const choose = (value: Format) => {
    setFormat(value);
    setStatus('');
    setFailure('');
    ticket.current = null;
    setExportJob(null);
  };
  const toggle = (ids: string[], id: string) =>
    ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
  const updateKit = (episodes: string[] | null, presets: string[]) => {
    setEpisodes(episodes);
    setPresets(presets);
    setStatus('');
    setFailure('');
  };
  const disabled =
    busy ||
    ((props.loadingTemplates || !!props.templateError) &&
      ['html', 'pdf', 'zip'].includes(format)) ||
    (format === 'source'
      ? !props.seriesId
      : format === 'kit'
        ? !kitReady || !selectedEpisodes.length
        : !props.episodeId);
  const background = async (kind: ExportKind, body: unknown, name: string, signal: AbortSignal) => {
    const signature = JSON.stringify([kind, body]);
    if (ticket.current?.signature !== signature) {
      ticket.current = { signature, key: `export-${crypto.randomUUID()}` };
      setExportJob(null);
    }
    const current = ticket.current;
    const job = current.id
      ? await continueExport(current.id, signal)
      : await submitExport(kind, body, current.key, signal);
    current.id = job.id;
    signal.throwIfAborted();
    setExportJob(job);
    return waitForExport(job.id, name, setExportJob, signal);
  };
  const cancel = async () => {
    if (!exportJob || canceling) return;
    const currentId = exportJob.id;
    setCanceling(true);
    try {
      await raw(`/api/jobs/${exportJob.id}/cancel`, { method: 'POST' });
    } catch (error) {
      if (ticket.current?.id === currentId) toastError(error);
    } finally {
      if (ticket.current?.id === currentId) setCanceling(false);
    }
  };
  const run = async () => {
    if (disabled || waiting.current) return;
    const controller = new AbortController();
    waiting.current = controller;
    setCanceling(false);
    setBusy(true);
    setStatus('');
    setFailure('');
    try {
      const ep = props.episodeId!;
      const name = props.title || 'album';
      const title = props.title.slice(0, 120);
      let result: Response;
      if (format === 'source')
        result = await background(
          'source',
          { series_id: props.seriesId },
          `${name}.mio.zip`,
          controller.signal,
        );
      else if (format === 'kit') {
        if (kitChanged) updateKit(episodeSelection && selectedEpisodes, selectedPresets);
        result = await exportCreationKit(
          {
            series_id: props.seriesId!,
            episode_ids: selectedEpisodes,
            preset_ids: selectedPresets,
            title: (kitTitle ?? props.title.slice(0, 120)).trim(),
          },
          controller.signal,
        );
      } else if (format === 'html')
        result = await background(
          'album',
          {
            ...albumBody(
              { episodeId: ep, templateId: props.look, lettered: props.lettered, template },
              d,
            ),
            title,
            image_profile: d.profile,
          },
          `${name}.html`,
          controller.signal,
        );
      else if (format === 'zip' || format === 'pdf')
        result = await background(
          'portable',
          {
            episode_ids: [ep],
            format,
            lettered: edition ? true : props.lettered,
            title,
            ...(edition
              ? { template_id: props.look, image_profile: 'auto' }
              : {
                  show_captions: d.captions,
                  deduplicate_captions: d.deduplicateCaptions,
                  image_profile: d.profile,
                }),
          },
          `${name}.${format}`,
          controller.signal,
        );
      else {
        const quality = QUALITIES[d.quality];
        result = await background(
          'strip',
          {
            episode_id: ep,
            fmt: format,
            preset: slices ? d.preset : 'webtoon',
            quality: slices || quality ? quality : null,
          },
          name,
          controller.signal,
        );
      }
      if (!controller.signal.aborted) {
        ticket.current = null;
        setExportJob(null);
        setStatus(
          [t(format === 'kit' ? 'exportUi.done' : 'exportUi.started'), report(result)]
            .filter(Boolean)
            .join(' '),
        );
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      setFailure(
        ['canceled', 'blocked', 'paused'].includes(message) ? t(`jobs.states.${message}`) : message,
      );
    } finally {
      if (mounted.current && waiting.current === controller) {
        waiting.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <aside
      className="presentation-drawer export-drawer"
      id="presentation-drawer"
      hidden={!props.open}
      aria-label={t('reader.drawer')}
    >
      <header>
        <div>
          <h2>{t('exportUi.title')}</h2>
          <p>{props.title}</p>
        </div>
        <button
          type="button"
          className="ibtn"
          aria-label={t('reader.drawerClose')}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <div className="export-drawer-body">
        <fieldset disabled={busy}>
          <div className="concept-hint-field">
            <Field label={t('exportUi.format')}>
              <Select
                value={format}
                onChange={choose}
                options={FORMATS.map((value) => ({
                  value,
                  label: t(
                    value === 'zip' && edition
                      ? 'exportUi.edition.zip'
                      : `exportUi.formats.${value}`,
                  ),
                }))}
              />
            </Field>
            <ConceptHint concept="editableExport" />
          </div>
          {((format === 'pdf' || format === 'zip') && !edition) || format === 'source' ? (
            <p className="export-purpose">{t(`exportUi.hints.${format}`)}</p>
          ) : null}
          {format !== 'kit' ? (
            <p className="export-scope">
              {t(format === 'source' ? 'exportUi.wholeWork' : 'exportUi.scope')}
            </p>
          ) : null}
          <AlbumExportOptions
            {...props}
            onLook={(id) => {
              choose(format);
              props.onLook(id);
            }}
            format={format}
            onPreview={() => setTrialReading(true)}
            onStudio={() => setStudio(true)}
            onOrderSaved={() => choose(format)}
          />
          <PlatformExportOptions format={format} draft={d} onDraft={props.onDraft} />
          {format === 'kit' ? (
            <>
              <Field label={t('exportUi.kitName')}>
                <TextInput
                  value={kitTitle ?? props.title.slice(0, 120)}
                  maxLength={120}
                  onChange={setKitTitle}
                />
              </Field>
              <fieldset className="export-content">
                <legend>{t('exportUi.episodes')}</legend>
                {(allEpisodes.data ?? props.episodes).map((ep) =>
                  ep.id ? (
                    <label className="export-check" key={ep.id}>
                      <input
                        type="checkbox"
                        checked={selectedEpisodes.includes(ep.id)}
                        onChange={() =>
                          updateKit(toggle(selectedEpisodes, ep.id!), selectedPresets)
                        }
                      />
                      {ep.title}
                    </label>
                  ) : null,
                )}
              </fieldset>
              <fieldset className="export-content">
                <legend>{t('exportUi.presets')}</legend>
                {(source.data?.presets ?? []).map((p) => (
                  <label className="export-check" key={p.id}>
                    <input
                      type="checkbox"
                      checked={selectedPresets.includes(p.id)}
                      onChange={() =>
                        updateKit(
                          episodeSelection && selectedEpisodes,
                          toggle(selectedPresets, p.id),
                        )
                      }
                    />
                    {p.title}
                  </label>
                ))}
                {source.data && !source.data.presets.length ? (
                  <p className="help">{t('exportUi.noPresets')}</p>
                ) : null}
              </fieldset>
              {source.isError ? <QueryError error={source.error} onRetry={source.refetch} /> : null}
              {allEpisodes.isError ? (
                <QueryError error={allEpisodes.error} onRetry={allEpisodes.refetch} />
              ) : null}
            </>
          ) : null}
        </fieldset>
      </div>
      <footer className="export-drawer-footer">
        {busy && exportJob ? (
          <div className="row">
            <span role="status">
              {t(`jobs.states.${exportJob.state}`)}
              {progress !== undefined ? ` · ${Math.round(progress * 100)}%` : ''}
            </span>
            <button className="btn" disabled={canceling} onClick={() => void cancel()}>
              {t('common.cancel')}
            </button>
          </div>
        ) : null}
        {failure ? (
          <p className="notice error" role="alert">
            {failure}
          </p>
        ) : null}
        {kitHint || status ? <p role="status">{kitHint || status}</p> : null}
        <button
          type="button"
          className="btn primary"
          disabled={disabled}
          onClick={() => void run()}
        >
          <Icon name="download" sm />
          {busy ? t('reader.exporting') : t('common.export')}
        </button>
      </footer>
      {studio ? (
        <TemplateStudio
          templates={props.infos.filter((item) => !item.edition)}
          initialId={props.infos.some((x) => x.id === props.look) ? props.look : props.infos[0].id}
          preview={{
            episodeId: props.episodeId,
            lettered: props.lettered,
            captions: d.captions,
            deduplicateCaptions: d.deduplicateCaptions,
          }}
          onSaved={props.onLook}
          onClose={() => setStudio(false)}
        />
      ) : null}
      {trialReading && props.open ? (
        <ExportPreviewDialog
          open={trialReading && props.open}
          onClose={() => setTrialReading(false)}
          episodeId={props.episodeId}
          templateId={props.look}
          template={template}
          lettered={props.lettered}
          draft={d}
          title={props.title}
        />
      ) : null}
    </aside>
  );
}
