import { useEffect, useLayoutEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { raw } from '../../api/client';
import type { AlbumPresentation } from '../../api/open';
import { Icon } from '../../app/icons';
import { shortcutBlocked } from '../../app/shortcuts';
import { useWallpaperOcclusion } from '../../app/wallpaperOcclusion';
import { AlbumPreviewFrame } from './AlbumPreviewFrame';
import { PreviewProblem } from './PreviewProblem';
import { albumBody, type ExportDraft } from './presentation';
import type { NativeLayout } from './readingStage';

export function ExportPreviewDialog(props: {
  open: boolean;
  onClose: () => void;
  episodeId: string | undefined;
  templateId: string;
  template?: AlbumPresentation;
  layout?: NativeLayout;
  lettered: boolean;
  draft: ExportDraft;
  title: string;
}) {
  const { t } = useTranslation();
  useWallpaperOcclusion(props.open);
  const ref = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const body = props.episodeId
    ? {
        ...albumBody({ ...props, episodeId: props.episodeId }, props.draft),
        include_source_data: false,
        image_profile: 'preview',
        max_width: 1600,
      }
    : null;
  const preview = useQuery({
    queryKey: ['album-export-trial', body],
    enabled: props.open && !!body,
    retry: false,
    staleTime: 0,
    // A full-screen trial can be tens of megabytes. Reopening always needs a fresh render.
    gcTime: 0,
    refetchOnWindowFocus: false,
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

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (props.open && !dialog.open) {
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement ? active : null;
      if (dialog.showModal) dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    if (!props.open && dialog.open) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
  }, [props.open]);

  useLayoutEffect(() => {
    // Reconnecting can remove a focused retry button without a click.
    if (ref.current?.open && document.activeElement === document.body) {
      stage.current?.focus({ preventScroll: true });
    }
  }, [preview.fetchStatus, preview.error]);

  const close = () => {
    const dialog = ref.current;
    if (!dialog?.open) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    props.onClose();
  };
  const status =
    preview.error || preview.isPaused ? (
      <PreviewProblem query={preview} focusTarget={stage} />
    ) : !body ? (
      t('reader.templatePreview.empty')
    ) : !preview.data ? (
      t('reader.templatePreview.loading')
    ) : preview.isFetching ? (
      t('reader.templatePreview.updating')
    ) : (
      ''
    );

  return (
    <dialog
      ref={ref}
      className="album-preview-dialog"
      aria-labelledby="album-preview-title"
      onKeyDown={(event) => {
        if (
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
          shortcutBlocked(event, event.currentTarget)
        )
          return;
        const child = event.currentTarget.querySelector('iframe')?.contentWindow;
        if (!child) return;
        event.preventDefault();
        child.postMessage(
          { type: 'mio-reader-turn', direction: event.key === 'ArrowRight' ? 1 : -1 },
          '*',
        );
      }}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        close();
      }}
    >
      <header className="album-preview-head">
        <div>
          <p className="eyebrow">{t('reader.templatePreview.eyebrow')}</p>
          <h2 id="album-preview-title">{props.title}</h2>
        </div>
        <button
          type="button"
          className="ibtn"
          aria-label={t('reader.templatePreview.close')}
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </header>
      <div className="album-preview-body" ref={stage} tabIndex={-1}>
        {status ? (
          <p className="album-preview-status" role={preview.error ? 'alert' : 'status'}>
            {status}
          </p>
        ) : null}
        {props.open && props.episodeId && preview.data && !preview.error ? (
          <AlbumPreviewFrame
            kind="trial"
            onEscape={close}
            episodeId={props.episodeId}
            templateId={props.templateId}
            initialView={body?.initial_view}
            title={t('reader.templatePreview.frameTitle')}
            srcDoc={preview.data}
          />
        ) : null}
      </div>
    </dialog>
  );
}
