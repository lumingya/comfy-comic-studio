import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { api, ApiError, data, download, downloadPost, isNetworkError } from '../../api/client';
import { useAlbumTemplates } from '../../api/open';
import { exportCreationKit } from '../../api/creationKits';
import { listEpisodeDirectory } from '../../api/episodeDirectory';
import type { SeriesCard } from '../../api/types';
import { createStatusToast, toast, toastError } from '../../components/toast';
import { TitleInput } from '../../components/TitleInput';
import { Field, Modal, restoreDialogFocus, Select } from '../../components/ui';
import { templateRank } from './templateFile';
import { useSettings } from '../../api/system';
import { QueryError } from '../../app/errors';
import { limitTitle } from '../../app/format';
import {
  AlbumCaptionOptions,
  AlbumImageProfile,
  AlbumOpeningView,
  AlbumSourceDataOption,
} from './ExportOptions';
import type { NativeLayout } from './readingStage';
import {
  deliveryLabel,
  deliveryProfile,
  reusableProfile,
  useReport,
  type Profile,
} from './presentation';
import { exportControls, initialView, readLook, saveLook } from './edition';
import { albumOrigin } from './shelf';

/** Legacy 画册名称 limit (organize.js saveBookNames). */
const MAX_TITLE = 150;

/**
 * Legacy 重命名 / 批量重命名: one field per album, saved together.  Only the names change —
 * images, files and generation jobs stay as they are.
 */
export function RenameBooks(props: {
  books: SeriesCard[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [saved, setSaved] = useState(() => props.books.map((b) => b.title));
  const [names, setNames] = useState(saved);
  const [failedAt, setFailedAt] = useState<number | null>(null);
  const hintPrefix = useId();
  const fields = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const single = props.books.length === 1;
  // Imported names can be longer or contain surrounding spaces. Leave them alone
  // until the user edits that particular book.
  const titles = names.map((name, i) => (name === saved[i] ? name : name.trim()));
  const issues = titles.map((title, i) => {
    if (title === saved[i]) return '';
    if (!title) return t('classic.shelf.renameEmpty');
    const excess = Array.from(title).length - MAX_TITLE;
    return excess > 0 ? t('classic.shelf.renameShorten', { count: excess }) : '';
  });
  const invalid = issues.some(Boolean);
  const save = async () => {
    if (invalid || busy) return;
    setBusy(true);
    setFailedAt(null);
    // Each successful PATCH is already durable, even when a later book fails.
    const confirmed = [...saved];
    let pending = 0;
    try {
      for (const [i, b] of props.books.entries()) {
        const title = titles[i];
        if (title === saved[i]) continue;
        pending = i;
        data(
          await api.PATCH('/api/series/{series_id}', {
            params: { path: { series_id: b.id! } },
            body: { title } as never,
          }),
        );
        confirmed[i] = title;
      }
      const changed = confirmed.filter((title, i) => title !== props.books[i].title).length;
      props.onOpenChange(false);
      if (changed) toast(t('classic.shelf.renamed', { count: changed }));
    } catch (e) {
      setSaved(confirmed);
      setFailedAt(pending);
      fields.current?.querySelectorAll('input')[pending]?.focus();
      toastError(e);
    } finally {
      setBusy(false);
      if (confirmed.some((title, i) => title !== saved[i])) {
        void qc.invalidateQueries({ queryKey: ['series'] });
      }
    }
  };
  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      closeDisabled={busy}
      title={t('classic.shelf.renameTitle')}
      description={t('classic.shelf.renameHelp')}
      footer={
        <>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => props.onOpenChange(false)}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={invalid || busy}
            onClick={() => void save()}
          >
            {busy ? t('common.saving') : t('classic.shelf.renameSave')}
          </button>
        </>
      }
    >
      <div className="book-rename-list" ref={fields}>
        {props.books.map((b, i) => {
          const label = single
            ? t('classic.shelf.renameOne')
            : t('classic.shelf.renameMany', { n: i + 1 });
          const status =
            failedAt === i
              ? t('classic.shelf.renameFailed')
              : saved[i] !== b.title && titles[i] === saved[i]
                ? t('common.saved')
                : '';
          const fieldLabel = [label, albumOrigin(b, t), status].filter(Boolean).join(' · ');
          const hintId = issues[i] ? `${hintPrefix}-${i}` : undefined;
          return (
            <Field
              key={b.id}
              label={fieldLabel}
              hint={hintId ? <span id={hintId}>{issues[i]}</span> : undefined}
            >
              <TitleInput
                value={names[i]}
                limit={Math.max(MAX_TITLE, Array.from(b.title).length)}
                aria-label={fieldLabel}
                aria-describedby={hintId}
                aria-invalid={!!issues[i]}
                autoFocus={i === 0}
                readOnly={busy}
                onChange={(v) => {
                  if (failedAt === i) setFailedAt(null);
                  setNames((all) => all.map((n, j) => (j === i ? v : n)));
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (!e.repeat) void save();
                }}
              />
            </Field>
          );
        })}
      </div>
    </Modal>
  );
}

