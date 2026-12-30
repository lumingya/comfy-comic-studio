export type Box = [number, number, number, number];
export interface ImageSize {
  width: number;
  height: number;
}
export interface Framing {
  zoom: number;
  x: number;
  y: number;
}
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

// imaging.crop_box removes 30% of the vertical excess at the top, leaving more headroom.
export const AUTO_TOP = 0.3;

/** Place a full image inside the saved panel, using the same crop as the strip renderer. */
export function panelPreview(box?: readonly number[], crop?: readonly number[]) {
  if (!box) return;
  const [x0, y0, x1, y1] = box;
  const ratio = (x1 - x0) / (y1 - y0);
  const [left, top, right, bottom] = crop ?? [0, 0, 1, 1];
  if (!(x1 > x0 && y1 > y0 && Number.isFinite(ratio) && right > left && bottom > top)) return;
  return {
    ratio,
    imageStyle: {
      objectFit: crop ? ('fill' as const) : ('cover' as const),
      objectPosition: `50% ${AUTO_TOP * 100}%`,
      width: `${100 / (right - left)}%`,
      height: `${100 / (bottom - top)}%`,
      left: `${(-100 * left) / (right - left)}%`,
      top: `${(-100 * top) / (bottom - top)}%`,
    },
  };
}

function fit(size: ImageSize, box: Box) {
  const ratio = (box[2] - box[0]) / (box[3] - box[1]);
  const width = Math.min(size.width, size.height * ratio);
  return [width / size.width, width / ratio / size.height];
}

/** A crop at the panel's aspect ratio: zoom never stretches the artwork. */
export function cropFor(size: ImageSize, box: Box, framing: Framing): Box {
  const [baseW, baseH] = fit(size, box);
  const zoom = clamp(framing.zoom, 1, 8);
  const w = baseW / zoom;
  const h = baseH / zoom;
  const x = (1 - w) * clamp(framing.x, 0, 1);
  const y = (1 - h) * clamp(framing.y, 0, 1);
  return [x, y, x + w, y + h];
}

export function framingFor(size: ImageSize, box: Box, crop?: Box): Framing {
  const [baseW, baseH] = fit(size, box);
  if (!crop) return { zoom: 1, x: 0.5, y: baseH < 1 - 1e-6 ? AUTO_TOP : 0.5 };
  const w = crop[2] - crop[0];
  const h = crop[3] - crop[1];
  return {
    zoom: clamp(Math.min(baseW / w, baseH / h), 1, 8),
    x: w < 1 ? clamp(crop[0] / (1 - w), 0, 1) : 0.5,
    y: h < 1 ? clamp(crop[1] / (1 - h), 0, 1) : 0.5,
  };
}

/** The preview may be downscaled. Express the saved crop in the decoded image's pixels. */
export function previewCrop(size: ImageSize, box: Box, crop?: Box) {
  const [x0, y0, x1, y1] = crop ?? cropFor(size, box, framingFor(size, box));
  return {
    x: x0 * size.width,
    y: y0 * size.height,
    width: (x1 - x0) * size.width,
    height: (y1 - y0) * size.height,
  };
}
