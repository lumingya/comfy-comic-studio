import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { assetUrl } from '../../api/client';
import type { Take } from '../../api/types';

// Measure the image inside object-fit: contain. The empty margins of a portrait
// on a wide screen must not count towards the distance it can be dragged.
function panLimits(width: number, height: number, ratio: number, zoom: number) {
  const fittedWidth = ratio ? Math.min(width, height * ratio) : width;
  const fittedHeight = ratio ? Math.min(height, width / ratio) : height;
  return {
    x: Math.max(0, (fittedWidth * zoom - width) / 2),
    y: Math.max(0, (fittedHeight * zoom - height) / 2),
  };
}

function move(position: number, pixels: number, limit: number) {
  return limit ? Math.max(-1, Math.min(1, position + pixels / limit)) : 0;
}

export function SplitCompare(props: {
  reference: Take;
  candidate: Take;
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

  // A shared fraction keeps both images anchored to the same edge as the zoom,
  // aspect ratio or available space changes.
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const left = panLimits(size.width, size.height, size.reference, zoom);
  const right = panLimits(size.width, size.height, size.candidate, zoom);
  const transform = (limit: typeof pan) =>
    `translate(${pan.x * limit.x}px, ${pan.y * limit.y}px) scale(${zoom})`;
  const drag = useRef<{ id: number; x: number; y: number; mode: 'tap' | 'pan' | 'split' } | null>(
    null,
  );

  return (
    <>
      <div
        ref={viewport}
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
            x: move(position.x, dx, Math.max(left.x, right.x)),
            y: move(position.y, dy, Math.max(left.y, right.y)),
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
            <img
              src={assetUrl(props.reference.asset_id)}
              alt={t('board.compareReference')}
              onLoad={measure}
            />
          </div>
        </div>
        <div className="board-split-overlay" style={{ clipPath: `inset(0 0 0 ${divider}%)` }}>
          <div className="board-split-frame" style={{ transform: transform(right) }}>
            <img
              src={assetUrl(props.candidate.asset_id)}
              alt={t('board.compareCandidate')}
              onLoad={measure}
            />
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