const lastLook = (seriesId: string | undefined) => {
  const look = seriesId ? readLook(seriesId) : null;
  return look && look !== 'mio-fit' ? look : 'export-monograph';
};

type BatchFormat = 'html' | 'pdf' | 'zip' | 'source' | 'kit';
const BATCH_FORMATS: BatchFormat[] = ['html', 'pdf', 'zip', 'source', 'kit'];
type BookResult = { state: 'done' } | { state: 'failed'; message: string };

// A burst of small local archives can finish before the browser accepts another
// download. Keep short selections immediate and pace longer runs, including retries.
const DOWNLOADS_PER_WINDOW = 8;
const DOWNLOAD_WINDOW_MS = 1200;
const batchResult = createStatusToast();

/** All batch export choices share one entry point and one explicit download action. */
export function ExportBooks(props: {
  books: SeriesCard[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collectionTitle: string;
}) {
  const { t } = useTranslation();
  const templates = useAlbumTemplates();
  const archiveReport = useReport('archive');
  const [format, setFormat] = useState<BatchFormat>('html');
  const seriesId = props.books.length === 1 ? props.books[0].id : undefined;
  const [picked, setTemplateId] = useState(() => lastLook(seriesId));
  const [layout, setLayout] = useState<NativeLayout>('webtoon');
  const [title, setTitle] = useState(() => limitTitle(props.collectionTitle, 120));
  // Legacy: the signature field starts from 设置 → 工作室's default album signature.
  const fallback = useSettings().data?.signature ?? '';
  const [signature, setSignature] = useState<string | null>(null);
  const running = useRef<AbortController | null>(null);
  const recentDownloads = useRef<number[]>([]);
  const [phase, setPhase] = useState<'ready' | 'busy' | 'stopped'>('ready');
  const [saving, setSaving] = useState<string | null>(null);
  const busy = phase === 'busy';
  const stopped = phase === 'stopped';
  const opener = useRef<Element | null>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (busy) stopButton.current?.focus({ preventScroll: true });
  }, [busy]);
  useEffect(() => () => running.current?.abort(), []);
  const stopDownload = () => {
    running.current?.abort();
    running.current = null;
    setSaving(null);
    setPhase('stopped');
  };
  const [includePresets, setIncludePresets] = useState(true);
  const [includeSourceData, setIncludeSourceData] = useState(false);
  const [profile, setProfile] = useState<Profile>('auto');
  useEffect(() => {
    setIncludeSourceData(false);
    setLayout('webtoon');
    setProfile(reusableProfile);
    if (props.open) setTemplateId(lastLook(seriesId));
  }, [props.open, seriesId]);
  const [captionOptions, setCaptionOptions] = useState({
    captions: true,
    deduplicateCaptions: true,
  });
  const [results, setResults] = useState(new Map<string, BookResult>());
  const completed = [...results.values()].filter((item) => item.state === 'done').length;
  const failed = [...results.values()].filter((item) => item.state === 'failed').length;
  const [error, setError] = useState<{ message: string; bookId?: string } | null>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (props.open) batchResult.clear();
  }, [props.open]);
  const failureMessage = (error: unknown) => {
    if (isNetworkError(error)) return t('exportUi.recovery.interrupted');
    if (
      error instanceof ApiError &&
      error.status === 500 &&
      /^(?:HTTP 500|Internal Server Error)?$/i.test(error.message.trim())
    ) {
      return t('exportUi.batchFailed');
    }
    return error instanceof Error ? error.message : String(error);
  };
  const changedBook = useRef<HTMLLIElement>(null);
  const exportList = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    if (!error || !notice.current) return;
    notice.current.focus({ preventScroll: true });
    // Expose both the warning and the affected book above the fixed dialog footer.
    changedBook.current?.scrollIntoView?.({ block: 'nearest' });
    notice.current.scrollIntoView?.({ block: 'start' });
  }, [error]);
  const individual = format === 'source' || format === 'kit';
  useLayoutEffect(() => {
    if (!individual || busy || (!stopped && !failed)) return;
    // Leave the reader's scroll position alone while individual requests finish.
    const firstUnfinished = exportList.current?.querySelector<HTMLLIElement>('li[tabindex]');
    firstUnfinished?.focus({ preventScroll: true });
    firstUnfinished?.scrollIntoView?.({ block: 'start' });
  }, [busy, failed, individual, stopped]);
  const [emptyBooks, setEmptyBooks] = useState(
    () => new Set(props.books.filter((b) => b.episode_count === 0).map((b) => b.id)),
  );
  const skipped = individual ? 0 : emptyBooks.size;
  const included = props.books.length - skipped;
  const actionLabel = () => {
    if (busy) return t('classic.shelf.exporting');
    if (stopped && individual) return t('exportUi.batchContinue', { count: included - completed });
    if (failed) return t('exportUi.retryFailed', { count: failed });
    if (!included) return t('common.refresh');
    const action = skipped ? t('exportUi.batchRemaining', { count: included }) : t('common.export');
    return deliveryLabel(t, action, format, { profile, includeSourceData }, !!edition);
  };
  const list = useMemo(
    () => [...(templates.data ?? [])].sort((a, b) => templateRank(a.id) - templateRank(b.id)),
    [templates.data],
  );
  const portable = format === 'pdf' || format === 'zip';
  // If the saved layout no longer exists, use Monograph for HTML and the episode's artwork otherwise.
  const selected =
    list.find((x) => x.id === picked) ??
    (portable ? undefined : (list.find((x) => x.id === 'export-monograph') ?? list[0]));
  const edition = selected?.edition;
  const controls = exportControls(portable ? undefined : selected);
  const fullPages = portable && !!edition;
  const templateId = portable && !edition ? '' : (selected?.id ?? picked);
  const waitingForTemplate =
    !individual &&
    (portable || picked !== 'export-monograph') &&
    (templates.isFetching || templates.isError);
  const choices = list
    .filter((x) => !portable || x.edition)
    .map((x) => ({ value: x.id, label: x.title }));
  if (portable) choices.unshift({ value: '', label: t('exportUi.canvas.batchOption') });
  const chooseTemplate = (id: string) => {
    const look = id || 'export-monograph';
    setTemplateId(look);
    setLayout('webtoon');
    if (seriesId) saveLook(seriesId, look);
  };
  const numbered = individual && props.books.length > 1;
  const filePrefix = (book: SeriesCard, index: number) => {
    if (!numbered) return '';
    const position = String(index + 1).padStart(
      Math.max(2, String(props.books.length).length),
      '0',
    );
    return [position, albumOrigin(book, t)].filter(Boolean).join(' · ') + ' · ';
  };
  const exportBook = async (book: SeriesCard, index: number, signal: AbortSignal) => {
    const prefix = filePrefix(book, index);
    if (format === 'source') {
      await download(
        `/api/series/${book.id}/bundle`,
        {
          fallback: `${book.title}.mio.zip`,
          prefix,
          mediaType: 'application/zip',
        },
        signal,
      );
      return;
    }
    const episodes = await listEpisodeDirectory(book.id!, signal);
    if (!episodes.length) throw new Error(t('exportUi.noEpisodes'));
    const source = includePresets
      ? data(
          await api.GET('/api/series/{series_id}', {
            params: { path: { series_id: book.id! } },
            signal,
          }),
        )
      : undefined;
    await exportCreationKit(
      {
        series_id: book.id!,
        episode_ids: episodes.map((episode) => episode.id!),
        preset_ids: source?.presets?.map((preset) => preset.id) ?? [],
      },
      signal,
      prefix,
    );
  };
  const run = async () => {
    if (running.current || !props.books.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setPhase('busy');
    setError(null);
    let archive = '';
    try {
      if (individual) {
        const batch = new Map(results);
        const recent = recentDownloads.current;
        for (const [index, book] of props.books.entries()) {
          const id = book.id!;
          if (batch.get(id)?.state === 'done') continue;
          setSaving(id);
          try {
            if (recent.length === DOWNLOADS_PER_WINDOW) {
              const wait = recent[0] + DOWNLOAD_WINDOW_MS - performance.now();
              if (wait > 0) {
                await new Promise((resolve) => setTimeout(resolve, wait));
                if (signal.aborted) return;
              }
            }
            await exportBook(book, index, signal);
            if (signal.aborted) return;
            if (recent.length === DOWNLOADS_PER_WINDOW) recent.shift();
            recent.push(performance.now());
            batch.set(id, { state: 'done' });
          } catch (e) {
            if (signal.aborted) return;
            batch.set(id, {
              state: 'failed',
              message: failureMessage(e),
            });
          }
          setResults(new Map(batch));
        }
        if ([...batch.values()].some((item) => item.state === 'failed')) return;
      } else {
        const pages = await Promise.all(
          props.books.map((book) => listEpisodeDirectory(book.id!, signal)),
        );
        if (signal.aborted) return;
        // When books swap status, review the newly skipped one before any restored book.
        const empty = props.books.filter((_, i) => !pages[i].length);
        const changed =
          empty.find((book) => !emptyBooks.has(book.id)) ??
          props.books.find((book, i) => pages[i].length > 0 && emptyBooks.has(book.id));
        if (changed) {
          setEmptyBooks(new Set(empty.map((b) => b.id)));
          setError({
            bookId: changed.id,
            message: t(
              empty.length === pages.length ? 'classic.shelf.exportEmpty' : 'exportUi.batchChanged',
            ),
          });
          return;
        }
        const episode_ids = pages.flatMap((page) => page.map((episode) => episode.id!));
        if (!episode_ids.length) {
          setError({ message: t('classic.shelf.exportEmpty') });
          return;
        }
        if (episode_ids.length > 50)
          throw new Error(t('exportUi.tooMany', { count: episode_ids.length }));
        const options = {
          episode_ids,
          title: title.trim(),
          image_profile: fullPages ? 'auto' : deliveryProfile(format, profile),
          lettered: true,
          ...(fullPages || format === 'pdf'
            ? {}
            : {
                show_captions: controls.captions && captionOptions.captions,
                deduplicate_captions: captionOptions.deduplicateCaptions,
              }),
          ...(templateId ? { template_id: templateId } : {}),
        };
        const response = await downloadPost(
          format === 'html' ? '/api/export/album' : '/api/export/portable',
          format === 'html'
            ? {
                ...options,
                ...(controls.initial_view ? { initial_view: initialView(layout) } : {}),
                ...(controls.signature ? { signature: (signature ?? fallback).trim() } : {}),
                include_source_data: includeSourceData,
              }
            : { ...options, format },
          {
            fallback: `${title.trim() || props.collectionTitle}.${format}`,
            mediaType:
              format === 'html'
                ? 'text/html'
                : format === 'pdf'
                  ? 'application/pdf'
                  : 'application/zip',
          },
          signal,
        );
        archive = archiveReport(response);
      }
      if (signal.aborted) return;
      const done = t('classic.shelf.exportDone', { count: included });
      // Remove the dialog's toast portal before posting the result to the shelf.
      flushSync(() => props.onOpenChange(false));
      if (archive) batchResult.show(`${done} · ${archive}`, { duration: 7000 });
      else batchResult.show(done);
    } catch (e) {
      if (signal.aborted) return;
      // The focused inline alert stays with the settings until the reader retries.
      setError({ message: failureMessage(e) });
    } finally {
      if (!signal.aborted) {
        running.current = null;
        setSaving(null);
        setPhase('ready');
      }
    }
  };
  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      closeDisabled={busy}
      onOpenAutoFocus={() => {
        opener.current = document.activeElement;
      }}
      onCloseAutoFocus={() => restoreDialogFocus(opener.current)}
      title={t(skipped ? 'exportUi.batchSelected' : 'exportUi.batchTitle', {
        count: props.books.length,
      })}
      description={t(
        numbered
          ? 'exportUi.batchManyFiles'
          : individual
            ? 'exportUi.batchSeparate'
            : edition
              ? 'exportUi.batchCombined'
              : 'exportUi.canvas.batch',
      )}
      footer={
        <>
          {stopped || saving || results.size ? (
            <span role="status" className="small muted" style={{ flexBasis: '100%' }}>
              {stopped ? t('exportUi.downloadStopped') + ' ' : null}
              {individual
                ? t('exportUi.partial', { done: completed, total: props.books.length })
                : null}
            </span>
          ) : null}
          <button
            ref={stopButton}
            type="button"
            className="btn"
            onClick={busy ? stopDownload : () => props.onOpenChange(false)}
          >
            {t(busy ? 'exportUi.stopDownload' : 'common.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !props.books.length || waitingForTemplate}
            onClick={() => void run()}
          >
            {actionLabel()}
          </button>
        </>
      }
    >
      <fieldset
        className="book-export-form"
        disabled={busy}
        onChange={() => {
          if (stopped) setPhase('ready');
          if (results.size) setResults(new Map());
          setError(null);
        }}
        style={{ border: 0, padding: 0, margin: 0 }}
      >
        <Field label={t('exportUi.format')}>
          <Select
            value={format}
            onChange={setFormat}
            options={BATCH_FORMATS.map((value) => ({
              value,
              label: t(
                value === 'zip' && edition ? 'exportUi.edition.zip' : `exportUi.formats.${value}`,
              ),
            }))}
          />
        </Field>
        {!individual && (!portable || choices.length > 1) ? (
          <Field label={t('classic.shelf.exportTemplate')}>
            <Select value={templateId} onChange={chooseTemplate} options={choices} />
          </Field>
        ) : null}
        {!individual && templates.isError ? (
          <QueryError error={templates.error} onRetry={templates.refetch} />
        ) : null}
        {format === 'html' ? (
          <>
            <AlbumSourceDataOption checked={includeSourceData} onChange={setIncludeSourceData} />
            {controls.initial_view ? (
              <AlbumOpeningView layout={layout} onLayout={setLayout} />
            ) : null}
          </>
        ) : null}
        {!individual ? (
          <>
            <Field label={t('classic.shelf.exportName')}>
              <TitleInput value={title} onChange={setTitle} />
            </Field>
            {format === 'html' && controls.signature ? (
              <Field label={t('reader.signature')}>
                <TitleInput value={signature ?? fallback} onChange={setSignature} />
              </Field>
            ) : null}
            {!fullPages ? (
              <AlbumImageProfile format={format} profile={profile} onChange={setProfile} />
            ) : null}
            {format !== 'pdf' && !fullPages && controls.captions ? (
              <AlbumCaptionOptions
                draft={captionOptions}
                onDraft={(patch) => setCaptionOptions((current) => ({ ...current, ...patch }))}
                edition={!!edition}
                lettered
              />
            ) : null}
          </>
        ) : null}
        {format === 'kit' ? (
          <label className="export-check">
            <input
              type="checkbox"
              checked={includePresets}
              onChange={(event) => setIncludePresets(event.target.checked)}
            />
            {t('exportUi.includePresets')}
          </label>
        ) : null}
      </fieldset>
      {error || !included ? (
        <p
          className="notice error"
          role="alert"
          tabIndex={-1}
          ref={notice}
          style={{ overflowWrap: 'anywhere' }}
        >
          {error?.message || t('classic.shelf.exportEmpty')}
        </p>
      ) : null}
      <ul
        className="book-export-list"
        ref={exportList}
        data-numbered={numbered || undefined}
        data-progress={!!saving || results.size > 0 || undefined}
      >
        {props.books.map((b, index) => {
          const result = saving === b.id ? { state: 'saving' as const } : results.get(b.id!);
          const omitted = !individual && emptyBooks.has(b.id);
          return (
            <li
              key={b.id}
              ref={error?.bookId && error.bookId === b.id ? changedBook : undefined}
              data-state={result?.state}
              data-skipped={omitted || undefined}
              tabIndex={
                individual && !busy && (result?.state === 'failed' || (stopped && !result))
                  ? -1
                  : undefined
              }
            >
              <span>
                {[
                  filePrefix(b, index) + b.title,
                  !numbered && albumOrigin(b, t),
                  omitted
                    ? t('exportUi.noChaptersSkipped')
                    : t('classic.shelf.frames', { count: b.panel_count ?? 0 }),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              {result ? <strong>{t(`exportUi.book.${result.state}`)}</strong> : null}
              {result?.state === 'failed' ? <span role="alert">{result.message}</span> : null}
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
