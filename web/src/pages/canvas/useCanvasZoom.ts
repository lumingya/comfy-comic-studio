import { useLayoutEffect, useRef, useState } from 'react';

/** Follow the available width until the author chooses a magnification. */
export function useCanvasZoom(width: number) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [available, setAvailable] = useState<number>();
  const [manual, setManual] = useState<number | null>(null);
  const auto = available ? Math.min(0.6, available / width) : 0.6;
  const scale = manual ?? auto;
  const minScale = Math.min(0.2, auto);
  const previous = useRef(scale);
  const anchor = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (!viewport) return;
    const measure = () => {
      const { paddingLeft, paddingRight } = getComputedStyle(viewport);
      const inner =
        viewport.clientWidth - (parseFloat(paddingLeft) || 0) - (parseFloat(paddingRight) || 0);
      if (inner > 0) setAvailable(inner);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewport]);

  // Keep the same part of a long strip in view, including when the inspector moves below it.
  useLayoutEffect(() => {
    if (!viewport) return;
    if (scale !== previous.current && anchor.current !== null) {
      viewport.scrollTop = Math.max(0, anchor.current * scale - viewport.clientHeight / 2);
    }
    previous.current = scale;
    const remember = () => {
      anchor.current =
        viewport.scrollTop > 0 ? (viewport.scrollTop + viewport.clientHeight / 2) / scale : null;
    };
    remember();
    viewport.addEventListener('scroll', remember, { passive: true });
    return () => viewport.removeEventListener('scroll', remember);
  }, [viewport, scale]);

  return {
    setViewport,
    scale,
    minScale,
    zoom: (step: number) =>
      setManual(Math.max(minScale, Math.min(1.5, Math.round((scale + step) * 100) / 100))),
    resetZoom: () => setManual(null),
  };
}
