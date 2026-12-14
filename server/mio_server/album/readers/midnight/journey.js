// Only the template owns these gestures, presentation choices and in-memory stamps.
const el = id => document.getElementById(id);
const frames = Array.from(document.querySelectorAll('[data-cc-frame]'), (node, i) => {
  const image = node.querySelector('img');
  return {
    node, image, book: node.closest('[data-cc-book]').getAttribute('aria-label'),
    name: image.alt.trim() || '第 ' + (i + 1) + ' 站',
    caption: node.querySelector('[data-cc-caption]').textContent,
    prompt: node.querySelector('[data-cc-prompt]').textContent,
  };
});
if (!frames.length || !el('platform') || !el('car')) return;
const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true;
const car = el('car'), drawer = el('drawer'), pane = el('pane');
const visited = new Set();
const audio = createRailAudio();
const chapterCount = document.querySelectorAll('[data-cc-book]').length;
const last = frames.length - 1;
let glass, riding = false, destination = null, current = 0, focusBefore;
let openTimer, arrivalTimer, tunnelTimer;
let boardingAt = 0;

function updateExpand() {
  const full = car.classList.contains('full');
  const expand = el('expand');
  expand.title = full ? '返回车厢' : '查看完整画面';
  expand.setAttribute('aria-label', full ? expand.title : expand.title + '，' + frames[current].name);
}

function arrive(index) {
  frames[current].node.hidden = true;
  current = index;
  const frame = frames[current];
  frame.node.hidden = false;
  frame.image.loading = 'eager';
  glass?.setFrame(frame.image);
  visited.add(current);
  const name = chapterCount > 1 ? frame.book + ' / ' + frame.name : frame.name;
  el('progress').textContent = (index + 1) + ' / ' + frames.length + '　' + name;
  el('caption').textContent = frame.caption;
  el('prev').disabled = index === 0;
  el('next').textContent = index === last ? '到站' : '›';
  el('next').setAttribute('aria-label', index === last ? '抵达终点，查看纪念车票' : '下一站');
  updateExpand();
  audio.chime();
  if (window.parent !== window) {
    window.parent.postMessage({ type: 'mio-reader-state', frame: current }, '*');
  }
}

function finishTravel() {
  if (destination === null) return;
  clearTimeout(arrivalTimer);
  clearTimeout(tunnelTimer);
  if (destination !== current) arrive(destination);
  destination = null;
  car.classList.remove('passing');
}

function travel(index) {
  if (!riding || destination !== null || drawer.open || index < 0 || index === current) return;
  if (index > last) return showTicket(true);
  if (reduced || car.classList.contains('full')) return arrive(index);
  destination = index;
  glass?.travel();
  car.classList.add('passing');
  arrivalTimer = setTimeout(() => arrive(index), 300);
  tunnelTimer = setTimeout(finishTravel, 620);
}

function toggleFull() {
  finishTravel();
  const full = car.classList.toggle('full');
  el('back').hidden = !full;
  updateExpand();
  (full ? el('back') : el('expand')).focus({ preventScroll: true });
}

function present(heading, pass) {
  focusBefore = document.activeElement;
  el('heading').textContent = heading;
  el('pass').hidden = !pass;
  el('index').hidden = pass;
  if (drawer.showModal) drawer.showModal();
  else drawer.setAttribute('open', '');
  el('close').focus();
  drawer.scrollTop = 0;
}

function closeDrawer() {
  if (drawer.close) drawer.close();
  else drawer.removeAttribute('open');
  focusBefore?.focus({ preventScroll: true });
}

function showTicket(end = false) {
  finishTravel();
  const canvas = el('pass').querySelector('canvas');
  const available = drawTicket(canvas, {
    title: document.title, signature: el('author').textContent,
    date: car.dataset.date, stops: frames.map(f => f.name), current, visited,
  });
  const preview = window.self !== window.top;
  canvas.hidden = !available;
  el('record').textContent = '沿途已到访 ' + visited.size + ' / ' + frames.length + ' 站'
    + (preview && available ? '，独立打开导出的网页可保存车票。' : '');
  el('save').hidden = preview || !available;
  present(end ? '终点站' : '我的车票', true);
}

function showIndex(diary) {
  finishTravel();
  const list = el('index');
  list.replaceChildren();
  list.className = diary ? 'journal' : 'route';
  let active, previous;
  frames.forEach((frame, index) => {
    if (frame.book && frame.book !== previous) {
      const heading = document.createElement('h3');
      heading.textContent = frame.book;
      list.append(heading);
    }
    previous = frame.book;
    const jump = document.createElement('button');
    if (current === index) {
      jump.setAttribute('aria-current', 'step');
      active = jump;
    }
    if (visited.has(index)) jump.classList.add('seen');
    if (!diary) {
      const thumbnail = frame.image.cloneNode(false);
      thumbnail.removeAttribute('data-mio-asset');
      thumbnail.loading = 'lazy';
      thumbnail.alt = '';
      jump.append(thumbnail);
    }
    const text = document.createElement('span');
    text.textContent = (index + 1) + '　' + frame.name;
    if (diary) {
      for (const detail of [frame.caption, frame.prompt]) {
        if (!detail) continue;
        const note = document.createElement('small');
        note.textContent = detail;
        text.append(note);
      }
    }
    jump.append(text);
    jump.onclick = () => {
      closeDrawer();
      travel(index);
    };
    list.append(jump);
  });
  present(diary ? '旅行日记' : '沿途各站', false);
  active?.scrollIntoView?.({ block: 'center' });
}

