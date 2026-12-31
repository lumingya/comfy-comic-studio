import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, isNetworkError, raw } from '../../api/client';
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
import { limitTitle } from '../../app/format';
import { Icon } from '../../app/icons';
import { QueryError } from '../../app/errors';
import { toastError } from '../../components/toast';
import { TitleInput } from '../../components/TitleInput';
import { Field, Select } from '../../components/ui';
import { albumBody, deliveryLabel, deliveryProfile, QUALITIES, useReport } from './presentation';
import { TemplateStudio } from './TemplateStudio';
import { useEpisodeDirectory } from '../../api/episodeDirectory';
import { AlbumExportOptions, PlatformExportOptions } from './ExportOptions';
import { ExportPreviewDialog } from './ExportPreviewDialog';
import { FORMATS, type Format, type PresentationDrawerProps } from './exportTypes';
import './export-drawer.css';
import './export-recovery.css';

// The kit uses selection order. A refreshed directory may no longer contain every checked ID.
function availableKitIds(ids: string[], items: readonly { id: string }[] | undefined) {
  if (!items || !ids.length) return ids;
  const available = new Set(items.map((item) => item.id));
  return ids.filter((id) => available.has(id));
}

interface ExportTicket {
  key: string;
  job?: Job;
  missing?: boolean;
}

interface ExportRequest {
  kind: ExportKind;
  body: object;
  name: string;
}

// Recovery and submission must agree on every option, including consent to attach source data.
function exportRequest(props: PresentationDrawerProps, format: Format): ExportRequest | null {
  const { draft: d, episodeId: ep } = props;
  const name = props.title || 'album';
  if (format === 'source')
    return { kind: 'source', body: { series_id: props.seriesId }, name: `${name}.mio.zip` };
  if (format === 'kit' || !ep) return null;
  const title = limitTitle(props.title, 120);
  const template = props.infos.find((item) => item.id === props.look);
  if (format === 'html')
    return {
      kind: 'album',
      body: {
        ...albumBody(
          {
            episodeId: ep,
            templateId: props.look,
            lettered: props.lettered,
            template,
            layout: props.layout,
          },
          d,
        ),
        title,
        image_profile: d.profile,
      },
      name: `${name}.html`,
    };
  if (format === 'zip' || format === 'pdf')
    return {
      kind: 'portable',
      body: {
        episode_ids: [ep],
        format,
        lettered: template?.edition ? true : props.lettered,
        title,
        ...(template?.edition
          ? { template_id: props.look, image_profile: 'auto' }
          : {
              show_captions: d.captions,
              deduplicate_captions: d.deduplicateCaptions,
              image_profile: deliveryProfile(format, d.profile),
            }),
      },
      name: `${name}.${format}`,
    };
  const slices = format === 'slices';
  const quality = QUALITIES[d.quality];
  return {
    kind: 'strip',
    body: {
      episode_id: ep,
      fmt: format,
      preset: slices ? d.preset : 'webtoon',
      quality: slices || quality ? quality : null,
    },
    name,
  };
}

