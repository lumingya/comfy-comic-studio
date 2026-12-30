import { RefreshCw } from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';

interface ReaderImageProps extends Pick<ComponentProps<'img'>, 'alt' | 'loading' | 'style'> {
  src: string;
  width?: number;
  height?: number;
  label: string;
  current?: boolean;
  staged?: boolean;
  onReady: (image: HTMLImageElement) => void;
}

/** Each source owns its request state. Only a deliberate retry gets a fresh image URL. */
export function ReaderImage(props: ReaderImageProps) {
  return <ImageRequest key={props.src} {...props} />;
}

function ImageRequest({
  src,
  width,
  height,
  label,
  current = true,
  staged,
  onReady,
  style,
  ...props
}: ReaderImageProps) {
  const image = useRef<HTMLImageElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'pending' | 'failed' | 'ready'>('pending');
  const [inView, setInView] = useState(false);
  const ready = state === 'ready';
  const canObserve = typeof IntersectionObserver !== 'undefined';
  const visible = current || (!staged && (!canObserve || inView));
  const settle = (node: HTMLImageElement, ok: boolean) => {
    if (image.current !== node || ready) return;
    setState(ok ? 'ready' : 'failed');
    if (ok) onReady(node);
  };

  useLayoutEffect(() => {
    // A cached success or failure may have settled before the event handlers attached.
    const node = image.current;
    if (node?.complete) settle(node, node.naturalWidth > 0);
  }, [attempt]);

  // In a scrolling list more than one page can be visible. Don't start the
  // feedback clock for distant lazy images before the reader reaches them.
  useEffect(() => {
    const node = image.current;
    if (!node || staged || ready || !canObserve) return;
    const observer = new IntersectionObserver((entries) => {
      if (image.current === node) setInView(entries[entries.length - 1].isIntersecting);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [attempt, staged, ready, canObserve]);

  // Both reader URLs already include width and revision. Keep their encoding
  // intact and give the browser a distinct GET even if the original is pending.
  const requestSrc = attempt ? `${src}&retry=${attempt}` : src;
  return (
    <Fragment key={attempt}>
      <img
        {...props}
        ref={image}
        src={requestSrc}
        width={width}
        height={height}
        style={{
          ...style,
          aspectRatio: width && height ? `${width} / ${height}` : undefined,
          visibility: ready ? undefined : 'hidden',
        }}
        onLoad={(e) => settle(e.currentTarget, true)}
        onError={(e) => settle(e.currentTarget, false)}
      />
      {visible && !ready && (
        <ImageFeedback
          label={label}
          current={current}
          failed={state === 'failed'}
          retried={attempt > 0}
          onRetry={() => {
            image.current?.parentElement?.focus({ preventScroll: true });
            setState('pending');
            setAttempt((n) => n + 1);
          }}
        />
      )}
    </Fragment>
  );
}

/** Timers belong to one visible attempt. A slow request can still finish normally. */
function ImageFeedback({
  label,
  current,
  failed,
  retried,
  onRetry,
}: {
  label: string;
  current: boolean;
  failed: boolean;
  retried: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const [notice, setNotice] = useState<'waiting' | 'slow' | null>(retried ? 'waiting' : null);
  useEffect(() => {
    if (failed) return;
    const progress = retried ? undefined : window.setTimeout(() => setNotice('waiting'), 350);
    const slow = window.setTimeout(() => setNotice('slow'), 10_000);
    return () => {
      window.clearTimeout(progress);
      window.clearTimeout(slow);
    };
  }, [failed, retried]);

  if (!failed && !notice) return null;
  const slow = notice === 'slow';
  return (
    <div className="reader-image-feedback">
      <div className="reader-image-notice">
        <span role="status" aria-live={current ? 'polite' : 'off'}>
          <span className="visually-hidden">{label} </span>
          {t(failed ? 'reader.imageFailed' : slow ? 'reader.imageSlow' : 'reader.loadingImage')}
        </span>
        {(failed || slow) && (
          <button type="button" aria-description={label} onClick={onRetry}>
            <RefreshCw size={15} aria-hidden="true" />
            {t('reader.retryImage')}
          </button>
        )}
      </div>
    </div>
  );
}
