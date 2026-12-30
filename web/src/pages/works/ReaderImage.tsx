import { RefreshCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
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
  const { t } = useTranslation();
  const image = useRef<HTMLImageElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'pending' | 'waiting' | 'failed' | 'ready'>('pending');
  const visible = !staged || current;
  const settle = (node: HTMLImageElement, ok: boolean) => {
    if (image.current !== node || state === 'ready') return;
    setState(ok ? 'ready' : 'failed');
    if (ok) onReady(node);
  };

  useLayoutEffect(() => {
    // A cached success or failure may have settled before the event handlers attached.
    const node = image.current;
    if (node?.complete) settle(node, node.naturalWidth > 0);
  }, [attempt]);
  useEffect(() => {
    if (!visible || state !== 'pending') return;
    const timer = window.setTimeout(() => {
      setState((s) => (s === 'pending' ? 'waiting' : s));
    }, 350);
    return () => window.clearTimeout(timer);
  }, [visible, state]);

  const failed = state === 'failed';
  return (
    <>
      <img
        {...props}
        key={attempt}
        ref={image}
        src={attempt ? `${src}&retry=${attempt}` : src}
        width={width}
        height={height}
        style={{
          ...style,
          aspectRatio: width && height ? `${width} / ${height}` : undefined,
          visibility: state === 'ready' ? undefined : 'hidden',
        }}
        onLoad={(e) => settle(e.currentTarget, true)}
        onError={(e) => settle(e.currentTarget, false)}
      />
      {visible && (state === 'waiting' || failed) && (
        <div className="reader-image-feedback">
          <div className="reader-image-notice">
            <span role="status" aria-live={current ? 'polite' : 'off'}>
              <span className="visually-hidden">{label} </span>
              {t(failed ? 'reader.imageFailed' : 'reader.loadingImage')}
            </span>
            {failed && (
              <button
                type="button"
                aria-description={label}
                onClick={() => {
                  image.current?.parentElement?.focus({ preventScroll: true });
                  setState('waiting');
                  setAttempt((n) => n + 1);
                }}
              >
                <RefreshCw size={15} aria-hidden="true" />
                {t('reader.retryImage')}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
