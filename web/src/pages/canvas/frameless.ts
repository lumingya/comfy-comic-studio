import type { previewCrop } from './crop';

// Pillow blurs an inset rectangle with sigma = fade / 2. These are samples of its
// edge profile, every quarter of the inset. Mirroring it gives two soft edges.
const ALPHA = [0.022, 0.067, 0.166, 0.318, 0.5, 0.682, 0.834, 0.933, 0.978, 0.997, 1];

function fadeAxis(gradient: CanvasGradient, length: number, fade: number) {
  for (const [i, opacity] of ALPHA.entries()) {
    const offset = (i * fade) / (4 * length);
    if (offset > 0.5) break;
    const color = `rgba(0,0,0,${opacity})`;
    gradient.addColorStop(offset, color);
    if (offset < 0.5) gradient.addColorStop(1 - offset, color);
  }
  return gradient;
}

/** Fade the cropped image itself so overlapping artwork and gradients show through.
 * Composite on a private surface: destination-in on the stage would erase earlier panels.
 */
export function framelessPreview(
  image: HTMLImageElement,
  crop: ReturnType<typeof previewCrop>,
  width: number,
  height: number,
) {
  const short = Math.round(Math.min(width, height));
  const fade = Math.min(Math.max(8, Math.floor(short / 10)), Math.floor(short / 4));
  if (!fade) return;

  // Bound both axes by the decoded preview limit and the largest on-screen zoom.
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(1200, Math.ceil(width * 1.5));
  canvas.height = Math.min(1200, Math.ceil(height * 1.5));
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, w, h);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = fadeAxis(ctx.createLinearGradient(0, 0, w, 0), width, fade);
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = fadeAxis(ctx.createLinearGradient(0, 0, 0, h), height, fade);
  ctx.fillRect(0, 0, w, h);
  return canvas;
}
