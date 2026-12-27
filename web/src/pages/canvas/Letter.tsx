import type Konva from 'konva';
import { useMemo } from 'react';
import { Circle, Ellipse, Group, Line, Rect, Text } from 'react-konva';
import type { LetteringLayer } from '../../api/types';
import { DEFAULT_STYLE, extent, glyphLayout } from './sfx';
import { cellCenters, supportsVertical } from './vertical';
import { letterRows } from './letterRows';
import { commitDrag, commitTransform } from './canvasTransform';

type Box = [number, number, number, number];
type Pt = [number, number];

/** Server `layout.Style` defaults, so the canvas previews at export size. */
export const FONT = { text: 27, caption: 22, sfx: 43, gap: 7 };
export const FAMILY = "'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', sans-serif";

export function fontSize(layer: LetteringLayer): number {
  if (layer.font_size) return layer.font_size;
  return layer.kind === 'caption' ? FONT.caption : layer.kind === 'sfx' ? FONT.sfx : FONT.text;
}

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
  const { kind, text } = layer;
  const size = fontSize(layer);
  const bold = kind === 'caption';
  const vertical = layer.vertical && supportsVertical(kind);
  const generated = layer.source_text != null && !layer.manual_text;
  const { rows, width, baseline } = useMemo(() => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = `${bold ? 'bold ' : ''}${size}px ${FAMILY}`;
    // Match the compositor's 1/64 px glyph advances before rounding to pixel positions.
    const advances = new Map<string, number>();
    const measure = (s: string) => {
      let length = 0;
      for (const ch of s) {
        if (!advances.has(ch)) {
          const advance = Math.round(ctx.measureText(ch).width * 64) / 64;
          advances.set(ch, Math.round(advance));
        }
        length += advances.get(ch)!;
      }
      return length;
    };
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
  onSelect: (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => void;
  onChange: (patch: Partial<LetteringLayer>) => void;
}) {
  const { layer } = props;
  const [x0, y0, x1, y1] = layer.box as Box;
  const w = x1 - x0;
  const h = y1 - y0;
  const common = {
    id: `letter-${layer.id}`,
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
          const size = Math.round(Math.min(200, Math.max(10, fontSize(layer) * k)));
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
  return (
    <Group
      {...common}
      x={x0}
      y={y0}
      onDragEnd={(e) => {
        if (commitDrag(e, x0, y0)) props.onChange(shift(e.target.x() - x0, e.target.y() - y0));
      }}
      onTransformEnd={(e) => {
        if (!commitTransform(e, x0, y0)) return;
        const n = e.target;
        const nw = Math.max(24, w * n.scaleX());
        const nh = Math.max(24, h * n.scaleY());
        n.scale({ x: 1, y: 1 });
        props.onChange({ box: [n.x(), n.y(), n.x() + nw, n.y() + nh] });
      }}
    >
      <Bubble layer={layer} w={w} h={h} />
      <Words layer={layer} w={w} h={h} stripWidth={props.stripWidth} />
      {props.selected ? (
        <Rect width={w} height={h} stroke="#3f7550" strokeWidth={2} dash={[4, 4]} />
      ) : null}
      {layer.bridge_to ? (
        <Rect
          width={w}
          height={h}
          stroke="#2f6c9e"
          strokeWidth={1}
          dash={[2, 6]}
          listening={false}
        />
      ) : null}
    </Group>
  );
}

/** Draggable tail tip, shown while a speech / thought bubble is selected. */
export function TailHandle(props: { tip: Pt; onChange: (tip: Pt) => void }) {
  return (
    <Circle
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
        props.onChange([Math.round(e.target.x()), Math.round(e.target.y())]);
      }}
    />
  );
}
