import type Konva from 'konva';
import { RefreshCw } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Group, Layer, Rect, Stage, Transformer } from 'react-konva';
import type { LetteringLayer, Panel, Strip } from '../../api/types';
import { konvaStops, stripBackground, trackBands } from './backdrop';
import { Letter, TailHandle } from './Letter';
import { PanelImage } from './PanelImage';
import { StripDecorations } from './StripDecorations';
import { selectedLetterIds, toggleLetter, type CanvasSelection } from './canvasTools';
import { canvasSize } from './canvasViewport';
import { bindCanvasTouch } from './canvasTouch';
import { limitLetterResize } from './canvasTransform';
import { usePanelImages } from './useImage';

type Box = [number, number, number, number];
export type Selection = CanvasSelection;

/** Keep the native scrollbar for the full strip, but allocate pixels only for the viewport. */
function useCanvasWindow(track: RefObject<HTMLDivElement | null>, height: number) {
  const [view, setView] = useState({ top: 0, height: Math.min(height, 600) });
  useLayoutEffect(() => {
    const node = track.current?.parentElement;
    if (!node) return;
    let frame = 0;
    const measure = () => {
      const viewport = Math.max(1, canvasSize(node).height);
      const visibleHeight = Math.min(viewport, height);
      const top = Math.max(0, Math.min(node.scrollTop, height - visibleHeight));
      setView((previous) =>
        previous.top === top && previous.height === visibleHeight
          ? previous
          : { top, height: visibleHeight },
      );
    };
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(node);
    if (!observer) globalThis.addEventListener('resize', measure);
    node.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer?.disconnect();
      if (!observer) globalThis.removeEventListener('resize', measure);
      node.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
    };
  }, [track, height]);
  return view;
}

