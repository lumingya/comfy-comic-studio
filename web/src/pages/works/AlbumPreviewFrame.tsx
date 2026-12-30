import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import type { AlbumInitialView } from '../../api/open';
import { usePreviewRevision } from './usePreviewRevision';

type PreviewSpot = {
  y: number;
  spread: number;
  frame?: number;
  framePoint?: 'start' | number;
  mode?: AlbumInitialView;
  readingDirection?: 'ltr' | 'rtl';
};

type PreviewPair = {
  position?: PreviewSpot;
  initialView?: AlbumInitialView;
  reader?: HTMLIFrameElement;
  trial?: HTMLIFrameElement;
};

// Only the position survives unmount. It belongs to this episode in this template.
const previews = new Map<string, PreviewPair>();

function readPosition(data: Record<string, unknown>): PreviewSpot {
  const { y, spread, frame, framePoint, mode, readingDirection } = data;
  const position: PreviewSpot = {
    y: typeof y === 'number' && Number.isFinite(y) && y >= 0 ? y : 0,
    spread: typeof spread === 'number' && Number.isSafeInteger(spread) && spread >= 0 ? spread : 0,
  };
  if (typeof frame === 'number' && Number.isSafeInteger(frame) && frame >= 0) {
    position.frame = frame;
    if (
      framePoint === 'start' ||
      (typeof framePoint === 'number' && framePoint >= 0 && framePoint <= 1)
    ) {
      position.framePoint = framePoint;
    }
  }
  if (mode === 'template' || mode === 'single' || mode === 'double') position.mode = mode;
  if (readingDirection === 'ltr' || readingDirection === 'rtl') {
    position.readingDirection = readingDirection;
  }
  return position;
}

function restore(frame: HTMLIFrameElement | undefined, position: PreviewSpot | undefined) {
  if (position) frame?.contentWindow?.postMessage({ type: 'mio-reader-restore', ...position }, '*');
}

function resumeSpot(pair: PreviewPair, initialView?: AlbumInitialView): PreviewSpot | undefined {
  const spot = pair.position;
  if (!spot) return;
  // A temporary switch inside a trial must not override an explicit opening choice.
  // Readers without that control still carry their live mode between previews.
  const switched = initialView != null && spot.mode != null && spot.mode !== initialView;
  if (pair.initialView === initialView && !switched) return spot;
  // Page numbers and scroll offsets describe the old mode. Only the image is stable.
  if (spot.frame == null) return;
  return {
    y: 0,
    spread: 0,
    frame: spot.frame,
    framePoint: spot.framePoint ?? 'start',
    readingDirection: spot.readingDirection,
  };
}

export function AlbumPreviewFrame(props: {
  episodeId: string;
  templateId: string;
  title: string;
  srcDoc: string;
  initialView?: AlbumInitialView;
  kind: 'reader' | 'trial';
  onEscape?: () => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const resume = useRef<{ position?: PreviewSpot } | undefined>(undefined);
  const key = JSON.stringify([props.episodeId, props.templateId]);
  const { kind, initialView } = props;
  const revision = usePreviewRevision(props.srcDoc);
  const onEscape = useEffectEvent(() => props.onEscape?.());

  useLayoutEffect(() => {
    const frame = ref.current!;
    const pair = previews.get(key) ?? {};
    previews.set(key, pair);
    // Capture before the new document can report its default first page.
    resume.current = pair.position ? { position: resumeSpot(pair, initialView) } : undefined;
    pair[kind] = frame;
    let moved = false;
    const onMessage = (event: MessageEvent) => {
      // A resize or refresh of the covered reader must not move the active trial.
      if ((pair.trial ?? pair.reader) !== frame || event.source !== frame.contentWindow) return;
      if (event.data?.type === 'mio-reader-escape') {
        if (kind === 'trial' && document.activeElement === frame) onEscape();
        return;
      }
      if (event.data?.type !== 'mio-reader-state') return;
      pair.position = readPosition(event.data);
      pair.initialView = initialView;
      moved = true;
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      if (pair[kind] !== frame) return;
      delete pair[kind];
      if (kind === 'trial' && moved) {
        const position = resumeSpot(pair, initialView);
        restore(
          pair.reader,
          position && initialView ? { ...position, mode: initialView } : position,
        );
      }
      if (!pair.position && !pair.trial && !pair.reader) previews.delete(key);
    };
  }, [key, kind, initialView, revision]);

  return (
    <iframe
      key={JSON.stringify([key, initialView, revision])}
      ref={ref}
      className={kind === 'trial' ? 'album-preview-frame' : undefined}
      title={props.title}
      sandbox="allow-scripts allow-popups"
      srcDoc={props.srcDoc}
      onLoad={({ currentTarget }) => {
        if (kind === 'trial' && props.onEscape) {
          currentTarget.contentWindow?.postMessage({ type: 'mio-reader-trial' }, '*');
        }
        restore(currentTarget, (resume.current ?? previews.get(key))?.position);
        resume.current = undefined;
      }}
    />
  );
}
