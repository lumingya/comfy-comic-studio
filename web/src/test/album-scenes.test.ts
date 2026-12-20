import { afterEach, expect, it, vi } from 'vitest';
import cabinet from '../../../server/mio_server/album/builtin/export-cabinet.json';
import constellation from '../../../server/mio_server/album/builtin/export-constellation.json';
import diorama from '../../../server/mio_server/album/builtin/export-diorama.json';
import infinite from '../../../server/mio_server/album/builtin/export-infinite.json';
import kaleidoscope from '../../../server/mio_server/album/builtin/export-kaleidoscope.json';
import fleur from '../../../server/mio_server/album/builtin/export-fleur.json';
import proof from '../../../server/mio_server/album/builtin/export-proof.json';
import cabinetScript from '../../../server/mio_server/album/readers/cabinet/scene.js?raw';
import constellationScript from '../../../server/mio_server/album/readers/constellation/scene.js?raw';
import dioramaScript from '../../../server/mio_server/album/readers/diorama/scene.js?raw';
import infiniteScript from '../../../server/mio_server/album/readers/infinite/scene.js?raw';
import kaleidoscopeScript from '../../../server/mio_server/album/readers/kaleidoscope/scene.js?raw';
import fleurScript from '../../../server/mio_server/album/readers/fleur/scene.js?raw';
import proofScript from '../../../server/mio_server/album/readers/proof/scene.js?raw';
import stage from '../../../server/mio_server/album/readers/stage.js?raw';

const scenes = {
  cabinet: [cabinet, cabinetScript],
  constellation: [constellation, constellationScript],
  diorama: [diorama, dioramaScript],
  infinite: [infinite, infiniteScript],
  kaleidoscope: [kaleidoscope, kaleidoscopeScript],
  fleur: [fleur, fleurScript],
  proof: [proof, proofScript],
} as const;
type Scene = keyof typeof scenes;

