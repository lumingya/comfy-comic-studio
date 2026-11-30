import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Vitest runs in Node; the browser app intentionally omits Node type declarations.
import { readFileSync } from 'node:fs';
import { ThemeBackdrop } from './themeBackdrop';
import { useWallpaperOcclusion } from './wallpaperOcclusion';
import { raw } from '../api/client';
import { mockFetch } from '../test/utils';

function styleBlock(stylesheet: string, selector: string): string {
  const start = stylesheet.indexOf(selector);
  expect(start, `expected a CSS rule for ${selector}`).toBeGreaterThanOrEqual(0);
  const open = stylesheet.indexOf('{', start);
  const close = stylesheet.indexOf('}', open);
  return stylesheet.slice(open, close);
}

const classicStyles = readFileSync('src/styles/classic.css', 'utf8');
const pagesStyles = readFileSync('src/styles/pages.css', 'utf8');
const studioStyles = readFileSync('src/styles/studio.css', 'utf8');

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('theme image motion', () => {
  it('keeps high-frequency chip, status, and reader surfaces free of backdrop blur', () => {
    const highFrequencyRules = [
      styleBlock(classicStyles, '.glass-chip,'),
      styleBlock(pagesStyles, '.work-status'),
      styleBlock(studioStyles, '.reader-tools'),
    ];

    for (const rule of highFrequencyRules) {
      expect(rule).not.toMatch(/backdrop-filter\s*:/i);
    }
  });

  it('pauses animated images while preserving static image backgrounds', () => {
    const { rerender } = render(
      <ThemeBackdrop
        background={{
          kind: 'image',
          url: '/animated.gif',
          opacity: 0.4,
          animated: true,
          mime_type: 'image/gif',
        }}
        opacity={0.4}
        paused
      />,
    );
    expect(document.body.querySelector('.theme-backdrop img')).toBeNull();

    rerender(
      <ThemeBackdrop
        background={{
          kind: 'image',
          url: '/static.png',
          opacity: 0.4,
          animated: false,
          mime_type: 'image/png',
        }}
        opacity={0.4}
        paused
      />,
    );
    expect(document.body.querySelector('.theme-backdrop img')).toHaveAttribute(
      'src',
      '/static.png',
    );
  });

  it('autoplays muted video, loops it, and restarts if playback ends', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const { unmount } = render(
      <ThemeBackdrop
        background={{
          kind: 'video',
          url: '/wallpaper.mp4',
          opacity: 0.4,
          animated: false,
          mime_type: 'video/mp4',
        }}
        opacity={0.4}
        paused={false}
      />,
    );
    const video = document.body.querySelector<HTMLVideoElement>('.theme-backdrop video')!;
    expect(video).toHaveProperty('muted', true);
    expect(video).toHaveProperty('loop', true);
    expect(video).toHaveProperty('autoplay', true);
    expect(video).toHaveAttribute('playsinline');
    expect(play).toHaveBeenCalled();

    const initialCalls = play.mock.calls.length;
    video.dispatchEvent(new Event('ended'));
    expect(play.mock.calls.length).toBeGreaterThan(initialCalls);
    unmount();
    expect(video).not.toHaveAttribute('src');
    expect(video.paused).toBe(true);
    play.mockRestore();
  });

  it.each(['before', 'after'])(
    'recovers a video error delivered %s the activation response without a reload loop',
    async (timing) => {
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      const calls = mockFetch({
        'POST /api/extensions/demo/enable': {},
        'GET /wallpaper.mp4': new Response('frame'),
      });
      const { unmount } = render(
        <ThemeBackdrop
          background={{
            kind: 'video',
            url: '/wallpaper.mp4',
            opacity: 0.4,
            animated: false,
            mime_type: 'video/mp4',
          }}
          opacity={0.4}
          paused={false}
        />,
      );
      const video = document.body.querySelector<HTMLVideoElement>('.theme-backdrop video')!;
      await act(async () => {
        await raw('/api/extensions/demo/enable', { method: 'POST' });
      });
      expect(load).not.toHaveBeenCalled();

      const failVideo = () =>
        Object.defineProperty(video, 'error', { configurable: true, value: { code: 2 } });
      if (timing === 'before') failVideo();
      await act(async () => {
        await raw('/api/extensions/demo/enable', { method: 'POST' });
      });
      if (timing === 'after') {
        expect(load).not.toHaveBeenCalled();
        failVideo();
        fireEvent.error(video);
      }
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
      fireEvent.error(video);
      expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
      unmount();
      const afterUnmount = load.mock.calls.length;
      await raw('/api/extensions/demo/enable', { method: 'POST' });
      expect(load).toHaveBeenCalledTimes(afterUnmount);
    },
  );

  it.each([
    [false, 'before'],
    [false, 'after'],
    [true, 'before'],
    [true, 'after'],
  ] as const)(
    'recovers an image error (animated=%s) delivered %s activation without a reload loop',
    async (animated, timing) => {
      const response = new Response('frame');
      const cancel = vi.spyOn(response.body!, 'cancel');
      const calls = mockFetch({
        'POST /api/extensions/demo/enable': {},
        'GET /wallpaper.gif': response,
      });
      const { unmount } = render(
        <ThemeBackdrop
          background={{
            kind: 'image',
            url: '/wallpaper.gif',
            opacity: 0.4,
            animated,
            mime_type: 'image/gif',
          }}
          opacity={0.4}
          paused={false}
        />,
      );
      const image = document.body.querySelector<HTMLImageElement>('.theme-backdrop img')!;
      const source = vi.spyOn(image, 'src', 'set');
      if (timing === 'before') fireEvent.error(image);
      await act(async () => {
        await raw('/api/extensions/demo/enable', { method: 'POST' });
      });
      if (timing === 'after') {
        expect(source).not.toHaveBeenCalled();
        fireEvent.error(image);
      }
      await vi.waitFor(() => expect(source).toHaveBeenCalledExactlyOnceWith('/wallpaper.gif'));
      expect(cancel).toHaveBeenCalledOnce();
      const probe = vi
        .mocked(fetch)
        .mock.calls.find(([input]) => String(input).endsWith('/wallpaper.gif'))!;
      expect(new Request(probe[0], probe[1]).headers.get('Range')).toBe('bytes=0-0');
      fireEvent.error(image);
      expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
      unmount();
      await raw('/api/extensions/demo/enable', { method: 'POST' });
      expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'does not reload a healthy image (animated=%s) after activation',
    async (animated) => {
      const calls = mockFetch({ 'POST /api/extensions/demo/enable': {} });
      render(
        <ThemeBackdrop
          background={{
            kind: 'image',
            url: '/wallpaper.gif',
            opacity: 0.4,
            animated,
            mime_type: 'image/gif',
          }}
          opacity={0.4}
          paused={false}
        />,
      );
      const image = document.body.querySelector<HTMLImageElement>('.theme-backdrop img')!;
      const source = vi.spyOn(image, 'src', 'set');
      await act(async () => {
        await raw('/api/extensions/demo/enable', { method: 'POST' });
      });
      expect(source).not.toHaveBeenCalled();
      expect(calls.filter((call) => call.method === 'GET')).toEqual([]);
    },
  );

  it('does not loop when an image recovery probe finds an invalid file', async () => {
    const calls = mockFetch({
      'POST /api/extensions/demo/enable': {},
      'GET /missing.png': new Response('', { status: 404 }),
    });
    render(
      <ThemeBackdrop
        background={{
          kind: 'image',
          url: '/missing.png',
          opacity: 0.4,
          animated: false,
          mime_type: 'image/png',
        }}
        opacity={0.4}
        paused={false}
      />,
    );
    const image = document.body.querySelector<HTMLImageElement>('.theme-backdrop img')!;
    const source = vi.spyOn(image, 'src', 'set');
    fireEvent.error(image);
    await act(async () => {
      await raw('/api/extensions/demo/enable', { method: 'POST' });
    });
    await vi.waitFor(() => expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1));
    fireEvent.error(image);
    await act(async () => undefined);
    expect(source).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
  });

  it('cancels an image recovery probe on unmount without restoring its source', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const calls = mockFetch({
      'POST /api/extensions/demo/enable': {},
      'GET /wallpaper.png': () => pending,
    });
    const { unmount } = render(
      <ThemeBackdrop
        background={{
          kind: 'image',
          url: '/wallpaper.png',
          opacity: 0.4,
          animated: false,
          mime_type: 'image/png',
        }}
        opacity={0.4}
        paused={false}
      />,
    );
    const image = document.body.querySelector<HTMLImageElement>('.theme-backdrop img')!;
    const source = vi.spyOn(image, 'src', 'set');
    fireEvent.error(image);
    await act(async () => {
      await raw('/api/extensions/demo/enable', { method: 'POST' });
    });
    await vi.waitFor(() => expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1));
    const probe = vi
      .mocked(fetch)
      .mock.calls.find(([input]) => String(input).endsWith('/wallpaper.png'))!;
    expect(probe[1]?.signal?.aborted).toBe(false);
    unmount();
    expect(probe[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      finish(new Response('frame'));
      await pending;
    });
    expect(source).not.toHaveBeenCalled();
  });

  it.each(['before', 'after'])(
    'recovers a cold-start animated poster error delivered %s activation',
    async (timing) => {
      const poster = document.createElement('img');
      const source = vi.spyOn(poster, 'src', 'set');
      vi.stubGlobal(
        'Image',
        vi.fn(function () {
          return poster;
        }),
      );
      const drawImage = vi.fn();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage,
      } as unknown as CanvasRenderingContext2D);
      const calls = mockFetch({
        'POST /api/extensions/demo/enable': {},
        'GET /wallpaper.gif': new Response('frame'),
      });
      const { unmount } = render(
        <ThemeBackdrop
          background={{
            kind: 'image',
            url: '/wallpaper.gif',
            opacity: 0.4,
            animated: true,
            mime_type: 'image/gif',
          }}
          opacity={0.4}
          paused
        />,
      );
      expect(source).toHaveBeenCalledTimes(1);
      if (timing === 'before') fireEvent.error(poster);
      await act(async () => {
        await raw('/api/extensions/demo/enable', { method: 'POST' });
      });
      if (timing === 'after') {
        expect(source).toHaveBeenCalledTimes(1);
        fireEvent.error(poster);
      }
      await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(2));
      fireEvent.error(poster);
      expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
      Object.defineProperties(poster, {
        naturalWidth: { value: 640 },
        naturalHeight: { value: 480 },
      });
      fireEvent.load(poster);
      expect(drawImage).toHaveBeenCalledWith(poster, 0, 0, 640, 480);
      expect(document.body.querySelector('.theme-backdrop canvas')).toBeVisible();
      expect(document.body.querySelector('.theme-backdrop img')).toBeNull();
      unmount();
      await raw('/api/extensions/demo/enable', { method: 'POST' });
      expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
    },
  );

  it('retries muted autoplay when media becomes playable', () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValueOnce(new Error('media is not ready'))
      .mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const { unmount } = render(
      <ThemeBackdrop
        background={{
          kind: 'video',
          url: '/wallpaper.mp4',
          opacity: 0.4,
          animated: false,
          mime_type: 'video/mp4',
        }}
        opacity={0.4}
        paused={false}
      />,
    );
    const video = document.body.querySelector('.theme-backdrop video')!;
    expect(play).toHaveBeenCalledTimes(1);
    video.dispatchEvent(new Event('canplay'));
    expect(play).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('does not request playback while the background is paused', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const { unmount } = render(
      <ThemeBackdrop
        background={{
          kind: 'video',
          url: '/wallpaper.mp4',
          opacity: 0.4,
          animated: false,
          mime_type: 'video/mp4',
        }}
        opacity={0.4}
        paused
      />,
    );
    expect(play).not.toHaveBeenCalled();
    unmount();
    play.mockRestore();
  });

  it('updates playback rate and loop mode when preferences change', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const view = render(
      <ThemeBackdrop
        background={{
          kind: 'video',
          url: '/local-wallpaper.mp4',
          opacity: 0.4,
          animated: false,
          mime_type: 'video/mp4',
        }}
        opacity={0.4}
        paused={false}
        playbackRate={0.5}
        loop
      />,
    );
    const video = document.body.querySelector<HTMLVideoElement>('.theme-backdrop video')!;
    expect(video.playbackRate).toBe(0.5);
    view.rerender(
      <ThemeBackdrop
        background={{
          kind: 'video',
          url: '/local-wallpaper.mp4',
          opacity: 0.4,
          animated: false,
          mime_type: 'video/mp4',
        }}
        opacity={0.4}
        paused={false}
        playbackRate={2}
        loop={false}
      />,
    );
    expect(video.playbackRate).toBe(2);
    expect(video.loop).toBe(false);
    const playCalls = play.mock.calls.length;
    video.dispatchEvent(new Event('ended'));
    expect(play).toHaveBeenCalledTimes(playCalls);
    view.unmount();
    play.mockRestore();
  });

  it.each([30, 60, 180])(
    'pauses an animated wallpaper after %i idle seconds and resumes on activity',
    (idleTimeoutSeconds) => {
      vi.useFakeTimers();
      const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
      const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      const wallpaper = {
        kind: 'video',
        url: '/wallpaper.mp4',
        opacity: 0.4,
        animated: false,
        mime_type: 'video/mp4',
      } as const;
      const view = render(
        <ThemeBackdrop
          background={wallpaper}
          opacity={0.4}
          paused={false}
          idleTimeoutSeconds={idleTimeoutSeconds}
        />,
      );
      const video = document.querySelector<HTMLVideoElement>('.theme-backdrop video')!;
      expect(video.autoplay).toBe(true);
      act(() => vi.advanceTimersByTime(idleTimeoutSeconds * 1000 - 1));
      expect(video.autoplay).toBe(true);
      act(() => vi.advanceTimersByTime(1));
      expect(video.autoplay).toBe(false);
      expect(pause).toHaveBeenCalled();

      const playCalls = play.mock.calls.length;
      fireEvent.pointerMove(window);
      expect(video.autoplay).toBe(true);
      expect(play.mock.calls.length).toBeGreaterThan(playCalls);
      act(() => vi.advanceTimersByTime(idleTimeoutSeconds * 1000));
      expect(video.autoplay).toBe(false);
      fireEvent.keyDown(window, { key: 'ArrowDown' });
      expect(video.autoplay).toBe(true);
      view.unmount();
      vi.useRealTimers();
    },
  );

  it('keeps the paused video frame through focus, visibility and nested full-screen changes', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const wallpaper = {
      kind: 'video',
      url: '/wallpaper.mp4',
      opacity: 0.4,
      animated: false,
      mime_type: 'video/mp4',
    } as const;
    function Cover({ open }: { open: boolean }) {
      useWallpaperOcclusion(open);
      return null;
    }
    const renderTree = (first = false, second = false, pauseWhenUnfocused = true) => (
      <>
        <ThemeBackdrop
          background={wallpaper}
          opacity={0.4}
          paused={false}
          pauseWhenUnfocused={pauseWhenUnfocused}
        />
        <Cover open={first} />
        <Cover open={second} />
      </>
    );
    const view = render(renderTree());
    const video = document.querySelector<HTMLVideoElement>('.theme-backdrop video')!;
    video.currentTime = 3;
    expect(play).toHaveBeenCalled();
    fireEvent.blur(window);
    expect(video.autoplay).toBe(false);
    expect(pause).toHaveBeenCalled();
    expect(video.currentTime).toBe(3);

    view.rerender(renderTree(true, true));
    fireEvent.focus(window);
    view.rerender(renderTree(false, true));
    expect(video.autoplay).toBe(false);
    act(() => hidden.mockReturnValue(true));
    fireEvent(document, new Event('visibilitychange'));
    view.rerender(renderTree());
    expect(video.autoplay).toBe(false);
    act(() => hidden.mockReturnValue(false));
    fireEvent(document, new Event('visibilitychange'));
    expect(video.autoplay).toBe(true);
    expect(document.querySelector('.theme-backdrop video')).toBe(video);

    view.rerender(renderTree(false, false, false));
    fireEvent.blur(window);
    expect(video.autoplay).toBe(true);
    view.unmount();
  });

  it('retains an animated image poster after it removes the moving image', () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    render(
      <ThemeBackdrop
        background={{
          kind: 'image',
          url: '/animated.gif',
          opacity: 0.4,
          animated: true,
          mime_type: 'image/gif',
        }}
        opacity={0.4}
        paused={false}
      />,
    );
    const image = document.querySelector('.theme-backdrop img')!;
    Object.defineProperties(image, {
      naturalWidth: { value: 4000 },
      naturalHeight: { value: 2000 },
    });
    fireEvent.load(image);
    expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 1920, 960);
    fireEvent.blur(window);
    expect(image).not.toBeInTheDocument();
    expect(document.querySelector('.theme-backdrop canvas')).toBeVisible();
    fireEvent.focus(window);
    expect(document.querySelector('.theme-backdrop img')).toBeInTheDocument();
    expect(document.querySelector('.theme-backdrop canvas')).not.toBeVisible();
  });
});
