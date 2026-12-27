import type Konva from 'konva';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Circle, Ellipse, Group, Line, Rect, Text } from 'react-konva';
import type { LetteringLayer } from '../../api/types';
import { DEFAULT_STYLE, extent, glyphLayout } from './sfx';
import { cellCenters } from './vertical';
import {
  FAMILY,
  FONT,
  fontSize,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  measureWords,
  wordBox,
} from './letterFit';
import { letterRows } from './letterRows';
import { commitDrag, commitTransform, resizedLetterBox } from './canvasTransform';
import { followBubble } from './canvasTail';

type Box = [number, number, number, number];
type Pt = [number, number];

/** Speech tail polygon in group coordinates (mirrors `layout.draw_bubble`). */
export function tailPoints(w: number, h: number, tip: Pt): number[] {
  const cx = w / 2;
  const cy = h / 2;
  const ang = Math.atan2(tip[1] - cy, tip[0] - cx);
  const bx = cx + (w / 2) * 0.8 * Math.cos(ang);
  const by = cy + (h / 2) * 0.8 * Math.sin(ang);
  const nx = -Math.sin(ang);
  const ny = Math.cos(ang);
  return [bx + nx * 14, by + ny * 14, tip[0], tip[1], bx - nx * 14, by - ny * 14];
}

function Bubble(props: { layer: LetteringLayer; w: number; h: number }) {
  const { layer, w, h } = props;
  const [x0, y0] = layer.box;
  const tip: Pt | null = layer.tail_to ? [layer.tail_to[0] - x0, layer.tail_to[1] - y0] : null;
  if (layer.kind === 'caption') return <Rect width={w} height={h} fill="#141414" />;
  if (layer.kind === 'narration')
    return <Rect width={w} height={h} fill="#fffaec" stroke="#111" strokeWidth={3} />;
  const dots =
    tip && layer.kind === 'thought'
      ? [0.35, 0.75].map((t, i) => {
          const ang = Math.atan2(tip[1] - h / 2, tip[0] - w / 2);
          const ex = w / 2 + (w / 2) * Math.cos(ang);
          const ey = h / 2 + (h / 2) * Math.sin(ang);
          return (
            <Circle
              key={i}
              x={ex + (tip[0] - ex) * t}
              y={ey + (tip[1] - ey) * t}
              radius={i ? 5 : 9}
              fill="#fff"
              stroke="#111"
              strokeWidth={2}
            />
          );
        })
      : null;
  return (
    <>
      {tip && layer.kind === 'speech' ? (
        <Line points={tailPoints(w, h, tip)} closed fill="#fff" stroke="#111" strokeWidth={3} />
      ) : null}
      <Ellipse
        x={w / 2}
        y={h / 2}
        radiusX={w / 2}
        radiusY={h / 2}
        fill="#fff"
        stroke="#111"
        strokeWidth={3}
      />
      {tip && layer.kind === 'speech' ? (
        <Line {...seam(w, h, tip)} closed fill="#fff" listening={false} />
      ) : null}
      {dots}
    </>
  );
}

/** Covers the ellipse outline where the tail joins, like the server's seam polygon. */
function seam(w: number, h: number, tip: Pt): Partial<Konva.LineConfig> {
  const [ax, ay, , , bx, by] = tailPoints(w, h, tip);
  const mx = (ax + bx) / 2;
  const my = (ay + by) / 2;
  const shrink = (x: number, y: number): Pt => [mx + (x - mx) * 0.78, my + (y - my) * 0.78];
  const inner = [
    ...shrink(ax, ay),
    mx + (tip[0] - mx) * 0.3,
    my + (tip[1] - my) * 0.3,
    ...shrink(bx, by),
  ];
  return { points: inner };
}

