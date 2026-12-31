import { useEffectEvent, useLayoutEffect, useRef } from 'react';

/** A trial consumes Escape locally for its own directory or lightbox first. */
export function useTrialEscape(onEscape?: () => void) {
  const ref = useRef<HTMLIFrameElement>(null);
  const close = useEffectEvent(() => onEscape?.());
  const enabled = !!onEscape;
  useLayoutEffect(() => {
    if (!enabled) return;
    const onMessage = (event: MessageEvent) => {
      const frame = ref.current;
      if (
        frame?.contentWindow &&
        event.source === frame.contentWindow &&
        document.activeElement === frame &&
        event.data?.type === 'mio-reader-escape'
      )
        close();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [enabled]);

  const enableTrial = () => {
    if (enabled) ref.current?.contentWindow?.postMessage({ type: 'mio-reader-trial' }, '*');
  };
  return { ref, enableTrial };
}
