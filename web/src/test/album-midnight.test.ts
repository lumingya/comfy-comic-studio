import { afterEach, expect, it, vi } from 'vitest';
import template from '../../../server/mio_server/album/builtin/export-midnight.json';
import station from '../../../server/mio_server/album/readers/midnight/station.js?raw';
import glass from '../../../server/mio_server/album/readers/midnight/glass.js?raw';
import souvenir from '../../../server/mio_server/album/readers/midnight/souvenir.js?raw';
import journey from '../../../server/mio_server/album/readers/midnight/journey.js?raw';

function mount(reduced = true, count = 4, board = true) {
  const host = document.createElement('iframe');
  document.body.append(host);
  const child = host.contentWindow!;
  const doc = child.document;
  const canvasPrototype = Object.getPrototypeOf(doc.createElement('canvas'));
  Object.defineProperty(canvasPrototype, 'getContext', { value: () => null });
  Object.defineProperty(child, 'matchMedia', { value: () => ({ matches: reduced }) });
  const html = template.html
    .replace(/{{(background|themeColor|paperColor|textColor)}}/g, '#152b42')
    .replace(/{{[#/]books}}/g, '')
    .replace(/{{#frames}}([\s\S]*?){{\/frames}}/, (_, frame: string) =>
      Array.from({ length: count }, (_, i) =>
        frame
          .replace('{{name}}', '站 ' + (i + 1))
          .replace('{{caption}}', '旁白 &lt;em&gt;' + (i + 1))
          .replace('{{prompt}}', ''),
      ).join(''),
    );
  doc.open();
  doc.write(html);
  doc.close();
  const get = (id: string) => doc.getElementById(id)!;
  const key = (key: string) => doc.dispatchEvent(new KeyboardEvent('keydown', { key }));
  const script = [station, glass, souvenir, journey].join('\n');
  new Function('window', 'document', 'CanvasRenderingContext2D', script)(child, doc, undefined);
  if (board) get('board').click();
  return { doc, get, key, child };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('boards without GPU, jumps between actual visits and keeps captions as text', () => {
  const { doc, get, key } = mount();
  expect(get('platform')).toHaveAttribute('hidden');
  expect(get('caption').textContent).toBe('旁白 <em>1');
  expect(get('prev')).toBeDisabled();
  get('map').click();
  expect(doc.querySelectorAll('.route img')).toHaveLength(4);
  key('ArrowRight');
  expect(get('progress').textContent).toContain('1 / 4');
  doc.querySelectorAll<HTMLButtonElement>('.route button')[3]!.click();
  get('next').click();
  expect(get('record').textContent).toContain('2 / 4');
  expect(get('save')).toHaveAttribute('hidden');
  key('Escape');
  key('ArrowLeft');
  get('diary').click();
  expect(doc.querySelectorAll('.journal button.seen')).toHaveLength(3);
  expect(doc.querySelector('.journal em')).toBeNull();
  expect(doc.querySelector('.journal [aria-current]')).toHaveTextContent('站 3');
  get('close').click();
  get('lamp').click();
  expect(get('car')).toHaveClass('day');
  get('expand').click();
  expect(get('car')).toHaveClass('full');
  key('Escape');
  expect(get('car')).not.toHaveClass('full');
});

it('boards at the restored preview position and accepts turns from the parent only', () => {
  const { child, get } = mount(true, 4, false);
  const message = (source: Window, data: object) =>
    child.dispatchEvent(new MessageEvent('message', { source, data }));
  message(child.parent, { type: 'mio-reader-restore', frame: 2 });
  message(child, { type: 'mio-reader-turn', direction: 1 });
  expect(get('platform')).not.toHaveAttribute('hidden');
  message(child.parent, { type: 'mio-reader-turn', direction: 1 });
  expect(get('progress')).toHaveTextContent('3 / 4');
  message(child.parent, { type: 'mio-reader-turn', direction: -1 });
  expect(get('progress')).toHaveTextContent('2 / 4');
  get('ticket').click();
  expect(get('record')).toHaveTextContent('2 / 4');
});

it('switches in the tunnel once, then chains navigation after arrival', () => {
  vi.useFakeTimers();
  const { get, key } = mount(false);
  vi.advanceTimersByTime(900);
  key('ArrowRight');
  key('End');
  expect(get('progress')).toHaveTextContent('1 / 4');
  vi.advanceTimersByTime(300);
  expect(get('progress')).toHaveTextContent('2 / 4');
  vi.advanceTimersByTime(330);
  key('End');
  vi.advanceTimersByTime(630);
  expect(get('progress')).toHaveTextContent('4 / 4');
});

it.each([
  ['map', 100],
  ['diary', 420],
] as const)('finishes the tunnel before opening %s and accepts jumps', (panel, elapsed) => {
  vi.useFakeTimers();
  const { doc, get, key } = mount(false);
  vi.advanceTimersByTime(900);
  key('ArrowRight');
  vi.advanceTimersByTime(elapsed);
  get(panel).click();
  expect(get('car')).not.toHaveClass('passing');
  expect(doc.querySelector('#index [aria-current]')).toHaveTextContent('站 2');
  doc.querySelectorAll<HTMLButtonElement>('#index button')[3]!.click();
  vi.advanceTimersByTime(630);
  expect(get('progress')).toHaveTextContent('4 / 4');
});

it('stamps the destination before showing a ticket and cancels the pending arrival', () => {
  vi.useFakeTimers();
  const { get, key } = mount(false);
  vi.advanceTimersByTime(900);
  key('End');
  get('ticket').click();
  expect(get('record')).toHaveTextContent('2 / 4');
  expect(get('progress')).toHaveTextContent('4 / 4');
  get('restart').click();
  get('ticket').click();
  vi.advanceTimersByTime(650);
  expect(get('progress')).toHaveTextContent('1 / 4');
});

it('keeps the return action accessible while navigating full images', () => {
  const { get, key } = mount();
  get('expand').click();
  key('ArrowRight');
  expect(get('expand')).toHaveAccessibleName('返回车厢');
  key('Escape');
  expect(get('expand')).toHaveAccessibleName('查看完整画面，站 2');
});

it('ends a single-image trip and reopens it without leaving the file', () => {
  const { get } = mount(true, 1);
  get('next').click();
  expect(get('heading')).toHaveTextContent('终点站');
  get('restart').click();
  expect(get('drawer')).not.toHaveAttribute('open');
  expect(get('progress')).toHaveTextContent('1 / 1');
});