function wordBaseline(
  ctx: CanvasRenderingContext2D,
  size: number,
  vertical: boolean,
  bold: boolean,
) {
  const ascent = ctx.measureText('国').fontBoundingBoxAscent;
  ctx.textBaseline = 'middle';
  const metrics = ctx.measureText('国');
  if (!Number.isFinite(ascent)) return Math.round(size * (vertical ? 0.13 : 0.18));
  if (vertical)
    return Math.ceil((metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2);
  // The compositor rounds the ascent up. Measure it at a large em before rounding
  // so that the browser's own pixel snapping isn't applied a second time.
  const offset = ascent - metrics.fontBoundingBoxAscent;
  ctx.textBaseline = 'alphabetic';
  ctx.font = `${bold ? 'bold ' : ''}1000px ${FAMILY}`;
  const top = Math.ceil((ctx.measureText('国').fontBoundingBoxAscent * size) / 1000);
  // Keep the half pixel for boxes with an odd height and an even line count.
  return top - size * (0.5 + 0.12) - offset;
}

function Words(props: { layer: LetteringLayer; w: number; h: number; stripWidth: number }) {
  const { layer, w, h, stripWidth } = props;
  const { kind, text, size, vertical, generated } = wordBox(layer, stripWidth);
  const bold = kind === 'caption';
  const { rows, width, baseline } = useMemo(() => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    const measure = measureWords(ctx, size, bold);
    const rows = letterRows(
      { kind, text, vertical, generated, size, gap: FONT.gap, w, h, stripWidth },
      measure,
    );
    // No second browser wrap, even when a hand-sized box is smaller than its contents.
    const width = vertical
      ? w
      : rows.reduce((max, row) => Math.max(max, Math.ceil(ctx.measureText(row).width) + 2), w);
    return { rows, width, baseline: wordBaseline(ctx, size, vertical, bold) };
  }, [bold, size, text, kind, generated, vertical, w, h, stripWidth]);
  const common = {
    align: 'center',
    fontSize: size,
    fontFamily: FAMILY,
    fill: bold ? '#fff' : '#000',
    wrap: 'none',
    listening: false,
  };
  if (vertical) {
    const cols = rows.map((col) => Array.from(col));
    return (
      <>
        {cellCenters(cols, [w / 2, h / 2], size, FONT.gap).map((c, i) => (
          <Text
            key={i}
            {...common}
            text={c.ch}
            x={c.x - size}
            width={size * 2}
            y={c.y - size / 2 + baseline}
          />
        ))}
      </>
    );
  }
  const stride = size + FONT.gap;
  return (
    <Text
      {...common}
      text={rows.join('\n')}
      x={(w - width) / 2}
      width={width}
      y={(h - rows.length * stride) / 2 + baseline}
      lineHeight={stride / size}
      fontStyle={bold ? 'bold' : 'normal'}
    />
  );
}

export function Sfx(props: { layer: LetteringLayer }) {
  const { layer } = props;
  const style = layer.style ?? DEFAULT_STYLE;
  const glyphs = glyphLayout(layer.text, fontSize(layer), style, layer.vertical);
  const [hw, hh] = extent(glyphs, style.stroke_width);
  return (
    <>
      <Rect x={-hw} y={-hh} width={hw * 2} height={hh * 2} fill="transparent" />
      {glyphs.map((g, i) => {
        const cell = g.size * 1.6;
        return (
          <Text
            key={i}
            text={g.ch}
            x={g.x}
            y={g.y}
            offsetX={cell / 2}
            offsetY={cell / 2}
            width={cell}
            height={cell}
            rotation={g.angle}
            align="center"
            verticalAlign="middle"
            fontSize={g.size}
            fontFamily={FAMILY}
            fontStyle="bold"
            fill={style.fill}
            stroke={style.stroke_width ? style.stroke : undefined}
            strokeWidth={style.stroke_width * 2}
            fillAfterStrokeEnabled
            lineJoin="round"
            listening={false}
          />
        );
      })}
    </>
  );
}

