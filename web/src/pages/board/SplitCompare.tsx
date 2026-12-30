import { useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';

// Measure the image inside object-fit: contain. The empty margins of a portrait
// on a wide screen must not count towards the distance it can be dragged.
function imageSize(width: number, height: number, ratio: number, zoom: number) {
  return {
    width: (ratio ? Math.min(width, height * ratio) : width) * zoom,
    height: (ratio ? Math.min(height, width / ratio) : height) * zoom,
  };
}

function offset(position: number, image: number, viewport: number, delta = 0) {
  const limit = Math.max(0, (image - viewport) / 2);
  const clamp = (value: number) => Math.max(-limit, Math.min(limit, value));
  // Start a new drag from the visible position, including after a resize clamped it.
  return clamp(clamp(position * image) + delta);
}

function move(position: number, pixels: number, image: number, viewport: number) {
  if (!pixels || image <= viewport) return position;
  return offset(position, image, viewport, pixels) / image;
}

export function SplitCompare(props: {
  reference: ReactElement;
  candidate: ReactElement;
  frameRatio?: number;
  onSelect: (side: number) => void;
}) {
  const { t } = useTranslation();
  const [divider, setDivider] = useState(50);
  const [zoom, setZoom] = useState(1);
  const viewport = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, reference: 0, candidate: 0 });
  const measure = () => {
    const node = viewport.current;
    if (!node) return;
    const [reference, candidate] = node.querySelectorAll('img');
    const bounds = node.getBoundingClientRect();
    setSize({
      width: node.clientWidth || bounds.width,
      height: node.clientHeight || bounds.height,
      reference: reference.naturalWidth / reference.naturalHeight || 0,
      candidate: candidate.naturalWidth / candidate.naturalHeight || 0,
    });
  };
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  // Preserve the point under the center of the viewport as a fraction of the
  // image. The available drag distance can be just a few pixels in landscape.
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const left = imageSize(size.width, size.height, props.frameRatio ?? size.reference, zoom);
  const right = imageSize(size.width, size.height, props.frameRatio ?? size.candidate, zoom);
  const transform = (image: typeof left) => {
    const x = offset(pan.x, image.width, size.width);
    const y = offset(pan.y, image.height, size.height);
    return `translate(${x}px, ${y}px) scale(${zoom})`;
  };
  const drag = useRef<{ id: number; x: number; y: number; mode: 'tap' | 'pan' | 'split' } | null>(
    null,
  );

  return (
    <>
      <div
        ref={viewport}
        onLoadCapture={measure}
        className="board-split-viewport"
        role="region"
        aria-label={t('board.compareSplit')}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return;
          const splitting =
            event.target instanceof Element && event.target.closest('.board-split-handle');
          if (!splitting) measure();
          drag.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            mode: splitting ? 'split' : 'tap',
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          const current = drag.current;
          if (!current || current.id !== event.pointerId) return;
          if (current.mode === 'split') {
            const bounds = event.currentTarget.getBoundingClientRect();
            setDivider(
              Math.max(0, Math.min(100, ((event.clientX - bounds.left) / bounds.width) * 100)),
            );
            return;
          }
          const dx = event.clientX - current.x;
          const dy = event.clientY - current.y;
          if (current.mode === 'tap' && Math.hypot(dx, dy) < 4) return;
          current.mode = 'pan';
          current.x = event.clientX;
          current.y = event.clientY;
          setPan((position) => ({
            x: move(position.x, dx, Math.max(left.width, right.width), size.width),
            y: move(position.y, dy, Math.max(left.height, right.height), size.height),
          }));
        }}
        onPointerUp={(event) => {
          const current = drag.current;
          if (!current || current.id !== event.pointerId) return;
          if (current.mode === 'tap') {
            const bounds = event.currentTarget.getBoundingClientRect();
            props.onSelect(current.x < bounds.left + (bounds.width * divider) / 100 ? 0 : 1);
          }
          drag.current = null;
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.id === event.pointerId) drag.current = null;
        }}
        onPointerCancel={(event) => {
          if (drag.current?.id === event.pointerId) drag.current = null;
        }}
      >
        <div className="board-split-overlay" style={{ clipPath: `inset(0 ${100 - divider}% 0 0)` }}>
          <div className="board-split-frame" style={{ transform: transform(left) }}>
            {props.reference}
          </div>
        </div>
        <div className="board-split-overlay" style={{ clipPath: `inset(0 0 0 ${divider}%)` }}>
          <div className="board-split-frame" style={{ transform: transform(right) }}>
            {props.candidate}
          </div>
        </div>
        <span className="board-split-divider" style={{ left: `${divider}%` }} aria-hidden="true" />
        <button
          type="button"
          className="board-split-handle"
          style={{ left: `${divider}%` }}
          role="slider"
          aria-label={t('board.compareDivider')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(divider)}
          aria-valuetext={`${Math.round(divider)}%`}
          onKeyDown={(event) => {
            const delta = event.shiftKey ? 10 : 2;
            if (event.key === 'ArrowLeft') setDivider((value) => Math.max(0, value - delta));
            else if (event.key === 'ArrowRight')
              setDivider((value) => Math.min(100, value + delta));
            else if (event.key === 'Home') setDivider(0);
            else if (event.key === 'End') setDivider(100);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      </div>
      <div className="board-split-controls">
        <label>
          <span>{t('board.compareDivider')}</span>
          <input
            type="range"
            min="0"
            max="100"
            step="0.5"
            value={divider}
            aria-label={t('board.compareDivider')}
            aria-valuetext={`${Math.round(divider)}%`}
            onChange={(event) => setDivider(Number(event.currentTarget.value))}
            onKeyDown={(event) => {
              const delta = event.shiftKey ? 10 : 2;
              if (event.key === 'ArrowLeft') setDivider((value) => Math.max(0, value - delta));
              else if (event.key === 'ArrowRight')
                setDivider((value) => Math.min(100, value + delta));
              else if (event.key === 'Home') setDivider(0);
              else if (event.key === 'End') setDivider(100);
              else return;
              event.preventDefault();
            }}
          />
        </label>
        <label>
          <span>{t('board.compareZoom')}</span>
          <input
            type="range"
            min="1"
            max="4"
            step="0.1"
            value={zoom}
            aria-label={t('board.compareZoom')}
            aria-valuetext={`${zoom.toFixed(1)}×`}
            onChange={(event) => {
              const next = Number(event.currentTarget.value);
              setZoom(next);
              if (next === 1) setPan({ x: 0, y: 0 });
            }}
          />
        </label>
      </div>
    </>
  );
}
