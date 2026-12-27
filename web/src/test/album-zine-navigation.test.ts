import { afterEach, describe, expect, it, vi } from 'vitest';
import lightbox from '../../../server/mio_server/album/runtime_lightbox.js?raw';
import runtime from '../../../server/mio_server/album/runtime.js?raw';

function mount({ zine = true, layout = 'editorial', mobile = false, embedded = false } = {}) {
  const host = document.createElement('iframe');
  document.body.append(host);
  const child = host.contentWindow!;
  const doc = child.document;
  if (!embedded) Object.defineProperty(child, 'parent', { value: child });
  Object.defineProperty(child, 'matchMedia', {
    value: (query: string) => ({ matches: query.includes('reduce') ? false : mobile }),
  });
  Object.defineProperty(child, 'setTimeout', { value: () => 0 });
  Object.defineProperty(child, 'clearTimeout', { value: () => {} });
  let y = 0;
  let animation: FrameRequestCallback | undefined;
  Object.defineProperty(child, 'scrollY', { get: () => y });
  child.scrollTo = vi.fn((options: ScrollToOptions | number = {}) => {
    y = Math.min(100, Math.max(0, typeof options === 'number' ? options : (options.top ?? 0)));
  });
  child.requestAnimationFrame = (callback) => {
    animation = callback;
    return 1;
  };
  doc.body.dataset.layout = layout;
  doc.body.innerHTML =
    `<article class="${zine ? 'zine' : ''}" data-cc-book><main data-cc-pages>` +
    Array.from(
      { length: 4 },
      (_, index) =>
        `<figure data-cc-frame><img alt="Art ${index + 1}" src="data:image/png;base64,AA==">` +
        `<figcaption data-cc-caption>Caption ${index + 1}</figcaption></figure>`,
    ).join('') +
    '</main></article>';
  [...doc.querySelectorAll<HTMLElement>('[data-cc-frame]')].forEach((frame, index) => {
    frame.getBoundingClientRect = () => ({
      x: 0,
      y: 100 + index * 100 - y,
      top: 100 + index * 100 - y,
      bottom: 190 + index * 100 - y,
      left: 0,
      right: 100,
      width: 100,
      height: 90,
      toJSON: () => ({}),
    });
  });
  new Function('window', 'document', lightbox + '\n' + runtime)(child, doc);
  const get = <T extends HTMLElement>(selector: string) => doc.querySelector<T>(selector)!;
  const key = (key: string) =>
    doc.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  const direction = (value: string) => {
    const control = get<HTMLSelectElement>('.mio-reading-direction');
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const visible = () =>
    [...doc.querySelectorAll<HTMLElement>('[data-cc-frame]')]
      .filter((frame) => !frame.hidden)
      .map((frame) => frame.querySelector('img')!.alt);
  const scroll = (position = y) => {
    y = position;
    child.dispatchEvent(new Event('scroll'));
    const callback = animation;
    animation = undefined;
    callback?.(0);
  };
  const touch = (type: string, x: number) => {
    const event = new Event(type, { bubbles: true });
    const point = { clientX: x, clientY: 200 };
    Object.defineProperties(event, {
      touches: { value: type === 'touchstart' ? [point] : [] },
      changedTouches: { value: [point] },
    });
    doc.body.dispatchEvent(event);
  };
  const fromHost = (data: object) =>
    child.dispatchEvent(new MessageEvent('message', { source: child.parent, data }));
  return {
    child,
    doc,
    get,
    key,
    direction,
    visible,
    scroll,
    touch,
    restore: (position: object) => fromHost({ type: 'mio-reader-restore', ...position }),
    arrow: (direction: number) => fromHost({ type: 'mio-reader-turn', direction }),
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('offline Zine reading direction and explicit navigation', () => {
  it('matches host arrows to RTL spreads and artwork without turning behind the directory', () => {
    const { get, key, direction, visible, arrow } = mount({ embedded: true });
    direction('rtl');
    arrow(-1);
    expect(visible()).toEqual(['Art 3', 'Art 4']);
    get<HTMLImageElement>('[data-cc-frame]:not([hidden]) img').click();
    const preview = get<HTMLImageElement>('.cc-lightbox img');
    arrow(-1);
    expect(preview.alt).toBe('Art 4');
    arrow(1);
    expect(preview.alt).toBe('Art 3');
    key('Escape');
    key('g');
    arrow(1);
    expect(visible()).toEqual(['Art 3', 'Art 4']);
    key('Escape');
    arrow(1);
    expect(visible()).toEqual(['Art 1', 'Art 2']);
    direction('webtoon');
    arrow(1);
    expect(get<HTMLProgressElement>('progress').value).toBe(2);
  });

  it('sends the reading direction and restores RTL spreads after a live preview refresh', () => {
    const preview = mount({ embedded: true });
    const post = vi.spyOn(preview.child.parent, 'postMessage').mockImplementation(() => {});
    preview.direction('rtl');
    preview.key('ArrowLeft');
    expect(post).toHaveBeenCalledTimes(2);
    const { type, ...position } = post.mock.calls[1][0];
    expect(type).toBe('mio-reader-state');
    expect(position).toMatchObject({ frame: 2, mode: 'double', readingDirection: 'rtl' });

    const { restore, get, visible, key } = mount({ embedded: true });
    restore(position);
    expect(get<HTMLSelectElement>('.mio-reading-direction').value).toBe('rtl');
    expect(visible()).toEqual(['Art 3', 'Art 4']);
    expect(get('[data-cc-frame]:not([hidden])')).toHaveAttribute('data-mio-leaf', 'right');
    restore({ ...position, readingDirection: 'invalid' });
    key('ArrowRight');
    expect(visible()).toEqual(['Art 1', 'Art 2']);
  });

  it('keeps the restored last frame at the bottom until the reader scrolls away', () => {
    const { restore, get, scroll } = mount({ embedded: true, zine: false });
    const progress = get<HTMLProgressElement>('progress');
    restore({ frame: 3, mode: 'template', y: 999 });
    scroll();
    expect(progress.value).toBe(4);
    scroll(0);
    expect(progress.value).toBe(2);
    restore({ y: 100 });
    scroll();
    expect(progress.value).toBe(3);
  });

  it('points out the selected sheet at a shared scroll position without stealing focus', () => {
    const { child, doc, get, key, scroll } = mount({ zine: false, layout: 'edition' });
    const cue = () => get('.mio-page-cue');
    key('End');
    expect(child.scrollY).toBe(100);
    expect(cue()).toHaveAttribute('aria-hidden', 'true');
    expect(cue().style.top).toBe('345px');
    scroll();
    expect(cue().style.top).toBe('345px');
    const previous = get<HTMLButtonElement>('[aria-label="上一页"]');
    previous.focus();
    previous.click();
    expect(child.scrollY).toBe(100);
    expect(doc.activeElement).toBe(previous);
    expect(doc.querySelectorAll('.mio-page-cue')).toHaveLength(1);
    expect(cue().style.top).toBe('245px');
    scroll(75);
    expect(cue()).toBeNull();
  });

  it('marks the right contact print in a shared row and clears the cue in the lightbox', () => {
    const { child, get, key } = mount({ zine: false, layout: 'contact' });
    const second = get('figure:nth-child(2)');
    second.getBoundingClientRect = () => new DOMRect(124, 100 - child.scrollY, 100, 90);
    key('ArrowRight');
    expect(get('.mio-page-cue').style.left).toBe('124px');
    key('ArrowLeft');
    expect(get('.mio-page-cue').style.left).toBe('0px');
    key('ArrowRight');
    expect(get('.mio-page-cue').style.left).toBe('124px');
    expect(get('.mio-page-cue').style.width).toBe('100px');
    second.click();
    expect(get('.cc-lightbox')).not.toHaveAttribute('hidden');
    expect(get('.mio-page-cue')).toBeNull();
  });

  it('leaves a normal full-page scroll unmarked', () => {
    const { child, get, key } = mount({ zine: false, layout: 'gallery' });
    get('figure:first-child').getBoundingClientRect = () => new DOMRect(0, -child.scrollY, 310, 90);
    get('figure:nth-child(2)').getBoundingClientRect = () =>
      new DOMRect(0, 100 - child.scrollY, 310, 90);
    key('ArrowRight');
    expect(child.scrollY).toBe(100);
    expect(get('.mio-page-cue')).toBeNull();
  });

  it('shows the cue for a directory jump but clears it on reflow, restore and paged turns', () => {
    const { child, key, get, restore } = mount({ embedded: true, zine: false });
    key('g');
    get<HTMLButtonElement>('.mio-thumbnails button:last-child').click();
    expect(get('.mio-page-cue').style.top).toBe('345px');
    key('g');
    expect(get('.mio-page-cue')).toBeNull();
    key('Escape');
    key('ArrowLeft');
    expect(get('.mio-page-cue')).toBeTruthy();
    Object.defineProperty(child, 'innerWidth', { value: 390 });
    child.dispatchEvent(new Event('resize'));
    expect(get('.mio-page-cue')).toBeNull();
    key('End');
    restore({ mode: 'template', frame: 2, framePoint: 'start' });
    expect(get('.mio-page-cue')).toBeNull();
    key('End');
    get<HTMLButtonElement>('[aria-label^="切换版式"]').click();
    key('ArrowLeft');
    expect(get('.mio-page-cue')).toBeNull();
  });

  it('follows a chosen last page on reflow after the browser clamped its scroll position', () => {
    const { child, get, key, scroll } = mount({ embedded: true, zine: false });
    const post = vi.spyOn(child.parent, 'postMessage').mockImplementation(() => {});
    const size = (width: number) => {
      Object.defineProperty(child, 'innerWidth', { value: width, configurable: true });
      child.dispatchEvent(new Event('resize'));
    };
    size(390);
    expect(child.scrollTo).not.toHaveBeenCalled();
    key('End');
    expect(child.scrollY).toBe(100);
    const last = get('figure:last-child');
    last.getBoundingClientRect = () => new DOMRect(0, 990 - child.scrollY, 900, 960);
    size(1380);
    expect(child.scrollTo).toHaveBeenLastCalledWith({ top: 990, behavior: 'instant' });
    scroll();
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({ frame: 3, framePoint: 'start', y: 100 }),
      '*',
    );
    expect(get<HTMLProgressElement>('progress').value).toBe(4);
    scroll(0);
    vi.mocked(child.scrollTo).mockClear();
    size(950);
    expect(child.scrollTo).not.toHaveBeenCalled();
  });

  it('keeps the same point inside a manually scrolled frame on resize and preview refresh', () => {
    const { child, get, scroll, restore } = mount({ embedded: true, zine: false });
    const post = vi.spyOn(child.parent, 'postMessage').mockImplementation(() => {});
    const panel = get('figure:nth-child(3)');
    panel.getBoundingClientRect = () => new DOMRect(0, 300 - child.scrollY, 100, 100);
    scroll(100);
    const { type, ...position } = post.mock.calls[0][0];
    expect(type).toBe('mio-reader-state');
    expect(position).toMatchObject({ frame: 2, framePoint: 0.4, y: 100 });
    Object.defineProperty(child, 'innerHeight', { value: child.innerHeight - 35 });
    child.dispatchEvent(new Event('resize'));
    expect(child.scrollTo).not.toHaveBeenCalled();
    panel.getBoundingClientRect = () => new DOMRect(0, 600 - child.scrollY, 200, 200);
    Object.defineProperty(child, 'innerWidth', { value: child.innerWidth + 500 });
    child.dispatchEvent(new Event('resize'));
    expect(child.scrollTo).toHaveBeenLastCalledWith({ top: 440, behavior: 'instant' });
    panel.getBoundingClientRect = () => new DOMRect(0, 450 - child.scrollY, 150, 150);
    restore(position);
    expect(child.scrollTo).toHaveBeenLastCalledWith({ top: 270, behavior: 'instant' });
    for (const framePoint of [null, -1, 1.001, '0.45', NaN]) {
      restore({ ...position, framePoint, y: 31 });
      expect(child.scrollY).toBe(31);
    }
  });

  it.each(['gallery', 'contact', 'editorial'])(
    '%s keeps an explicit last-frame selection at a clamped scroll position and still follows manual scrolling',
    (layout) => {
      const { get, key, scroll } = mount({ zine: false, layout });
      key('End');
      expect(get<HTMLProgressElement>('progress').value).toBe(4);
      scroll();
      expect(get<HTMLProgressElement>('progress').value).toBe(4);
      scroll(0);
      expect(get<HTMLProgressElement>('progress').value).toBe(2);
    },
  );

  it.each(['gallery', 'contact', 'editorial', 'folio'])(
    '%s does not acquire a Zine direction control',
    (layout) => {
      const { doc } = mount({ zine: false, layout });
      expect(doc.querySelector('.mio-reading-direction')).toBeNull();
      expect(doc.body).not.toHaveAttribute('data-mio-direction');
    },
  );

  it('switches between a long strip, LTR and RTL spreads without changing logical frame order', () => {
    const { doc, get, key, direction, visible } = mount();
    expect(get<HTMLSelectElement>('.mio-reading-direction').value).toBe('webtoon');
    expect(visible()).toHaveLength(4);
    direction('ltr');
    expect(visible()).toEqual(['Art 1', 'Art 2']);
    key('ArrowRight');
    expect(visible()).toEqual(['Art 3', 'Art 4']);
    expect(get('[data-mio-enter]')).toHaveAttribute('data-mio-turn', 'left');
    key('Home');
    direction('rtl');
    expect(doc.body).toHaveAttribute('data-mio-direction', 'rtl');
    expect(get('[data-cc-frame]')).toHaveAttribute('data-mio-leaf', 'right');
    key('ArrowLeft');
    expect(visible()).toEqual(['Art 3', 'Art 4']);
    expect(get('[data-mio-enter]')).toHaveAttribute('data-mio-turn', 'right');
    key('ArrowRight');
    expect(visible()).toEqual(['Art 1', 'Art 2']);
    expect(get('[data-mio-enter]')).toHaveAttribute('data-mio-turn', 'left');
    direction('webtoon');
    expect(doc.body).not.toHaveAttribute('data-mio-paged');
    expect(doc.body).toHaveAttribute('data-mio-direction', 'webtoon');
    expect(visible()).toHaveLength(4);
  });

  it('uses a rightward swipe to advance RTL single pages and keeps lightbox arrows consistent', () => {
    const { doc, get, direction, visible, touch, key } = mount({ mobile: true });
    direction('rtl');
    expect(visible()).toEqual(['Art 1']);
    touch('touchstart', 80);
    touch('touchend', 300);
    expect(visible()).toEqual(['Art 2']);
    const image = get<HTMLImageElement>('[data-cc-frame]:not([hidden]) img');
    image.focus();
    key('Enter');
    expect(get('.cc-lightbox')).not.toHaveAttribute('hidden');
    key('ArrowLeft');
    expect(get<HTMLImageElement>('.cc-lightbox img').alt).toBe('Art 3');
    key('ArrowRight');
    expect(get<HTMLImageElement>('.cc-lightbox img').alt).toBe('Art 2');
    key('Escape');
    expect(doc.activeElement).toBe(image);
  });
});
