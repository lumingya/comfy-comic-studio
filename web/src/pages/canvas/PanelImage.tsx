import { Group, Image as KImage, Rect } from 'react-konva';
import type { Panel } from '../../api/types';
import { css, type RGB } from './backdrop';
import { cropFor, framingFor, previewCrop } from './crop';
import { commitTransform } from './canvasTransform';

type Box = [number, number, number, number];

/** Four gradient strips that dissolve a frameless panel into the track colour around it. */
function Fades(props: { w: number; h: number; top: RGB; bottom: RGB }) {
  const { w, h } = props;
  const f = Math.max(8, Math.min(w, h) / 10);
  const clear = (c: RGB) => `rgba(${c[0]},${c[1]},${c[2]},0)`;
  const strip = (x: number, y: number, sw: number, sh: number, dir: 'v' | 'h', c: RGB) => (
    <Rect
      x={x}
      y={y}
      width={sw}
      height={sh}
      listening={false}
      fillLinearGradientStartPoint={{ x: 0, y: 0 }}
      fillLinearGradientEndPoint={dir === 'v' ? { x: 0, y: sh } : { x: sw, y: 0 }}
      fillLinearGradientColorStops={[0, css(c), 1, clear(c)]}
    />
  );
  const mid = props.top.map((v, k) => Math.round((v + props.bottom[k]) / 2)) as RGB;
  return (
    <>
      {strip(0, 0, w, f, 'v', props.top)}
      <Rect
        x={0}
        y={h - f}
        width={w}
        height={f}
        listening={false}
        fillLinearGradientStartPoint={{ x: 0, y: f }}
        fillLinearGradientEndPoint={{ x: 0, y: 0 }}
        fillLinearGradientColorStops={[0, css(props.bottom), 1, clear(props.bottom)]}
      />
      {strip(0, 0, f, h, 'h', mid)}
      <Rect
        x={w - f}
        y={0}
        width={f}
        height={h}
        listening={false}
        fillLinearGradientStartPoint={{ x: f, y: 0 }}
        fillLinearGradientEndPoint={{ x: 0, y: 0 }}
        fillLinearGradientColorStops={[0, css(mid), 1, clear(mid)]}
      />
    </>
  );
}

export function PanelImage(props: {
  id: string;
  box: Box;
  panel: Panel | undefined;
  image: HTMLImageElement | undefined;
  crop: Box | undefined;
  selected: boolean;
  edge: { top: RGB; bottom: RGB };
  onSelect: () => void;
  onChange: (box: Box, crop?: Box) => void;
}) {
  const { image } = props;
  const [x0, y0, x1, y1] = props.box;
  const w = x1 - x0;
  const h = y1 - y0;
  const mode = props.panel?.width_mode ?? 'full';
  const crop = image && previewCrop(image, props.box, props.crop);
  return (
    <Group
      id={`panel-${props.id}`}
      name="canvas-art"
      x={x0}
      y={y0}
      draggable={!!image}
      onMouseDown={props.onSelect}
      onTap={props.onSelect}
      onDragEnd={(e) =>
        image && props.onChange([e.target.x(), e.target.y(), e.target.x() + w, e.target.y() + h])
      }
      onTransformEnd={(e) => {
        if (!commitTransform(e, x0, y0) || !image) return;
        const n = e.target;
        const nw = Math.max(40, w * n.scaleX());
        const nh = Math.max(40, h * n.scaleY());
        n.scale({ x: 1, y: 1 });
        const box: Box = [n.x(), n.y(), n.x() + nw, n.y() + nh];
        const crop = props.crop
          ? cropFor(image, box, framingFor(image, props.box, props.crop))
          : undefined;
        props.onChange(box, crop);
      }}
    >
      {image ? (
        <KImage image={image} width={w} height={h} crop={crop ?? undefined} />
      ) : (
        <Rect width={w} height={h} fill="#d9ddd6" />
      )}
      {mode === 'frameless' ? <Fades w={w} h={h} {...props.edge} /> : null}
      {mode === 'inset' ? <Rect width={w} height={h} stroke="#000" strokeWidth={3} /> : null}
      {props.selected ? (
        <Rect width={w} height={h} stroke="#3f7550" strokeWidth={4} dash={[10, 6]} />
      ) : null}
    </Group>
  );
}