export function Letter(props: {
  layer: LetteringLayer;
  stripWidth: number;
  selected: boolean;
  tailHandle?: RefObject<Konva.Circle | null>;
  onSelect: (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => void;
  onChange: (patch: Partial<LetteringLayer>) => void;
}) {
  const { layer } = props;
  const [preview, setPreview] = useState<Box | null>(null);
  const body = useRef<Konva.Group>(null);
  const [liveTip, setLiveTip] = useState<Pt | null>(null);
  const [x0, y0, x1, y1] = layer.box as Box;
  useEffect(() => {
    const handle = props.tailHandle?.current;
    if (handle && body.current && layer.tail_to)
      return followBubble(body.current, handle, [x0, y0], layer.tail_to as Pt, setLiveTip);
  }, [props.tailHandle, layer.tail_to, x0, y0]);
  const w = x1 - x0;
  const h = y1 - y0;
  const id = `letter-${layer.id}`;
  const common = {
    name: 'canvas-art',
    draggable: true,
    onMouseDown: props.onSelect,
    onTap: props.onSelect,
  };
  const shift = (dx: number, dy: number) => {
    const moved: Partial<LetteringLayer> = { box: [x0 + dx, y0 + dy, x1 + dx, y1 + dy] };
    if (layer.tail_to) moved.tail_to = [layer.tail_to[0] + dx, layer.tail_to[1] + dy];
    return moved;
  };
  if (layer.kind === 'sfx') {
    const style = layer.style ?? DEFAULT_STYLE;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    return (
      <Group
        {...common}
        id={id}
        x={cx}
        y={cy}
        rotation={style.rotation}
        onDragEnd={(e) => {
          if (commitDrag(e, cx, cy)) props.onChange(shift(e.target.x() - cx, e.target.y() - cy));
        }}
        onTransformEnd={(e) => {
          if (!commitTransform(e, cx, cy, style.rotation)) return;
          const n = e.target;
          const k = Math.max(0.2, (Math.abs(n.scaleX()) + Math.abs(n.scaleY())) / 2);
          const rotation = Math.round(((n.rotation() + 540) % 360) - 180);
          n.scale({ x: 1, y: 1 });
          const size = Math.round(
            Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, fontSize(layer) * k)),
          );
          const half = [(w / 2) * k, (h / 2) * k];
          props.onChange({
            font_size: size,
            style: { ...style, rotation },
            box: [n.x() - half[0], n.y() - half[1], n.x() + half[0], n.y() + half[1]],
          });
        }}
      >
        <Sfx layer={layer} />
        {props.selected ? (
          <Rect
            x={-w / 2}
            y={-h / 2}
            width={w}
            height={h}
            stroke="#3f7550"
            strokeWidth={2}
            dash={[4, 4]}
            listening={false}
          />
        ) : null}
      </Group>
    );
  }
  const draft =
    preview || liveTip
      ? { ...layer, box: preview ?? layer.box, tail_to: liveTip ?? layer.tail_to }
      : layer;
  const [left, top, right, bottom] = draft.box;
  const width = right - left;
  const height = bottom - top;
  return (
    <Group
      {...common}
      ref={body}
      x={x0}
      y={y0}
      onDragEnd={(e) => {
        if (commitDrag(e, x0, y0)) props.onChange(shift(e.target.x() - x0, e.target.y() - y0));
      }}
    >
      <Group x={left - x0} y={top - y0}>
        <Bubble layer={draft} w={width} h={height} />
        <Words layer={draft} w={width} h={height} stripWidth={props.stripWidth} />
        {props.selected ? (
          <Rect width={width} height={height} stroke="#3f7550" strokeWidth={2} dash={[4, 4]} />
        ) : null}
        {layer.bridge_to ? (
          <Rect
            width={width}
            height={height}
            stroke="#2f6c9e"
            strokeWidth={1}
            dash={[2, 6]}
            listening={false}
          />
        ) : null}
      </Group>
      {/* Attach the transformer to the saved frame. Its tail and overflowing words
          can reach far outside that frame and must never scale with the handles. */}
      {props.selected ? (
        <Rect
          id={id}
          width={w}
          height={h}
          listening={false}
          onTransform={(e) => setPreview(resizedLetterBox(layer.box as Box, e.target))}
          onTransformEnd={(e) => {
            setPreview(null);
            if (!commitTransform(e, 0, 0)) return;
            const box = resizedLetterBox(layer.box as Box, e.target);
            e.target.setAttrs({ x: 0, y: 0, scaleX: 1, scaleY: 1 });
            props.onChange({ box });
          }}
        />
      ) : null}
    </Group>
  );
}

/** Draggable tail tip, shown while a speech / thought bubble is selected. */
export function TailHandle(props: {
  handle: RefObject<Konva.Circle | null>;
  tip: Pt;
  onChange: (tip: Pt) => void;
}) {
  return (
    <Circle
      ref={props.handle}
      name="canvas-tail"
      x={props.tip[0]}
      y={props.tip[1]}
      radius={9}
      fill="#3f7550"
      stroke="#fff"
      strokeWidth={2}
      draggable
      onDragEnd={(e) => {
        if (!commitDrag(e, props.tip[0], props.tip[1])) return;
        const x = Math.round(e.target.x());
        const y = Math.round(e.target.y());
        e.target.position({ x, y });
        if (x !== props.tip[0] || y !== props.tip[1]) props.onChange([x, y]);
      }}
    />
  );
}