export function PresentationDrawer(props: PresentationDrawerProps) {
  const { t } = useTranslation();
  const { draft: d } = props;
  const drawer = useRef<HTMLElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  // Ref cleanup runs before removal, while the focused action is still identifiable.
  const temporaryAction = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement === button && drawer.current?.hidden === false)
        primary.current?.focus();
    };
  }, []);
  const scrollBody = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const body = scrollBody.current;
    if (!props.open || !body || typeof ResizeObserver === 'undefined') return;
    // A save notice moves here after the studio restores focus to the drawer.
    // Scroll just this pane, and leave a manually scrolled-away control alone.
    let height = body.clientHeight;
    const observer = new ResizeObserver(() => {
      const previous = height;
      height = body.clientHeight;
      const active = document.activeElement;
      if (height >= previous || !active || !body.contains(active)) return;
      const viewport = body.getBoundingClientRect();
      const control = active.getBoundingClientRect();
      if (control.top >= viewport.top + previous) return;
      const gap = Math.min(4, Math.max(0, (height - control.height) / 2));
      const delta = Math.min(
        control.bottom + gap - viewport.bottom,
        control.top - gap - viewport.top,
      );
      if (delta > 0) body.scrollTop += delta;
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [props.open]);
  const template = props.infos.find((item) => item.id === props.look);
  const edition = template?.edition;
  const [format, setFormat] = useState<Format>('html');
  const formatLabel = (value: Format) =>
    t(value === 'zip' && edition ? 'exportUi.edition.zip' : `exportUi.formats.${value}`);
  const actionLabel = (action: string) => deliveryLabel(t, action, format, d, !!edition);
  const deliveryLayout =
    format === 'html'
      ? (template?.title ?? props.templates.find((item) => item.id === props.look)?.title)
      : (format === 'pdf' || format === 'zip') && edition
        ? template.title
        : undefined;
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [failure, setFailure] = useState<Error | null>(null);
  const [tickets, setTickets] = useState<Record<string, ExportTicket>>({});
  const [canceling, setCanceling] = useState(false);
  const request = exportRequest(props, format);
  const signature = JSON.stringify(request && [request.kind, request.body]);
  const matching = tickets[signature];
  const saveTicket = (ticket: ExportTicket | null) => {
    setTickets((previous) => {
      const next = { ...previous };
      if (ticket) next[signature] = ticket;
      else delete next[signature];
      return next;
    });
  };
  const exportJob = matching?.job;
  const recover = !busy && matching && !matching.missing;
  const ready = exportJob?.state === 'completed';
  const retry = exportJob?.state === 'failed' || exportJob?.state === 'canceled';
  const recoveringLabel = !exportJob ? 'submit' : ready ? 'download' : retry ? 'retry' : 'resume';
  const primaryLabel = recover
    ? `exportUi.recovery.${recoveringLabel}`
    : matching?.missing
      ? 'exportUi.recovery.current'
      : 'common.export';
  const chapterTitle = props.episodes.find((item) => item.id === props.episodeId)?.title;
  const scope =
    format === 'html' && props.lettered && !edition ? 'exportUi.canvas.scope' : 'exportUi.scope';
  const portableHint = props.lettered ? 'exportUi.canvas' : 'exportUi.hints';
  const waiting = useRef<AbortController | null>(null);
  const cancelRequest = useRef<AbortController | null>(null);
  const progress = useLive((state) =>
    exportJob ? state.progress[`${exportJob.id}:0`] : undefined,
  );
  useEffect(() => () => waiting.current?.abort(), []);
  const [studio, setStudio] = useState(false);
  const [trialReading, setTrialReading] = useState(false);
  const [kitTitle, setKitTitle] = useState('');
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
    setKitTitle('');
  }, [props.seriesId]);
  useEffect(() => {
    setTickets({});
  }, [props.seriesId, props.episodeId, props.title]);
  useEffect(() => {
    waiting.current?.abort();
    waiting.current = null;
    setBusy(false);
    setCanceling(false);
    setStatus('');
    setFailure(null);
  }, [props.seriesId, props.episodeId, props.title, signature]);
  useEffect(() => {
    if (!props.open) {
      waiting.current?.abort();
      waiting.current = null;
      setBusy(false);
      setCanceling(false);
      // Reopen on the full template gallery, unless an export can still be resumed.
      if (!matching) {
        setFormat('html');
        setStatus('');
        setFailure(null);
      }
    }
  }, [props.open]);
  const choose = (value: Format) => {
    setFormat(value);
    setStatus('');
    setFailure(null);
  };
  const toggle = (ids: string[], id: string) =>
    ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
  const updateKit = (episodes: string[] | null, presets: string[]) => {
    setEpisodes(episodes);
    setPresets(presets);
    setStatus('');
    setFailure(null);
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
  const primaryDisabled = disabled && !(recover && exportJob);
  const background = async (plan: ExportRequest, fresh: boolean, signal: AbortSignal) => {
    const current: ExportTicket =
      matching && !matching.missing && !fresh ? matching : { key: `export-${crypto.randomUUID()}` };
    saveTicket(current);
    const job = current.job
      ? await continueExport(current.job.id, signal)
      : await submitExport(plan.kind, plan.body, current.key, signal);
    signal.throwIfAborted();
    const remember = (job: Job) => saveTicket({ ...current, job });
    remember(job);
    return waitForExport(job.id, plan.name, remember, signal);
  };
  const cancel = async () => {
    const active = waiting.current;
    if (!exportJob || !active || cancelRequest.current === active) return;
    cancelRequest.current = active;
    setCanceling(true);
    try {
      await raw(`/api/jobs/${exportJob.id}/cancel`, { method: 'POST' });
    } catch (error) {
      if (waiting.current === active) toastError(error);
    } finally {
      if (cancelRequest.current === active) cancelRequest.current = null;
      if (waiting.current === active) setCanceling(false);
    }
  };
  const run = async (fresh = false) => {
    if (waiting.current || (fresh ? disabled : primaryDisabled)) return;
    const controller = new AbortController();
    waiting.current = controller;
    setCanceling(false);
    setBusy(true);
    setStatus('');
    setFailure(null);
    try {
      let result: Response;
      if (format === 'kit') {
        if (kitChanged) updateKit(episodeSelection && selectedEpisodes, selectedPresets);
        result = await exportCreationKit(
          {
            series_id: props.seriesId!,
            episode_ids: selectedEpisodes,
            preset_ids: selectedPresets,
            title: kitTitle.trim() || undefined,
          },
          controller.signal,
        );
      } else {
        if (!request) return;
        result = await background(request, fresh, controller.signal);
      }
      if (!controller.signal.aborted) {
        saveTicket(null);
        setStatus(
          [t(format === 'kit' ? 'exportUi.done' : 'exportUi.started'), report(result)]
            .filter(Boolean)
            .join(' '),
        );
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (
        request &&
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      ) {
        setTickets((old) => {
          // A rejected POST never returned a job. Only a known job or file can be gone.
          const ticket = old[signature];
          const next = { ...old };
          if (!ticket?.job) delete next[signature];
          else if (error.status === 404 && error.kind === 'not_found')
            next[signature] = { ...ticket, missing: true };
          return next;
        });
      }
      setFailure(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (drawer.current && waiting.current === controller) {
        waiting.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <aside
      ref={drawer}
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
      <div className="export-drawer-body" ref={scrollBody}>
        <fieldset disabled={busy}>
          <div className="concept-hint-field">
            <Field label={t('exportUi.format')}>
              <Select
                value={format}
                onChange={choose}
                options={FORMATS.map((value) => ({ value, label: formatLabel(value) }))}
              />
            </Field>
            <ConceptHint concept="editableExport" />
          </div>
          {format === 'source' ? (
            <p className="export-purpose">{t('exportUi.hints.source')}</p>
          ) : (format === 'pdf' || format === 'zip') && !edition ? (
            <p className="export-purpose">{t(`${portableHint}.${format}`)}</p>
          ) : null}
          {format !== 'kit' ? (
            <p className="export-scope">
              {t(format === 'source' ? 'exportUi.wholeWork' : scope)}
              {format !== 'source' && chapterTitle ? <strong>{chapterTitle}</strong> : null}
            </p>
          ) : null}
          <AlbumExportOptions
            {...props}
            format={format}
            onPreview={() => setTrialReading(true)}
            onStudio={() => setStudio(true)}
            onOrderSaved={() => {
              choose(format);
              saveTicket(null);
            }}
          />
          <PlatformExportOptions format={format} draft={d} onDraft={props.onDraft} />
          {format === 'kit' ? (
            <>
              <Field label={t('exportUi.kitName')}>
                <TitleInput value={kitTitle} placeholder={props.title} onChange={setKitTitle} />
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
        {slices && props.sliceHostRef && <div ref={props.sliceHostRef} />}
      </div>
      {props.open ? <div data-notice-slot="" /> : null}
      <footer className="export-drawer-footer">
        {!busy && !recover && !failure && !matching?.missing ? (
          <div className="export-delivery" title={deliveryLayout}>
            <span>{formatLabel(format)}</span>
            {deliveryLayout ? (
              <span className="export-delivery-layout">{deliveryLayout}</span>
            ) : null}
          </div>
        ) : null}
        {busy && exportJob && ['running', 'queued'].includes(exportJob.state) ? (
          <div className="row">
            <span role="status">
              {t(`jobs.states.${exportJob.state}`)}
              {progress !== undefined ? ` · ${Math.round(progress * 100)}%` : ''}
            </span>
            <button
              ref={temporaryAction}
              type="button"
              className="btn"
              aria-disabled={canceling || undefined}
              onClick={() => void cancel()}
            >
              {t('common.cancel')}
            </button>
          </div>
        ) : null}
        {matching?.missing ? (
          <p role="alert" className="export-lost-file">
            {t('exportUi.recovery.missing')}
          </p>
        ) : failure ? (
          <p className="notice error" role="alert">
            {isNetworkError(failure)
              ? t(ready ? 'exportUi.recovery.downloadInterrupted' : 'exportUi.recovery.interrupted')
              : ['canceled', 'blocked', 'paused'].includes(failure.message)
                ? t(`jobs.states.${failure.message}`)
                : failure.message}
          </p>
        ) : null}
        {kitHint || status ? <p role="status">{kitHint || status}</p> : null}
        {recover ? (
          <p className="export-recovery-hint">
            {t(
              !exportJob
                ? 'exportUi.recovery.unknown'
                : ready
                  ? 'exportUi.recovery.saved'
                  : 'exportUi.recovery.frozen',
            )}
          </p>
        ) : null}
        {/* Keep keyboard focus through download and retry. run blocks repeat submissions. */}
        <div className="export-recovery-actions">
          <button
            ref={primary}
            type="button"
            className="btn primary"
            disabled={!busy && primaryDisabled}
            aria-disabled={busy || undefined}
            onClick={() => void run()}
          >
            <Icon name={recover && !ready ? 'refresh' : 'download'} sm />
            {busy
              ? t(ready ? 'exportUi.recovery.downloading' : 'reader.exporting')
              : actionLabel(t(primaryLabel))}
          </button>
          {recover && exportJob ? (
            <button
              ref={temporaryAction}
              type="button"
              className="btn"
              disabled={disabled}
              onClick={() => void run(true)}
            >
              {actionLabel(t('exportUi.recovery.current'))}
            </button>
          ) : null}
        </div>
      </footer>
      {studio ? (
        <TemplateStudio
          templates={props.infos.filter((item) => !item.edition)}
          initialId={props.infos.some((x) => x.id === props.look) ? props.look : props.infos[0].id}
          preview={{
            episodeId: props.episodeId,
            layout: props.layout,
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
          layout={props.layout}
          lettered={props.lettered}
          draft={d}
          title={props.title}
        />
      ) : null}
    </aside>
  );
}
