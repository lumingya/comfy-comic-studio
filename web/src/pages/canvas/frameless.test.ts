import { afterEach, describe, expect, it, vi } from 'vitest';
import { framelessPreview } from './frameless';

const image = new Image();
const crop = { x: 52, y: 74, width: 576, height: 432 };

function recordMask() {
  const gradients: [number, number][][] = [];
  const ctx = {
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    globalCompositeOperation: 'source-over',
    createLinearGradient: () => {
      const stops: [number, number][] = [];
      gradients.push(stops);
      return {
        addColorStop(position: number, color: string) {
          stops.push([position, Number(color.slice(color.lastIndexOf(',') + 1, -1))]);
        },
      };
    },
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  return { ctx, gradients };
}

afterEach(() => vi.restoreAllMocks());

describe('frameless panel preview', () => {
  it('masks only the chosen source rectangle, on a surface bounded by preview resolution', () => {
    const { ctx, gradients } = recordMask();
    const preview = framelessPreview(image, crop, 2400, 1800);
    expect([preview?.width, preview?.height]).toEqual([1200, 1200]);
    expect(ctx.drawImage).toHaveBeenCalledWith(image, 52, 74, 576, 432, 0, 0, 1200, 1200);
    expect(ctx.globalCompositeOperation).toBe('destination-in');
    expect(ctx.fillRect).toHaveBeenCalledTimes(2);
    expect(gradients[0]).toContainEqual([180 / 2400, 0.5]);
    expect(gradients[1]).toContainEqual([1 - 180 / 1800, 0.5]);
  });

  it('keeps the centre of a 16 px panorama visible and matches both Pillow fade shoulders', () => {
    const { gradients } = recordMask();
    framelessPreview(image, crop, 160, 16);
    const stops = gradients[1].sort(([a], [b]) => a - b);
    const samples = [11, 28, 59, 103, 152, 196, 227, 243]; // frameless_mask((160, 16)), x=80
    for (const [i, expected] of [...samples, ...samples.slice().reverse()].entries()) {
      const y = (i + 0.5) / 16;
      const j = stops.findIndex(([at]) => at >= y);
      const [start, left] = stops[j - 1];
      const [end, right] = stops[j];
      const opacity = left + ((y - start) / (end - start)) * (right - left);
      expect(Math.abs(opacity * 255 - expected)).toBeLessThan(6);
    }
  });

  it('leaves tiny manual boxes and unavailable drawing contexts on the original image', () => {
    const get = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    expect(framelessPreview(image, crop, 2, 40)).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(framelessPreview(image, crop, 400, 300)).toBeUndefined();
  });
});
