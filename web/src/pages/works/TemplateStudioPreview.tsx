import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../app/icons';
import { useWallpaperOcclusion } from '../../app/wallpaperOcclusion';
import { ownCancel } from '../../components/topLayer';
import { usePreviewRevision } from './usePreviewRevision';

export function TemplateStudioPreview(props: {
  html: string | undefined;
  unavailable?: boolean;
  staleNotice?: string;
  title: string;
  episodeId: string | undefined;
}) {
  const { t } = useTranslation();
  const fullPreviewRef = useRef<HTMLDialogElement>(null);
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [fullPreview, setFullPreview] = useState(false);
  const revision = usePreviewRevision(props.html);
  const previewLabel =
    props.html && (props.staleNotice || props.unavailable)
      ? t('reader.studio.previousPreview')
      : t('reader.studio.livePreview');
  useWallpaperOcclusion(fullPreview && !!props.html);
  useEffect(() => {
    const d = fullPreviewRef.current;
    if (!d) return;
    if (fullPreview && props.html && !d.open) {
      if (d.showModal) d.showModal();
      else d.setAttribute('open', '');
    }
    if (!fullPreview && d.open) {
      if (typeof d.close === 'function') d.close();
      else d.removeAttribute('open');
    }
  }, [fullPreview, props.html]);
  return (
    <>
      <section className="template-preview-pane">
        <div className="preview-toolbar">
          <i className="dot" style={{ width: 4, height: 4 }} />
          <span>{previewLabel}</span>
          <span className="spacer" />
          <button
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
              {props.unavailable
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
          setFullPreview(false);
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
            onClick={() => setFullPreview(false)}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="album-preview-body">
          {fullPreview && props.html && props.staleNotice && (
            <p className="album-preview-status" role="status">
              {props.staleNotice}
            </p>
          )}
          {fullPreview && props.html ? (
            <iframe
              key={revision}
              className="album-preview-frame"
              title={t('reader.studio.previewTitle')}
              sandbox="allow-scripts allow-popups"
              srcDoc={props.html}
            />
          ) : (
            <p className="album-preview-status" role="status">
              {props.unavailable ? t('reader.previewUnavailable') : t('reader.studio.loading')}
            </p>
          )}
        </div>
      </dialog>
    </>
  );
}
