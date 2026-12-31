import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../app/icons';
import { useWallpaperOcclusion } from '../../app/wallpaperOcclusion';
import { ownCancel } from '../../components/topLayer';
import { PreviewProblem, type PreviewQuery } from './PreviewProblem';
import { usePreviewRevision } from './usePreviewRevision';
import { useTrialEscape } from './useTrialEscape';

export function TemplateStudioPreview(props: {
  html: string | undefined;
  problem?: PreviewQuery;
  updating?: boolean;
  statusRef?: RefObject<HTMLElement | null>;
  title: string;
  episodeId: string | undefined;
}) {
  const { t } = useTranslation();
  const fullPreviewRef = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [fullPreview, setFullPreview] = useState(false);
  const revision = usePreviewRevision(props.html);
  const { problem } = props;
  const previewLabel = !props.html
    ? t('reader.previewTitle')
    : props.updating || problem
      ? t('reader.studio.previousPreview')
      : t('reader.studio.livePreview');
  useWallpaperOcclusion(fullPreview);
  useLayoutEffect(() => {
    const d = fullPreviewRef.current;
    if (!fullPreview || !d) return;
    if (!d.open) {
      if (d.showModal) d.showModal();
      else d.setAttribute('open', '');
    }
    // A failed update can remove the focused frame, and reconnecting can remove Retry.
    if (!d.contains(document.activeElement)) stage.current?.focus({ preventScroll: true });
  }, [fullPreview, revision, problem?.error, problem?.isFetching, problem?.isPaused]);

  const close = () => {
    const d = fullPreviewRef.current;
    if (!d?.open) return;
    if (typeof d.close === 'function') d.close();
    else d.removeAttribute('open');
    setFullPreview(false);
    // A failed query drops its placeholder HTML and disables the opener.
    const target = opener.current?.disabled ? props.statusRef?.current : opener.current;
    target?.focus({ preventScroll: true });
  };
  const trial = useTrialEscape(fullPreview ? close : undefined);
  const status = problem ? (
    <PreviewProblem query={problem} focusTarget={stage} />
  ) : props.updating ? (
    t('reader.templatePreview.updating')
  ) : !props.html ? (
    t('reader.templatePreview.loading')
  ) : null;
  return (
    <>
      <section className="template-preview-pane">
        <div className="preview-toolbar">
          <i className="dot" style={{ width: 4, height: 4 }} />
          <span>{previewLabel}</span>
          <span className="spacer" />
          <button
            ref={opener}
            type="button"
            className="ibtn"
            title={t('reader.studio.readFullscreen')}
            aria-label={t('reader.studio.readFullscreen')}
            disabled={!props.html}
            onClick={() => setFullPreview(true)}
          >
            <Icon name="expand" sm />
          </button>
          {(['desktop', 'mobile'] as const).map((x) => (
            <button
              key={x}
              type="button"
              className={`ibtn ${device === x ? 'on' : ''}`}
              aria-pressed={device === x}
              title={t(`reader.studio.device.${x}`)}
              aria-label={t(`reader.studio.device.${x}`)}
              onClick={() => setDevice(x)}
            >
              <Icon name={x === 'desktop' ? 'expand' : 'image'} sm />
            </button>
          ))}
        </div>
        <div className={`preview-viewport ${device === 'mobile' ? 'mobile' : ''}`}>
          {props.html ? (
            <iframe
              key={revision}
              id="template-preview"
              className="template-frame"
              title={previewLabel}
              sandbox="allow-scripts allow-popups"
              srcDoc={props.html}
            />
          ) : (
            <p className="help">
              {problem
                ? t('reader.previewUnavailable')
                : props.episodeId
                  ? t('reader.previewing')
                  : t('reader.studio.noEpisode')}
            </p>
          )}
        </div>
      </section>
      <dialog
        ref={fullPreviewRef}
        className="album-preview-dialog"
        aria-labelledby="template-full-preview-title"
        onCancel={(event) => {
          if (!ownCancel(event)) return;
          event.preventDefault();
          close();
        }}
      >
        <header className="album-preview-head">
          <div>
            <p className="eyebrow">{previewLabel}</p>
            <h2 id="template-full-preview-title">{props.title}</h2>
          </div>
          <button
            type="button"
            className="ibtn"
            aria-label={t('reader.studio.closePreview')}
            onClick={close}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="album-preview-body" ref={stage} tabIndex={-1}>
          {fullPreview && status && (
            <p
              className="album-preview-status"
              role={problem?.error && !problem.isPaused && !problem.isFetching ? 'alert' : 'status'}
            >
              {status}
            </p>
          )}
          {fullPreview && props.html && (
            <iframe
              key={revision}
              ref={trial.ref}
              onLoad={trial.enableTrial}
              className="album-preview-frame"
              title={t('reader.studio.previewTitle')}
              sandbox="allow-scripts allow-popups"
              srcDoc={props.html}
            />
          )}
        </div>
      </dialog>
    </>
  );
}