function mount(name: Scene, { count = 3, reduced = true } = {}) {
  const [template, script] = scenes[name];
  const host = document.createElement('iframe');
  document.body.append(host);
  const doc = host.contentDocument!;
  const child = doc.defaultView!;
  // jsdom does not decode images or implement layout. Give each scene a known
  // viewport and loaded images, while allowing actual graphics setup to fail.
  const context = vi.fn(() => null);
  Object.defineProperties(child, {
    matchMedia: { value: () => ({ matches: reduced }) },
    WebGLRenderingContext: { value: class {} },
  });
  Object.defineProperty(child.HTMLCanvasElement.prototype, 'getContext', { value: context });
  Object.defineProperties(child.HTMLImageElement.prototype, {
    complete: { get: () => true },
    naturalWidth: { get: () => 640 },
    naturalHeight: { get: () => 480 },
  });
  const html = template.html
    .replace(/{{(background|textColor|themeColor|paperColor)}}/g, '#182433')
    .replace('{{asset:foreground}}', '')
    .replace('{{collectionTitle}}', '雨声')
    .replace('{{signature}}', 'Mio')
    .replace(/{{[#/]books}}/g, '')
    .replace('{{title}}', '卷一')
    .replace(/{{#frames}}([\s\S]*?){{\/frames}}/, (_, frame: string) =>
      Array.from({ length: count }, (_, i) =>
        frame
          .replace('{{image}}', 'data:image/webp;base64,AAAA')
          .replace('{{width}}', '640')
          .replace('{{height}}', '480')
          .replace(/{{palette\d}}/g, '#335577')
          .replace('{{name}}', '画 ' + (i + 1))
          .replace('{{caption}}', '旁白 &lt;em&gt;' + (i + 1)),
      ).join(''),
    );
  doc.open();
  doc.write(html);
  doc.close();
  Object.defineProperty(doc, 'hidden', { value: false });
  const get = (selector: string) => doc.querySelector<HTMLElement>(selector)!;
  const key = (key: string) =>
    doc.dispatchEvent(new child.KeyboardEvent('keydown', { key, cancelable: true }));
  const resize = (width: number, height: number) => {
    Object.defineProperties(get('#stage'), {
      clientWidth: { value: width, configurable: true },
      clientHeight: { value: height, configurable: true },
    });
    child.dispatchEvent(new child.Event('resize'));
  };
  resize(960, 640);
  const run = new Function(
    'window',
    'document',
    'parent',
    'AbortController',
    "'use strict';\n" + script + '\n' + stage,
  );
  run(child, doc, child.parent, child.AbortController);
  return { child, doc, get, key, context, resize };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

it.each(Object.keys(scenes) as Scene[])(
  '%s keeps the displayed page, dialogs and accessible originals in sync without a GPU',
  (scene) => {
    const { child, doc, get, key } = mount(scene);
    expect(doc.body).toHaveClass('interactive');
    expect(get('#previous')).toBeDisabled();
    get('#forward').click();
    expect(get('#subtitle').textContent).toBe('旁白 <em>2');
    get('#enlarge').click();
    expect(get('#reader-dialog')).toHaveAttribute('open');
    expect(get('#page img')).toHaveAttribute('alt', '画 2');
    key('End');
    key('Escape');
    expect(get('#reader-dialog')).not.toHaveAttribute('open');
    get('#details').click();
    expect(get('#page [aria-current]')).toHaveTextContent('画 2');
    expect(get('#page em')).toBeNull();
    expect(get('#page')).toHaveTextContent('Mio');
    get('#dismiss').click();
    key('ArrowRight');
    expect(get('#forward')).toBeDisabled();
    get('#contents').click();
    get('#page button').click();
    expect(get('#position')).toHaveTextContent('1 / 3');
    child.dispatchEvent(new child.Event('pagehide'));
    expect(doc.body).not.toHaveClass('interactive');
    expect(get('#reader')).toBeNull();
    expect(get('#stage')).toBeEmptyDOMElement();
    expect(doc.querySelectorAll('#originals img')).toHaveLength(3);
  },
);

it('crosses a stamp and only wraps the last print when looping is enabled', () => {
  const { get, key } = mount('infinite');
  get('.ic-stamp').click();
  expect(get('.ic-sheet > img')).toHaveAttribute('alt', '画 2');
  key('End');
  expect(get('.ic-stamp')).toBeNull();
  get('#tools button:last-child').click();
  get('.ic-stamp').click();
  expect(get('.ic-sheet > img')).toHaveAttribute('alt', '画 1');
  get('#tools button:first-child').click();
  expect(get('.ic-stamp')).toBeNull();
  key('ArrowLeft');
  expect(get('.ic-sheet > img')).toHaveAttribute('alt', '画 3');
  get('#forward').click();
  expect(get('.ic-sheet > img')).toHaveAttribute('alt', '画 1');
  get('#previous').click();
  expect(get('#position')).toHaveTextContent('3 / 3');
  key('ArrowRight');
  get('.ic-print').click();
  expect(get('#page img')).toHaveAttribute('alt', '画 1');
});

it('keeps a single print readable without dead-end portals', () => {
  const { get } = mount('infinite', { count: 1 });
  expect(get('#tools')).toBeEmptyDOMElement();
  expect(get('.ic-stamp')).toBeNull();
  expect(get('#forward')).toBeDisabled();
  expect(get('.ic-print')).toHaveAttribute('alt', '画 1');
});

it('leaves an empty export in continuous mode', () => {
  const { doc, get } = mount('infinite', { count: 0 });
  expect(doc.body).not.toHaveClass('interactive');
  expect(get('#reader')).toBeNull();
  expect(get('#originals')).toBeInTheDocument();
});

it('only restores a preview position requested by its parent and keeps it in the page cache', () => {
  const { child, get } = mount('diorama');
  const restore = (source: Window, frame: number) =>
    child.dispatchEvent(
      new child.MessageEvent('message', {
        source,
        data: { type: 'mio-reader-restore', frame },
      }),
    );
  restore(child, 1);
  expect(get('#position')).toHaveTextContent('1 / 3');
  restore(child.parent, 2);
  expect(get('.ukiyo-scroll img')).toHaveAttribute('alt', '画 3');
  const turn = (direction: number) =>
    child.dispatchEvent(
      new child.MessageEvent('message', {
        source: child.parent,
        data: { type: 'mio-reader-turn', direction },
      }),
    );
  turn(-2);
  expect(get('#position')).toHaveTextContent('3 / 3');
  turn(-1);
  expect(get('#position')).toHaveTextContent('2 / 3');
  turn(1);
  get('.ukiyo-motion').click();
  child.dispatchEvent(Object.assign(new child.Event('pagehide'), { persisted: true }));
  expect(get('.ukiyo')).toHaveClass('ukiyo-paused');
  child.dispatchEvent(new child.Event('pageshow'));
  expect(get('.ukiyo')).not.toHaveClass('ukiyo-paused');
  expect(get('#position')).toHaveTextContent('3 / 3');
});

it('changes seasons independently of motion and pauses the scroll while viewing an original', () => {
  const { get, key } = mount('diorama');
  expect(get('.ukiyo')).toHaveClass('ukiyo-paused');
  get('.ukiyo-mood').click();
  expect(get('.ukiyo-mood')).toHaveTextContent('夜萤');
  get('.ukiyo-mood').click();
  expect(get('.ukiyo-mood')).toHaveTextContent('初雪');
  get('.ukiyo-motion').click();
  expect(get('.ukiyo')).not.toHaveClass('ukiyo-paused');
  get('.ukiyo-scroll').click();
  expect(get('.ukiyo')).toHaveClass('ukiyo-paused');
  key('Escape');
  expect(get('.ukiyo')).not.toHaveClass('ukiyo-paused');
});

it('approaches a star, suspends cruise behind dialogs, then returns to the chart', () => {
  vi.useFakeTimers();
  const { get, key } = mount('constellation');
  get('[data-star="1"]').click();
  expect(get('.cs-sky')).toHaveClass('cs-near');
  expect(get('#position')).toHaveTextContent('2 / 3');
  get('#tools [aria-label="按顺序自动欣赏作品"]').click();
  get('#contents').click();
  vi.advanceTimersByTime(6500);
  key('Escape');
  expect(get('#position')).toHaveTextContent('2 / 3');
  expect(get('.cs-sky')).toHaveClass('cs-near');
  vi.advanceTimersByTime(6000);
  expect(get('#position')).toHaveTextContent('3 / 3');
  key('Escape');
  expect(get('.cs-sky')).not.toHaveClass('cs-near');
  vi.advanceTimersByTime(6500);
  expect(get('#position')).toHaveTextContent('3 / 3');
});

it('keeps stars in view after panning in landscape and rotating into portrait', () => {
  vi.useFakeTimers();
  const { child, doc, get, resize } = mount('constellation', { count: 8 });
  resize(1400, 530);
  get('[aria-label="放大星图"]').click();
  const drag = (type: string, clientX: number) =>
    get('.cs-atlas').dispatchEvent(
      new child.MouseEvent(type, { bubbles: true, clientX, clientY: 230 }),
    );
  drag('pointerdown', 200);
  drag('pointermove', 900);
  drag('pointerup', 900);
  vi.advanceTimersByTime(20);
  expect(get('[aria-label="复位星图"]')).toHaveTextContent('140%');
  resize(360, 650);
  expect(doc.querySelectorAll('[data-star]:not([hidden])').length).toBeGreaterThan(0);
});

it('opens the current letter and jumps from a contact print to its framed original', () => {
  const { doc, get, key } = mount('cabinet');
  const lamp = get('.cab-lamp');
  const before = lamp.getAttribute('aria-pressed');
  lamp.click();
  expect(lamp.getAttribute('aria-pressed')).not.toBe(before);
  get('.cab-envelope').click();
  expect(get('#page')).toHaveTextContent('旁白 <em>1');
  expect(get('#page em')).toBeNull();
  key('Escape');
  get('.cab-camera').click();
  const photos = doc.querySelectorAll<HTMLElement>('#page button img');
  expect(photos).toHaveLength(3);
  photos[2].click();
  get('.cab-frame').click();
  expect(get('#page img')).toHaveAttribute('alt', '画 3');
});

it('keeps all three optical modes usable after the WebGL context request fails', () => {
  const { doc, get, context } = mount('kaleidoscope', { reduced: false });
  const modes = doc.querySelectorAll<HTMLElement>('.iris-mode');
  expect(modes).toHaveLength(3);
  for (const mode of modes) {
    mode.click();
    expect(mode).toHaveAttribute('aria-pressed', 'true');
  }
  get('#forward').click();
  expect(context).toHaveBeenCalledTimes(1);
  expect(get('.iris-plane')).toHaveAttribute('hidden');
  expect(get('.iris-art img')).toHaveAttribute('alt', '画 2');
  get('.iris-art').click();
  expect(get('#page img')).toHaveAttribute('alt', '画 2');
});

it('reprints the same flower on return and keeps night mode local to the reader', () => {
  const { doc, get, key, child } = mount('fleur');
  const first = get('.garden').innerHTML;
  key('ArrowRight');
  expect(get('.garden').innerHTML).not.toBe(first);
  expect(get('.print img')).toHaveAttribute('alt', '画 2');
  key('Home');
  expect(get('.garden').innerHTML).toBe(first);
  get('#tools button:last-child').click();
  expect(doc.body).toHaveClass('night');
  get('#tools button:first-child').click();
  expect(doc.querySelectorAll('#page img')).toHaveLength(3);
  child.dispatchEvent(new child.Event('pagehide'));
  expect(doc.body).not.toHaveClass('night');
});

it('keeps the proof press artwork, plate toggles, and SVG fallback usable without WebGL', () => {
  const { doc, get, key, context } = mount('proof', { reduced: true });
  expect(context).toHaveBeenCalled();
  expect(get('.pp-plate')).toHaveClass('is-svg');
  expect(get('.pp-slug')).toHaveTextContent('画 1');
  const inks = doc.querySelectorAll<HTMLButtonElement>('.pp-ink');
  expect(inks).toHaveLength(4);
  inks[0].click();
  expect(inks[0]).toHaveAttribute('aria-pressed', 'false');
  expect(get('.pp-svg-plates [data-plate="c"]')).toHaveClass('is-off');
  inks[0].click();
  expect(inks[0]).toHaveAttribute('aria-pressed', 'true');
  const spot = get('.pp-btn.is-spot');
  spot.click();
  expect(spot).toHaveAttribute('aria-pressed', 'true');
  expect(get('#stage')).toHaveClass('is-spot');
  for (const img of doc.querySelectorAll('.pp-svg-plates img')) {
    expect(img).not.toHaveAttribute('data-mio-asset');
  }
  key('ArrowRight');
  expect(get('.pp-slug')).toHaveTextContent('画 2');
  get('.pp-sheet').click();
  expect(get('#page img')).toHaveAttribute('alt', '画 2');
});
