import { afterEach, expect, it, vi } from 'vitest';
import lightbox from '../../../server/mio_server/album/runtime_lightbox.js?raw';
import runtime from '../../../server/mio_server/album/runtime.js?raw';

afterEach(() => {
  document.body.replaceChildren();
});

function mount(zoom = true, browse = true, captions = ['台词1', '台词2', '台词3']) {
  const host = document.createElement('iframe');
  document.body.append(host);
  const child = host.contentWindow!;
  Object.defineProperty(child, 'parent', { value: child });
  Object.defineProperty(child, 'matchMedia', { value: () => ({ matches: true }) });
  child.scrollTo = vi.fn();
  const doc = child.document;
  doc.body.dataset.layout = 'edition';
  doc.body.dataset.mioZoomEnabled = String(zoom);
  doc.body.dataset.mioBrowseEnabled = String(browse);
  const art = (i: number) =>
    '<span data-mio-art><img hidden src="data:image/png;base64,art' +
    i +
    '" alt="画' +
    i +
    '"><button data-ag-view data-mio-zoom></button><span hidden data-cc-caption>' +
    captions[i - 1] +
    '</span></span>';
  doc.body.innerHTML =
    '<article data-cc-book><div data-cc-pages>' +
    '<figure data-cc-frame><img data-mio-page src="data:image/png;base64,page1">' +
    art(1) +
    art(2) +
    '</figure><figure data-cc-frame><img data-mio-page src="data:image/png;base64,page2">' +
    art(3) +
    '</figure></div></article>';
  new Function('window', 'document', lightbox + '\n' + runtime)(child, doc);
  const get = (selector: string) => doc.querySelector<HTMLElement>(selector)!;
  return { get, doc, child };
}

it('opens the tapped artwork on mobile while navigation counts printed pages', () => {
  const { get, doc } = mount();
  expect(get('.mio-progress')).toHaveTextContent('1 / 2');
  const trigger = doc.querySelectorAll<HTMLButtonElement>('[data-mio-zoom]')[1];
  trigger.click();
  expect(get('.cc-lightbox')).not.toHaveAttribute('hidden');
  expect(get('.cc-lightbox img')).toHaveAttribute('src', 'data:image/png;base64,art2');
  expect(get('.cc-lightbox figcaption')).toHaveTextContent('台词2');
  get('.cc-lightbox-zoom').click();
  expect(get('.cc-lightbox-viewport')).toHaveAttribute('data-zoomed');
  expect(get('.cc-lightbox-position')).toHaveTextContent('2 / 3');
  get('.cc-lightbox-next').click();
  expect(get('.cc-lightbox-position')).toHaveTextContent('3 / 3');
  expect(get('.cc-lightbox-viewport')).not.toHaveAttribute('data-zoomed');
  expect(get('.cc-lightbox img')).toHaveAttribute('src', 'data:image/png;base64,art3');
  get('.cc-lightbox-close').click();
  expect(doc.activeElement).toBe(trigger);
  expect(get('.mio-progress')).toHaveTextContent('1 / 2');
});

it('keeps hand-written line breaks from a hidden edition caption', () => {
  const { get } = mount();
  get('[data-cc-caption]').textContent = '  听见了吗？\n\n是海风。  ';
  get('[data-mio-zoom]').click();
  expect(get('.cc-lightbox figcaption').textContent).toBe('听见了吗？\n\n是海风。');
});

it('moves keyboard focus between printed pages while preserving the selected art on the same page', () => {
  const { get, doc } = mount();
  const triggers = doc.querySelectorAll<HTMLButtonElement>('[data-mio-zoom]');
  const key = (key: string) =>
    doc.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  triggers[1].focus();
  key('Home');
  expect(doc.activeElement).toBe(triggers[1]);
  key('ArrowRight');
  expect(doc.activeElement).toBe(triggers[2]);
  (doc.activeElement as HTMLButtonElement).click();
  expect(get('.cc-lightbox img')).toHaveAttribute('src', 'data:image/png;base64,art3');
  key('Escape');
  expect(doc.activeElement).toBe(triggers[2]);
  key('ArrowLeft');
  expect(doc.activeElement).toBe(triggers[0]);
});

it('keeps page navigation when the template does not allow artwork zoom', () => {
  const { get, doc } = mount(false, false);
  expect(doc.querySelector('.cc-lightbox')).toBeNull();
  expect(doc.querySelector('.mio-controls [aria-pressed]')).toBeNull();
  get('button[aria-label="下一页"]').click();
  expect(get('.mio-progress')).toHaveTextContent('2 / 2');
});

it('skips a no-op text toggle for a printed book with only embedded lettering', () => {
  const { doc, get } = mount(true, true, ['', ' ', '\n']);
  expect(doc.querySelector('.mio-controls [aria-pressed]')).toBeNull();
  get('[data-mio-zoom]').click();
  expect(get('.cc-lightbox img')).toHaveAttribute('alt', '画1');
});

it('lets the reader hide only the separate notes, including ones on a later sheet', () => {
  const { get } = mount(true, true, ['', '', '风停了。']);
  const hide = get('.mio-controls [aria-pressed]');
  expect(hide).toHaveTextContent('隐藏图注');
  hide.click();
  get('[data-mio-zoom]').click();
  get('.cc-lightbox-next').click();
  get('.cc-lightbox-next').click();
  expect(get('.cc-lightbox figcaption')).toBeEmptyDOMElement();
  get('.cc-lightbox-close').click();
  hide.click();
  get('[data-mio-zoom]').click();
  get('.cc-lightbox-next').click();
  get('.cc-lightbox-next').click();
  expect(get('.cc-lightbox figcaption')).toHaveTextContent('风停了。');
});

it('honours zoom without next/previous artwork controls or keyboard browsing', () => {
  const { get, doc } = mount(true, false);
  get('[data-mio-zoom]').click();
  expect(doc.querySelector('.cc-lightbox-next')).toBeNull();
  expect(doc.querySelector('.cc-lightbox-previous')).toBeNull();
  expect(doc.querySelector('.cc-lightbox-position')).toBeNull();
  get('.cc-lightbox-close').dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
  );
  expect(get('.cc-lightbox img')).toHaveAttribute('src', 'data:image/png;base64,art1');
  expect(get('.mio-progress')).toHaveTextContent('1 / 2');
});
