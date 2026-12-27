import { useMemo } from 'react';
import { Group, Image as KImage, Rect } from 'react-konva';
import type { Panel } from '../../api/types';
import { cropFor, framingFor, previewCrop, type Box } from './crop';
import { commitDrag, commitTransform } from './canvasTransform';
import { framelessPreview } from './frameless';

export function PanelImage(props: {
  id: string;
  box: Box;
  panel: Panel | undefined;
  image: HTMLImageElement | undefined;
  crop: Box | undefined;
  selected: boolean;
  onSelect: () => void;
  onChange: (box: Box, crop?: Box) => void;
}) {
  const { image, box: frame, crop: savedCrop } = props;
  const [x0, y0, x1, y1] = frame;
  const w = x1 - x0;
  const h = y1 - y0;
  const mode = props.panel?.width_mode ?? 'full';
  const artwork = useMemo(() => {
    if (!image) return;
    const source = previewCrop(image, frame, savedCrop);
    const faded = mode === 'frameless' && framelessPreview(image, source, w, h);
    return faded ? { image: faded } : { image, crop: source };
  }, [image, frame, savedCrop, mode, w, h]);
  return (
    <Group
      id={`panel-${props.id}`}
      name="canvas-art"
      x={x0}
      y={y0}
      draggable={!!image}
      onMouseDown={props.onSelect}
      onTap={props.onSelect}
      onDragEnd={(e) => {
        if (!commitDrag(e, x0, y0) || !image) return;
        props.onChange([e.target.x(), e.target.y(), e.target.x() + w, e.target.y() + h]);
      }}
      onTransformEnd={(e) => {
        if (!commitTransform(e, x0, y0) || !image) return;
        const n = e.target;
        const nw = Math.max(40, w * n.scaleX());
        const nh = Math.max(40, h * n.scaleY());
        n.scale({ x: 1, y: 1 });
        const box: Box = [n.x(), n.y(), n.x() + nw, n.y() + nh];
        const crop = savedCrop
          ? cropFor(image, box, framingFor(image, frame, savedCrop))
          : undefined;
        props.onChange(box, crop);
      }}
    >
      {artwork ? (
        <KImage {...artwork} width={w} height={h} />
      ) : (
        <Rect width={w} height={h} fill="#d9ddd6" />
      )}
      {mode === 'inset' ? <Rect width={w} height={h} stroke="#000" strokeWidth={3} /> : null}
      {props.selected ? (
        <Rect width={w} height={h} stroke="#3f7550" strokeWidth={4} dash={[10, 6]} />
      ) : null}
    </Group>
  );
}