el('close').onclick = closeDrawer;
drawer.addEventListener('close', () => el('index').replaceChildren());
el('ticket').onclick = () => showTicket();
el('map').onclick = () => showIndex(false);
el('diary').onclick = () => showIndex(true);
el('save').onclick = () => {
  const link = document.createElement('a');
  link.download = '永夜列车-纪念车票.png';
  link.href = el('pass').querySelector('canvas').toDataURL('image/png');
  link.click();
};
el('restart').onclick = () => {
  closeDrawer();
  if (car.classList.contains('full')) toggleFull();
  travel(0);
};
el('sound').onclick = async () => {
  const enabled = await audio.toggle();
  el('sound').setAttribute('aria-pressed', String(enabled));
};
function daylight(on) {
  car.classList.toggle('day', on);
  el('lamp').setAttribute('aria-pressed', String(on));
  glass?.setDay(on);
}
el('lamp').onclick = () => daylight(!car.classList.contains('day'));
el('prev').onclick = () => travel(current - 1);
el('next').onclick = () => travel(current + 1);
el('expand').onclick = el('back').onclick = toggleFull;

let start, suppressClick = false;
pane.addEventListener('pointerdown', event => {
  if (!event.isPrimary) { start = null; return; }
  start = { x: event.clientX, y: event.clientY };
  suppressClick = false;
});
pane.addEventListener('pointercancel', () => { start = null; });
pane.addEventListener('pointerup', event => {
  if (!start) return;
  const dx = start.x - event.clientX, dy = start.y - event.clientY;
  start = null;
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 40) return;
  suppressClick = true;
  travel(current + Math.sign(Math.abs(dx) > Math.abs(dy) ? dx : dy));
});
pane.addEventListener('click', event => {
  if (suppressClick && event.detail) event.stopPropagation();
  suppressClick = false;
}, true);
let wheel = 0, lastWheel = -Infinity, lastTurn = -Infinity;
car.addEventListener('wheel', event => {
  if (drawer.open || event.ctrlKey) return;
  const now = performance.now();
  if (now - lastWheel > 160) wheel = 0;
  lastWheel = now;
  if (destination !== null || now - lastTurn < 680) return;
  wheel += (event.deltaY || event.deltaX) * (event.deltaMode ? 20 : 1);
  if (Math.abs(wheel) < 44) return;
  lastTurn = now;
  travel(current + Math.sign(wheel));
  wheel = 0;
}, { passive: true });
document.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
  if (drawer.open) {
    if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); }
    return;
  }
  if (!riding) {
    if (event.key === 'Enter' && !event.repeat) el('board').click();
    return;
  }
  const keys = { ArrowLeft: current - 1, ArrowRight: current + 1, PageUp: current - 1,
    PageDown: current + 1, Home: 0, End: last };
  if (Object.hasOwn(keys, event.key)) {
    event.preventDefault();
    travel(keys[event.key]);
  } else if (event.key === 'Escape' && car.classList.contains('full')) toggleFull();
});

const layer = el('foreground-src')?.value;
if (layer?.startsWith('data:image/')) {
  const foreground = new Image();
  foreground.alt = '';
  foreground.id = 'foreground';
  foreground.src = layer;
  pane.append(foreground);
  if (!reduced) {
    car.addEventListener('pointermove', event => {
      const x = (event.clientX / innerWidth - 0.5) * 22;
      const y = (event.clientY / innerHeight - 0.5) * 12;
      foreground.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    });
  }
}

const platform = el('platform');
document.body.classList.add('aboard');
frames.forEach(f => { f.node.hidden = true; });
platform.hidden = false;
car.hidden = true;
let station;
el('board').onclick = () => {
  if (el('board').disabled) return;
  el('board').disabled = true;
  platform.classList.add('departing');
  const board = () => {
    station?.destroy();
    station = null;
    platform.hidden = true;
    car.hidden = el('expand').hidden = el('cabin').hidden = el('glass').hidden = false;
    riding = true;
    arrive(boardingAt);
    el('expand').focus({ preventScroll: true });
    glass = mountGlass(el('glass'), reduced);
    glass?.setFrame(frames[current].image);
  };
  if (reduced) board();
  else {
    openTimer = setTimeout(board, 900);
    station?.depart();
  }
};
window.addEventListener('message', event => {
  if (window === window.parent || event.source !== window.parent || !event.data) return;
  const { type, frame, direction } = event.data;
  if (type === 'mio-reader-restore' && Number.isSafeInteger(frame)) {
    boardingAt = Math.max(0, Math.min(frame, last));
    if (riding) travel(boardingAt);
  } else if (type === 'mio-reader-turn' && (direction === 1 || direction === -1)) {
    if (riding) travel(current + direction);
    else if (direction === 1) el('board').click();
  }
});
window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  clearTimeout(openTimer);
  clearTimeout(arrivalTimer);
  clearTimeout(tunnelTimer);
  station?.destroy();
  glass?.destroy();
  audio.destroy();
});
station = mountStation(platform.querySelector('canvas'), reduced);
