// The static figures remain the printable, importable source of truth.
const byId = id => document.getElementById(id);
const stage = byId('stage'), originals = byId('originals');
if (!stage || !originals) return;
const frames = Array.from(originals.querySelectorAll('[data-cc-frame]'), (node, i) => {
  const image = node.querySelector('img');
  return {
    node, image, book: node.closest('[data-cc-book]')?.getAttribute('aria-label') || '',
    name: image?.alt.trim() || '第 ' + (i + 1) + ' 幅',
    caption: node.querySelector('[data-cc-caption]')?.textContent || '',
    palette: (node.dataset.palette || '').split(',').filter(hex => /^#[a-f0-9]{6}$/i.test(hex)),
  };
});
if (!frames.length || frames.some(frame => !frame.image)) return;

const controller = new AbortController();
const { signal } = controller;
const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true;
const last = frames.length - 1;
const ui = document.createElement('div');
ui.id = 'reader';
ui.innerHTML = `
  <header class="bar">
    <h1></h1><div id="tools"></div>
    <button id="contents" aria-haspopup="dialog">目录</button>
    <button id="enlarge" aria-haspopup="dialog">原图</button>
  </header>
  <footer class="bar">
    <button id="previous" aria-label="上一幅">‹</button>
    <button id="details" aria-live="polite" aria-haspopup="dialog">
      <span id="position"></span><span id="subtitle"></span>
    </button>
    <button id="forward" aria-label="下一幅">›</button>
  </footer>
  <dialog id="reader-dialog" aria-labelledby="dialog-title">
    <header><h2 id="dialog-title"></h2><button id="dismiss" aria-label="关闭">×</button></header>
    <div id="page"></div>
  </dialog>`;
document.body.append(ui);
const dialog = byId('reader-dialog'), page = byId('page');
const credit = originals.dataset.credit?.trim() || '';
ui.querySelector('h1').textContent = document.title || stage.getAttribute('aria-label');
let current = -1, scene, previousFocus, hidden = false, looping = false;
function pause() {
  scene?.pause?.(hidden || document.hidden || dialog.open);
}
function present(mode, title) {
  previousFocus = document.activeElement;
  byId('dialog-title').textContent = title;
  dialog.className = mode;
  if (dialog.showModal) dialog.showModal();
  else dialog.setAttribute('open', '');
  pause();
  page.scrollTop = 0;
  byId('dismiss').focus();
}
function dismiss() {
  if (dialog.close) dialog.close();
  else dialog.removeAttribute('open');
  page.replaceChildren();
  pause();
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
}
function updateNavigation() {
  byId('previous').disabled = !looping && !current;
  byId('forward').disabled = !looping && current === last;
}
function move(step) {
  const next = current + step;
  go(looping ? (next + frames.length) % frames.length : next, step);
}
function go(i, step = 0) {
  if (dialog.open || !Number.isSafeInteger(i)) return;
  const next = Math.max(0, Math.min(last, i));
  if (next === current) return;
  const previous = current;
  current = next;
  const frame = frames[next];
  byId('position').textContent = (current + 1) + ' / ' + frames.length + '　' + frame.name;
  byId('subtitle').textContent = frame.caption;
  updateNavigation();
  scene.show(current, previous, step);
  if (window.parent !== window && previous !== -1) {
    window.parent.postMessage({ type: 'mio-reader-state', frame: current }, '*');
  }
}
function showOriginal(i) {
  if (dialog.open || !frames[i]) return;
  go(i);
  const image = frames[i].image.cloneNode(false);
  image.loading = 'eager';
  image.removeAttribute('data-mio-asset');
  page.replaceChildren(image);
  image.onclick = dismiss;
  present('original', frames[i].name);
}
function note(title, text) {
  if (dialog.open) return;
  const body = document.createElement('p');
  body.textContent = text;
  page.replaceChildren(body);
  if (credit) {
    const signature = document.createElement('small');
    signature.textContent = credit;
    page.append(signature);
  }
  present('note', title);
}
function list(mode = 'chapters') {
  if (dialog.open) return;
  page.replaceChildren();
  let active, group;
  for (const [i, frame] of frames.entries()) {
    const chapter = frame.node.closest('[data-cc-book]');
    if (chapter !== group) {
      group = chapter;
      const heading = document.createElement('h3');
      heading.textContent = frame.book;
      if (frame.book) page.append(heading);
    }
    const item = document.createElement('button');
    item.textContent = (i + 1) + '　' + frame.name;
    if (mode === 'photos') {
      const photo = frame.image.cloneNode(false);
      photo.loading = 'lazy';
      photo.alt = '';
      photo.removeAttribute('data-mio-asset');
      item.prepend(photo);
    }
    if (mode === 'journal' && frame.caption) {
      const text = document.createElement('span');
      text.textContent = frame.caption;
      item.append(text);
    }
    if (current === i) {
      item.setAttribute('aria-current', 'step');
      active = item;
    }
    item.onclick = () => { dismiss(); go(i); };
    page.append(item);
  }
  if (credit) {
    const signed = document.createElement('p');
    signed.textContent = credit;
    page.append(signed);
  }
  present(mode, { chapters: '目录', journal: document.title, photos: '相册' }[mode]);
  active?.scrollIntoView?.({ block: 'center' });
}
function cleanup() {
  controller.abort();
  scene?.destroy?.();
  ui.remove();
  stage.replaceChildren();
  document.body.classList.remove('interactive');
}
document.body.classList.add('interactive');
try {
  scene = createScene({
    stage, tools: byId('tools'), frames, go, open: showOriginal, initial: 0, reduced, signal,
    journal: () => list('journal'), contents: () => list(), photos: () => list('photos'), note,
    setLoop(enabled) { looping = enabled && last > 0; updateNavigation(); },
  });
  go(0);
  pause();
} catch (error) {
  cleanup();
  console.warn('场景加载失败，使用连续阅读', error);
  return;
}
byId('contents').onclick = () => list();
byId('enlarge').onclick = () => showOriginal(current);
byId('previous').onclick = () => move(-1);
byId('forward').onclick = () => move(1);
byId('details').onclick = () => list('journal');
byId('dismiss').onclick = dismiss;
dialog.addEventListener('cancel', e => { e.preventDefault(); dismiss(); });
dialog.addEventListener('click', e => { if (e.target === dialog) dismiss(); });
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  if (dialog.open) {
    if (e.key === 'Escape') { e.preventDefault(); dismiss(); }
    return;
  }
  const keys = { ArrowLeft: () => move(-1), ArrowRight: () => move(1), Home: () => go(0), End: () => go(last) };
  if (Object.hasOwn(keys, e.key)) {
    e.preventDefault();
    keys[e.key]();
  }
}, { capture: true, signal });
window.addEventListener('message', e => {
  if (window === window.parent || e.source !== window.parent || !e.data) return;
  const { type, frame, direction } = e.data;
  if (type === 'mio-reader-restore') go(frame);
  if (type === 'mio-reader-turn' && (direction === -1 || direction === 1)) move(direction);
}, { signal });
document.addEventListener('visibilitychange', pause, { signal });
window.addEventListener('pagehide', e => {
  if (e.persisted) { hidden = true; pause(); }
  else cleanup();
}, { signal });
window.addEventListener('pageshow', () => { hidden = false; pause(); }, { signal });
