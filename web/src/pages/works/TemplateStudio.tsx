import { useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isNetworkError, raw } from '../../api/client';
import {
  useAlbumTemplate,
  useDeleteAlbumTemplate,
  useImportAlbumTemplate,
  type AlbumTemplateDoc,
  type AlbumTemplateInfo,
} from '../../api/open';
import { Icon } from '../../app/icons';
import { QueryError } from '../../app/errors';
import { confirm } from '../../components/confirm';
import { dialogDismissal } from '../../components/topLayer';
import { Select } from '../../components/ui';
import { createStatusToast, dismissErrorToast, toastError } from '../../components/toast';
import { TemplateEditorFields } from './TemplateEditorFields';
import { PreviewProblem } from './PreviewProblem';
import { TemplateStudioPreview } from './TemplateStudioPreview';
import { exportControls, initialView } from './edition';
import type { NativeLayout } from './readingStage';
import { newTemplateId, templateCopyTitle } from './templateFile';

const savedTemplate = createStatusToast();

/** `value` after it stopped changing for `ms`; compared by content, so literals don't loop. */
function useDebounced<T>(value: T, ms: number): T {
  const key = JSON.stringify(value);
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(JSON.parse(key) as T), ms);
    return () => clearTimeout(id);
  }, [key, ms]);
  return v;
}

/**
 * 画册导出模板工作室 (legacy template studio, opened by 「自定义」 in the presentation drawer):
 * pick a template, change its look and information or its HTML / CSS source, see a live preview of
 * this album, then save. Built-in templates are never changed: saving one creates your own copy.
 */