export function StripStage(props: {
  strip: Strip;
  episodeTitle: string;
  seriesTitle: string;
  panels: Panel[];
  images: Record<string, string>;
  scale: number;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onPanelBox: (id: string, box: Box, crop?: Box) => void;
  onLetter: (id: string, patch: Partial<LetteringLayer>) => void;
}) {
  const { strip, scale } = props;
  const { t } = useTranslation();
  const stage = useRef<Konva.Stage>(null);
  const tr = useRef<Konva.Transformer>(null);
  const tail = useRef<Konva.Circle>(null);
  useLayoutEffect(() => {
    if (stage.current && tr.current)
      return bindCanvasTouch(stage.current, tr.current, () => props.onSelect(null));
  }, [props.onSelect]);
  const height = Math.max(strip.height, 400);
  const track = useRef<HTMLDivElement>(null);
  const viewport = useCanvasWindow(track, height * scale);
  const start = (viewport.top - 350) / scale;
  const end = (viewport.top + viewport.height + 350) / scale;
  const inWindow = (top: number, bottom: number) => top <= end && bottom >= start;
  const byId = useMemo(() => new Map(props.panels.map((p) => [p.id, p])), [props.panels]);
  const selectedPanel = props.selection?.type === 'panel' ? props.selection.id : undefined;
  const frames = Object.entries(strip.panel_boxes).filter(
    ([id, box]) => inWindow(box[1], box[3]) || selectedPanel === id,
  );
  const previews = usePanelImages(frames.map(([id]) => props.images[id]));
  const canTransform = !selectedPanel || !!previews.get(props.images[selectedPanel])?.data;
  const bands = useMemo(
    () => trackBands(props.panels, strip.panel_boxes, strip.background, height),
    [props.panels, strip.panel_boxes, strip.background, height],
  );
  const selected =
    props.selection?.type === 'letter'
      ? strip.lettering.find((l) => l.id === props.selection!.id)
      : undefined;
  const selectedIds = selectedLetterIds(props.selection);
  const withTail =
    selectedIds.length === 1 && (selected?.kind === 'speech' || selected?.kind === 'thought')
      ? selected
      : undefined;

  useLayoutEffect(() => {
    const sel = props.selection;
    const node =
      sel && canTransform && selectedLetterIds(sel).length <= 1
        ? stage.current?.findOne(`#${sel.type}-${sel.id}`)
        : undefined;
    if (tr.current && tr.current.nodes()[0] !== node) tr.current.nodes(node ? [node] : []);
  }, [props.selection, strip, viewport.top, viewport.height, canTransform]);

  const isSfx = selected?.kind === 'sfx';
  return (
    <div
      ref={track}
      className="canvas-track"
      style={{ width: strip.width * scale, height: height * scale }}
    >
      <div className="canvas-viewport">
        <Stage
          ref={stage}
          width={strip.width * scale}
          height={viewport.height}
          scaleX={scale}
          scaleY={scale}
          onMouseDown={(e) => e.target === e.target.getStage() && props.onSelect(null)}
        >
          <Layer>
            <Rect
              width={strip.width}
              height={viewport.height / scale}
              fill={stripBackground(strip.background)}
              listening={false}
            />
            <Group y={-viewport.top / scale}>
              {bands.map(
                (b, i) =>
                  inWindow(b.y0, b.y1) && (
                    <Rect
                      key={i}
                      y={b.y0}
                      width={strip.width}
                      height={b.y1 - b.y0}
                      listening={false}
                      fillLinearGradientStartPoint={{ x: 0, y: 0 }}
                      fillLinearGradientEndPoint={{ x: 0, y: b.y1 - b.y0 }}
                      fillLinearGradientColorStops={konvaStops(b.stops)}
                    />
                  ),
              )}
              {frames.map(([id, box]) => (
                <PanelImage
                  key={id}
                  id={id}
                  box={box as Box}
                  panel={byId.get(id)}
                  image={previews.get(props.images[id])?.data}
                  crop={strip.crops[id] as Box | undefined}
                  selected={selectedPanel === id}
                  onSelect={() => props.onSelect({ type: 'panel', id })}
                  onChange={(b, crop) => props.onPanelBox(id, b, crop)}
                />
              ))}
              {strip.lettering.map(
                (l) =>
                  (selectedIds.includes(l.id) ||
                    l.kind === 'sfx' ||
                    inWindow(
                      Math.min(l.box[1], l.tail_to?.[1] ?? l.box[1]),
                      Math.max(l.box[3], l.tail_to?.[1] ?? l.box[3]),
                    )) && (
                    <Letter
                      key={l.id}
                      layer={l}
                      stripWidth={strip.width}
                      selected={selectedIds.includes(l.id)}
                      tailHandle={withTail?.id === l.id ? tail : undefined}
                      onSelect={(e) =>
                        props.onSelect(
                          toggleLetter(
                            props.selection,
                            l.id,
                            e.evt.shiftKey || e.evt.ctrlKey || e.evt.metaKey,
                          ),
                        )
                      }
                      onChange={(patch) => props.onLetter(l.id, patch)}
                    />
                  ),
              )}
              <StripDecorations
                strip={strip}
                bands={bands}
                start={start}
                end={end}
                seriesTitle={props.seriesTitle}
                episodeTitle={props.episodeTitle}
              />
              {withTail?.tail_to ? (
                <TailHandle
                  handle={tail}
                  tip={withTail.tail_to as [number, number]}
                  onChange={(tail_to) => props.onLetter(withTail.id, { tail_to })}
                />
              ) : null}
              <Transformer
                ref={tr}
                rotateEnabled={isSfx}
                keepRatio={isSfx}
                flipEnabled={false}
                boundBoxFunc={(previous, next) =>
                  selected && !isSfx ? limitLetterResize(previous, next, scale) : next
                }
                rotationSnaps={[0, 90, 180, 270]}
              />
            </Group>
          </Layer>
        </Stage>
        {frames.map(([id, [x0, y0, x1, y1]]) => {
          const preview = previews.get(props.images[id]);
          if (preview?.data) return null;
          const top = Math.max(0, y0 * scale - viewport.top);
          const bottom = Math.min(viewport.height, y1 * scale - viewport.top);
          const width = Math.min(strip.width, x1) - Math.max(0, x0);
          if (bottom - top < 32 || width <= 0) return null;
          const n = props.panels.findIndex((panel) => panel.id === id) + 1;
          const label = t(
            !preview
              ? 'canvas.noPanelImage'
              : preview.isError
                ? 'canvas.failedPanelImage'
                : 'canvas.loadingPanelImage',
            { n },
          );
          return (
            <div
              key={id}
              className="canvas-image-state"
              style={{
                top: (top + bottom) / 2,
                left: (Math.max(0, x0) + width / 2) * scale,
                maxWidth: width * scale,
              }}
            >
              <span>{label}</span>
              {preview?.isError ? (
                <button
                  className="btn sm"
                  aria-label={t('canvas.retryPanel', { n })}
                  disabled={preview.isFetching}
                  onClick={() => void preview.refetch()}
                >
                  <RefreshCw size={14} /> {t('common.retry')}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
