import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readingPanelUrl, readingStripUrl } from '../../api/production';
import i18n from '../../i18n';
import { ReaderImage } from './ReaderImage';

const revision = 'revision #1 & width=1';
const panel = {
  src: readingPanelUrl('ep 1', 'p/2', revision),
  alt: '画面',
  label: '第 2 幕',
};
const image = () => screen.getByAltText<HTMLImageElement>(panel.alt);
const retry = () => screen.getByRole('button', { name: '重新载入' });

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('ReaderImage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('offers a reload without interrupting a late success or retrying automatically', () => {
    const onReady = vi.fn();
    render(<ReaderImage {...panel} onReady={onReady} />);
    const original = image();
    advance(349);
    expect(screen.queryByRole('status')).toBeNull();
    advance(1);
    expect(screen.getByRole('status')).toHaveTextContent('第 2 幕 正在载入画面…');
    advance(9_649);
    expect(screen.queryByRole('button')).toBeNull();
    advance(1);
    expect(screen.getByRole('status')).toHaveTextContent(i18n.t('reader.imageSlow'));
    expect(retry()).toHaveAttribute('aria-description', panel.label);
    advance(60_000);
    expect(image()).toBe(original);
    expect(original).toHaveAttribute('src', panel.src);
    expect(onReady).not.toHaveBeenCalled();
    fireEvent.load(original);
    expect(original).toBeVisible();
    expect(onReady).toHaveBeenCalledExactlyOnceWith(original);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([panel.src, readingStripUrl('ep 1', revision)])(
    'keeps the encoded URL and restarts the clock on manual reloading of %s',
    (src) => {
      const onReady = vi.fn();
      render(
        <div tabIndex={-1}>
          <ReaderImage {...panel} src={src} width={800} height={1200} onReady={onReady} />
        </div>,
      );
      const original = image();
      advance(10_000);
      retry().focus();
      fireEvent.click(retry());
      const next = image();
      expect(next).not.toBe(original);
      expect(next.parentElement).toHaveFocus();
      expect(next).toHaveStyle({ aspectRatio: '800 / 1200' });
      expect(next).toHaveAttribute('src', src + '&retry=1');
      expect(new URL(next.src).searchParams.get('revision')).toBe(revision);
      fireEvent.load(original);
      fireEvent.error(original);
      expect(screen.getByRole('status')).toHaveTextContent('正在载入画面…');
      advance(9_999);
      expect(screen.queryByRole('button')).toBeNull();
      advance(1);
      fireEvent.click(retry());
      const latest = image();
      expect(latest).toHaveAttribute('src', src + '&retry=2');
      fireEvent.load(latest);
      fireEvent.error(next);
      fireEvent.load(next);
      expect(latest).toBeVisible();
      expect(onReady).toHaveBeenCalledExactlyOnceWith(latest);
      expect(screen.queryByRole('status')).toBeNull();
    },
  );

  it('resets the timer on revision changes and still handles failures immediately', () => {
    const onReady = vi.fn();
    const { rerender } = render(<ReaderImage {...panel} onReady={onReady} />);
    const previous = image();
    advance(9_999);
    const src = readingPanelUrl('ep 1', 'p/2', 'new');
    rerender(<ReaderImage {...panel} src={src} onReady={onReady} />);
    fireEvent.load(previous);
    advance(1);
    expect(screen.queryByRole('status')).toBeNull();
    expect(onReady).not.toHaveBeenCalled();
    fireEvent.error(image());
    expect(screen.getByRole('status')).toHaveTextContent('画面未能载入');
    fireEvent.click(retry());
    expect(image()).toHaveAttribute('src', src + '&retry=1');
    fireEvent.load(image());
    advance(10_000);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('counts only an uninterrupted visible stay on a stage, preserving the lazy request', () => {
    const page = (current: boolean) => (
      <ReaderImage {...panel} staged current={current} loading="lazy" onReady={vi.fn()} />
    );
    const { rerender } = render(page(false));
    const preload = image();
    advance(70_000);
    expect(screen.queryByRole('status')).toBeNull();
    rerender(page(true));
    advance(9_999);
    rerender(page(false));
    advance(70_000);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(page(true));
    advance(9_999);
    expect(screen.queryByRole('button')).toBeNull();
    advance(1);
    expect(retry()).toBeVisible();
    expect(image()).toBe(preload);
    expect(preload).toHaveAttribute('loading', 'lazy');
    expect(preload).toHaveAttribute('src', panel.src);
  });

  it('starts the clock for a neighbouring scrolling page only when it enters the viewport', () => {
    let notify: (entries: { isIntersecting: boolean }[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof notify) {
          notify = callback;
        }
        observe = vi.fn();
        disconnect = disconnect;
      },
    );
    render(<ReaderImage {...panel} current={false} loading="lazy" onReady={vi.fn()} />);
    const preload = image();
    advance(70_000);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => notify([{ isIntersecting: true }]));
    advance(350);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'off');
    expect(screen.queryByRole('button')).toBeNull();
    advance(9_650);
    expect(retry()).toBeVisible();
    expect(image()).toBe(preload);
    fireEvent.load(preload);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