export function TemplateStudio(props: {
  templates: AlbumTemplateInfo[];
  initialId: string;
  preview: {
    episodeId: string | undefined;
    layout?: NativeLayout;
    lettered: boolean;
    captions: boolean;
    deduplicateCaptions?: boolean;
  };
  /** A template was saved or deleted: `id` is the one to show next in the reader. */
  onSaved: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(props.initialId);
  /** The edited copy; null = untouched (the stored template is shown). */
  const [edit, setEdit] = useState<AlbumTemplateDoc | null>(null);
  // Keep the exact submitted document visible until the detail refetch catches up.
  const [committed, setCommitted] = useState<AlbumTemplateDoc | null>(null);
  /** A brand-new template that is not in the library yet. */
  const [fresh, setFresh] = useState(false);
  // Keep the successful import's ownership while the parent library query catches up.
  const [savedAsUser, setSavedAsUser] = useState(false);
  const [tab, setTab] = useState<'design' | 'source'>('design');
  const stored = useAlbumTemplate(fresh ? null : selected);
  const save = useImportAlbumTemplate();
  const submitting = useRef(false);
  // A built-in copy may already exist if only the response was lost.
  const retryCopyId = useRef<string | undefined>(undefined);
  const remove = useDeleteAlbumTemplate();
  const info = props.templates.find((x) => x.id === selected);
  const builtin = !fresh && (info ? info.source !== 'user' : !savedAsUser);
  const tpl = edit ?? committed ?? stored.data ?? null;
  const activeId = useRef(selected);
  const activeFresh = useRef(fresh);
  activeId.current = fresh ? (tpl?.id ?? selected) : selected;
  activeFresh.current = fresh;
  const dirty = edit !== null;

  useLayoutEffect(() => {
    if (dirty) savedTemplate.clear();
  }, [dirty]);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal?.();
  }, []);

  const confirmDiscard = (onConfirmAutoFocus?: () => void) =>
    confirm({
      title: t('reader.studio.discardTitle'),
      description: t('reader.studio.discardHelp'),
      confirmLabel: t('reader.studio.discard'),
      danger: true,
      onConfirmAutoFocus,
    });
  const leave = () => !dirty || confirmDiscard();
  const clearSaveProblem = () => {
    retryCopyId.current = undefined;
    if (save.isError) {
      dismissErrorToast(save.error);
      save.reset();
    }
  };
  const finishClose = () => {
    if (!ref.current) return;
    ref.current.close?.();
    props.onClose();
  };
  const close = () => {
    if (submitting.current || save.isPending) return;
    // The confirmation is portalled into this native dialog. Let it release
    // the reader's focus and aria-hidden state before removing its host.
    if (dirty) void confirmDiscard(finishClose);
    else finishClose();
  };
  const pick = async (id: string) => {
    // The unsaved draft is already the active document; it is not a library
    // entry that can be reloaded by id.
    if (fresh && id === tpl?.id) return;
    if (id === selected && !fresh) return;
    if (!(await leave())) return;
    clearSaveProblem();
    setEdit(null);
    setCommitted(null);
    setFresh(false);
    setSavedAsUser(false);
    setSelected(id);
  };
  const copyOf = (
    base: AlbumTemplateDoc,
    title = templateCopyTitle(base.title, t),
    id = newTemplateId(),
  ): AlbumTemplateDoc => ({
    ...base,
    id,
    title,
  });
  const duplicate = async () => {
    if (!tpl || !(await leave())) return;
    clearSaveProblem();
    setEdit(copyOf(tpl));
    setCommitted(null);
    setFresh(true);
  };
  const create = async () => {
    if (!tpl || !(await leave())) return;
    clearSaveProblem();
    setEdit({
      ...copyOf(tpl, t('reader.studio.untitled')),
      description: '',
      author: '',
      version: '',
    });
    setCommitted(null);
    setFresh(true);
  };
  const submit = () => {
    if (!tpl || submitting.current || save.isPending || (!dirty && !builtin)) return;
    dismissErrorToast(save.error);
    // Built-in templates stay as they are: saving one makes your own copy.
    const body = builtin
      ? copyOf(tpl, tpl.title === info?.title ? undefined : tpl.title, retryCopyId.current)
      : tpl;
    submitting.current = true;
    save.mutate(body, {
      onSuccess: (out) => {
        retryCopyId.current = undefined;
        savedTemplate.show(t('reader.studio.saved', { title: out.title }));
        setEdit(null);
        setCommitted(body);
        setFresh(false);
        setSavedAsUser(true);
        setSelected(out.id);
        props.onSaved(out.id);
      },
      onError: (error) => {
        if (!isNetworkError(error)) toastError(error);
        else if (builtin) retryCopyId.current = body.id;
      },
      onSettled: () => {
        submitting.current = false;
      },
    });
  };
  const destroy = async () => {
    if (!info || builtin) return;
    const ok = await confirm({
      title: t('reader.studio.deleteTitle', { title: info.title }),
      description: t('reader.studio.deleteHelp'),
      confirmLabel: t('reader.studio.delete'),
      danger: true,
    });
    if (!ok) return;
    remove.mutate(info.id, {
      onSuccess: () => {
        const next = props.templates.find((x) => x.id !== info.id)?.id ?? 'mio-fit';
        if (activeId.current !== info.id) {
          if (activeFresh.current) {
            // Keep the unsaved draft, but its Revert destination must still exist.
            setSelected((current) => (current === info.id ? next : current));
            props.onSaved(next);
          } else {
            props.onSaved(activeId.current);
          }
          return;
        }
        clearSaveProblem();
        setEdit(null);
        setCommitted(null);
        setSavedAsUser(false);
        setSelected(next);
        props.onSaved(next);
      },
      onError: toastError,
    });
  };
  const exportFile = () => {
    if (!tpl) return;
    const blob = new Blob([JSON.stringify({ name: 'album_template', ...tpl }, null, 2)], {
      type: 'application/json',
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${tpl.id}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  // Live preview of this album with the unsaved draft (the server validates it like an import).
  const body = useDebounced(
    tpl && props.preview.episodeId
      ? {
          episode_ids: [props.preview.episodeId],
          template: tpl,
          ...(tpl.id === props.initialId && exportControls(tpl).initial_view
            ? { initial_view: initialView(props.preview.layout) }
            : {}),
          lettered: props.preview.lettered,
          show_captions: exportControls(tpl).captions && props.preview.captions,
          deduplicate_captions: props.preview.deduplicateCaptions ?? true,
          include_source_data: false,
          image_profile: 'preview',
          max_width: 900,
        }
      : null,
    450,
  );
  const preview = useQuery<string>({
    queryKey: ['album-studio-preview', body],
    enabled: !!body,
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
    placeholderData: (previous) => previous,
    queryFn: async ({ signal }) =>
      (
        await raw('/api/export/album', {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).text(),
  });

  const statusRef = useRef<HTMLSpanElement>(null);
  const unavailable = !!preview.error || preview.isPaused;
  const unconfirmed = isNetworkError(save.error);
  const status = save.isPending
    ? { kind: '', text: t('common.saving') }
    : unavailable || unconfirmed
      ? {
          kind: 'error',
          text:
            unconfirmed && preview.isPaused ? (
              t('reader.studio.saveWhilePaused')
            ) : (
              <>
                {unconfirmed && t('reader.studio.saveUnconfirmed')}
                {unconfirmed && unavailable && <br />}
                {unavailable && <PreviewProblem query={preview} focusTarget={statusRef} />}
              </>
            ),
        }
      : dirty
        ? { kind: '', text: t('reader.studio.unsaved') }
        : { kind: 'ok', text: t('reader.studio.clean') };

  const choices = props.templates.map(({ id, title }) => ({ value: id, label: title }));
  // The draft or a newly saved copy may not be in the library query yet.
  if (tpl && !choices.some(({ value }) => value === tpl.id)) {
    choices.push({ value: tpl.id, label: tpl.title || t('reader.studio.untitled') });
  }

  const listItem = (x: { id: string; title: string; sub: string }, active: boolean) => (
    <button
      key={x.id}
      type="button"
      className={`template-library-item ${active ? 'active' : ''}`}
      aria-pressed={active}
      onClick={() => void pick(x.id)}
    >
      <span className="template-glyph" aria-hidden="true">
        <i />
        <i />
      </span>
      <span>
        <strong>{x.title}</strong>
        <small>{x.sub}</small>
      </span>
    </button>
  );

  return (
    <dialog
      ref={ref}
      className="template-dialog"
      aria-labelledby="template-studio-title"
      {...dialogDismissal(dirty || save.isPending, close)}
    >
      <header className="template-dialog-head">
        <Icon name="book" />
        <div className="grow">
          <h2 id="template-studio-title">{t('reader.studio.title')}</h2>
          <p>{t('reader.studio.lede')}</p>
        </div>
        <button
          type="button"
          className="ibtn"
          title={t('reader.studio.close')}
          aria-label={t('reader.studio.close')}
          disabled={save.isPending}
          onClick={() => void close()}
        >
          <Icon name="close" />
        </button>
      </header>
      <fieldset
        className="template-layout"
        disabled={save.isPending}
        style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
      >
        <aside className="template-library">
          <div className="template-library-label">
            {t('reader.studio.library')} <span className="spacer" />
            {props.templates.length}
          </div>
          <Select
            className="template-library-select"
            aria-label={t('reader.studio.library')}
            value={fresh && tpl ? tpl.id : selected}
            options={choices}
            onChange={(id) => void pick(id)}
          />
          {props.templates.map((x) =>
            listItem(
              {
                id: x.id,
                title: x.title,
                sub: `${x.layout_name} · ${x.source === 'user' ? t('reader.studio.mine') : t('reader.studio.builtin')}`,
              },
              !fresh && x.id === selected,
            ),
          )}
          {fresh && tpl ? (
            <>
              <div className="template-library-label" style={{ paddingTop: 13 }}>
                {t('reader.studio.draft')}
              </div>
              {listItem({ id: tpl.id, title: tpl.title, sub: t('reader.studio.notSaved') }, true)}
            </>
          ) : null}
          <div className="template-library-tools">
            <button
              type="button"
              className="btn small"
              disabled={!tpl}
              onClick={() => void create()}
            >
              <Icon name="plus" sm />
              {t('reader.studio.new')}
            </button>
            <p className="tiny muted" style={{ lineHeight: 1.9, margin: '8px 0 0' }}>
              {t('reader.studio.libraryHelp')}
            </p>
          </div>
        </aside>
        <div className="template-workbench">
          <div className="template-tools">
            {(['design', 'source'] as const).map((x) => (
              <button
                key={x}
                type="button"
                className={`tab ${tab === x ? 'active' : ''}`}
                aria-pressed={tab === x}
                onClick={() => setTab(x)}
              >
                {t(`reader.studio.tab.${x}`)}
              </button>
            ))}
            <div className="template-file-actions">
              <button
                type="button"
                className="ibtn"
                title={t('reader.studio.duplicate')}
                aria-label={t('reader.studio.duplicate')}
                disabled={!tpl}
                onClick={() => void duplicate()}
              >
                <Icon name="copy" />
              </button>
              <button
                type="button"
                className="btn small"
                disabled={!tpl}
                onClick={exportFile}
                title={t('reader.studio.exportFile')}
                aria-label={t('reader.studio.exportFile')}
              >
                <Icon name="download" sm />
                <span>{t('reader.studio.exportFile')}</span>
              </button>
              {!builtin && !fresh ? (
                <button
                  type="button"
                  className="ibtn danger"
                  title={t('reader.studio.delete')}
                  aria-label={t('reader.studio.delete')}
                  disabled={remove.isPending}
                  onClick={() => void destroy()}
                >
                  <Icon name="trash" />
                </button>
              ) : null}
            </div>
          </div>
          <div className="template-editor-grid">
            {stored.error ? (
              <QueryError error={stored.error} onRetry={() => stored.refetch()} />
            ) : null}
            <TemplateEditorFields tpl={tpl} tab={tab} builtin={builtin} onChange={setEdit} />
            <TemplateStudioPreview
              html={preview.data}
              unavailable={unavailable}
              staleNotice={
                preview.isPaused
                  ? t('reader.previewPaused')
                  : preview.isPlaceholderData
                    ? t('reader.templatePreview.updating')
                    : undefined
              }
              title={tpl?.title ?? ''}
              episodeId={props.preview.episodeId}
            />
          </div>
          <div data-notice-slot="" />
          <footer className="template-footer">
            <span
              ref={statusRef}
              tabIndex={-1}
              id="template-save-status"
              className={`validation-result grow ${status.kind}`}
              role={status.kind === 'error' ? 'alert' : 'status'}
            >
              {status.text}
            </span>
            <button
              type="button"
              className="btn small"
              disabled={!dirty}
              onClick={() => {
                clearSaveProblem();
                setEdit(null);
                if (fresh) {
                  setCommitted(null);
                  setFresh(false);
                }
              }}
            >
              <Icon name="refresh" sm />
              {t('reader.studio.revert')}
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={!tpl || save.isPending || (!dirty && !builtin)}
              onClick={submit}
            >
              <Icon name="check" />
              {builtin ? t('reader.studio.saveCopy') : t('reader.studio.save')}
            </button>
          </footer>
        </div>
      </fieldset>
    </dialog>
  );
}
