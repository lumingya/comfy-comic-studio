// A portal is a real miniature of the next print. Its centre, orientation and
// scale determine a reversible camera path between the two sheets.
function createScene({ stage, tools, frames, go, open, initial, reduced, signal, setLoop }) {
  const count = frames.length;
  const anchors = [[0.79, 0.26], [0.20, 0.7], [0.8, 0.73], [0.24, 0.25]];
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const ease = t => t * t * (3 - 2 * t);
  const create = (tag, className) => {
    const node = document.createElement(tag);
    node.className = className;
    return node;
  };
  const tool = (title, enabled) => {
    const button = create('button', 'ic-tool');
    button.type = 'button';
    button.textContent = title;
    button.setAttribute('aria-pressed', String(enabled));
    if (count > 1) tools.append(button);
    return button;
  };
  const stamps = tool('邮票', true);
  const loop = tool('循环', false);
  stamps.title = '显示或隐藏画中的下一幅邮票';
  loop.title = '从末幅穿回第一幅，或从第一幅退回末幅';
  let visible = true, circular = false, current = initial, paused = false;
  let front, flight, tick, pointer, suppressClick = false, disposed = false;
  let focusEntry = false;
  const field = create('div', 'ic-field');
  // The engraved chart stays outside the camera so that reverse travel has
  // a fixed point of reference even between very different image ratios.
  const chart = create('div', 'ic-chart');
  chart.setAttribute('aria-hidden', 'true');
  chart.innerHTML = `<svg viewBox="0 0 1200 760" preserveAspectRatio="xMidYMid slice">
    <g fill="none" stroke="currentColor">
      <path stroke-dasharray="8 9" d="M-40 76Q190 8 175 207T121 565Q46 650 69 470T450 325T953 76Q1111 14 1057 155T1081 603Q1170 680 1248 622"/>
      <path d="M36 330Q64 308 89 326L97 341L71 363L51 350Z M51 350L80 353L89 326M36 330L80 353"/>
      <g transform="translate(1080 583)">
        <circle r="98"/><circle r="90" stroke-dasharray="1 7" stroke-width="5"/><circle r="78"/>
        <path d="M0-119L14-14L119 0L14 14L0 119L-14 14L-119 0L-14-14Z"/>
        <path fill="currentColor" d="M0 0V-119L14-14ZM0 0H119L14 14ZM0 0V119L-14 14ZM0 0H-119L-14-14Z"/>
        <path d="M-68-68L-9-15M68-68L15-9M68 68L9 15M-68 68L-15 9"/>
      </g>
    </g>
  </svg>`;
  field.append(chart);
  stage.append(field);

  function adjacent(index, direction) {
    const next = index + direction;
    if (next >= 0 && next < count) return next;
    return circular && count > 1 ? (next + count) % count : -1;
  }

  function picture(index) {
    const image = frames[index].image.cloneNode(false);
    image.removeAttribute('data-mio-asset');
    image.removeAttribute('id');
    image.removeAttribute('hidden');
    image.className = 'ic-print';
    image.loading = 'eager';
    image.draggable = false;
    return image;
  }

  function sheet(index) {
    const root = create('div', 'ic-sheet');
    const art = picture(index);
    const measure = () => { if (root.isConnected) reflow(); };
    art.addEventListener('load', measure, { once: true });
    root.append(art);
    const next = adjacent(index, 1);
    const stamp = create('button', 'ic-stamp');
    if (next >= 0 && visible) {
      const preview = picture(next);
      preview.alt = '';
      preview.addEventListener('load', measure, { once: true });
      const seal = create('span', 'ic-seal');
      seal.setAttribute('aria-hidden', 'true');
      seal.textContent = String(next + 1).padStart(2, '0');
      const label = next === 0 ? '回到第一幅' : '进入下一幅';
      stamp.type = 'button';
      stamp.title = label + ' · ' + frames[next].name;
      stamp.setAttribute('aria-label', stamp.title);
      stamp.append(preview, seal);
      root.append(stamp);
    }
    field.append(root);
    return { root, art, stamp, index, next };
  }

  function dimensions(index, image) {
    const { node } = frames[index];
    const width = image?.naturalWidth || Number(node.dataset.width || image?.getAttribute('width'));
    const height = image?.naturalHeight || Number(node.dataset.height || image?.getAttribute('height'));
    const ratio = width && height ? width / height : 4 / 3;
    const w = Math.max(1, stage.clientWidth - clamp(stage.clientWidth * .09, 36, 124));
    const h = Math.max(1, stage.clientHeight - clamp(stage.clientHeight * .1, 36, 90));
    // A narrow strip gets a dark mat, leaving room for a usable entry point.
    return {
      w: Math.min(w, Math.max(140, h * ratio)),
      h: Math.min(h, Math.max(126, w / ratio)),
    };
  }

  function place(card) {
    const { root, art, stamp, index, next } = card;
    const size = dimensions(index, art);
    root.style.width = size.w + 'px';
    root.style.height = size.h + 'px';
    if (next < 0 || !visible) return;
    const points = frames[index].node.dataset.portal?.split(';');
    const raw = points?.[index % points.length].trim().split(/[ ,]+/).map(Number);
    const [u, v] = raw?.length === 2 && raw.every(Number.isFinite)
      ? raw.map(value => value / 100) : anchors[index % anchors.length];
    const target = dimensions(next, stamp.firstElementChild);
    const longSide = clamp(Math.min(size.w, size.h) * .27, 67, 176);
    const scale = Math.min(.6, longSide / Math.max(target.w, target.h));
    const w = target.w * scale, h = target.h * scale;
    const x = (u - .5) * size.w;
    const y = (v - .5) * size.h;
    const mx = Math.max(0, (size.w - w) / 2 - 15);
    const my = Math.max(0, (size.h - h) / 2 - 15);
    const entry = { x: clamp(x, -mx, mx), y: clamp(y, -my, my), angle: index % 2 ? -5 : 5, scale };
    stamp.style.width = w + 'px';
    stamp.style.height = h + 'px';
    stamp.style.transform = pose(entry.x, entry.y, entry.angle, 1);
    stamp.classList.toggle('ic-left', entry.x < 0);
    return entry;
  }

  function pose(x, y, angle, scale) {
    return 'translate(-50%, -50%) translate(' + x + 'px,' + y + 'px) rotate('
      + angle + 'deg) scale(' + scale + ')';
  }

  function paint(t) {
    const { parent, child, entry } = flight;
    flight.t = t;
    const zoom = entry.scale ** -t;
    const theta = -entry.angle * t * Math.PI / 180;
    const x = (1 - t) * entry.x, y = (1 - t) * entry.y;
    // Keep the centre of the stamp registered to the incoming artwork.
    const dx = zoom * (entry.x * Math.cos(theta) - entry.y * Math.sin(theta));
    const dy = zoom * (entry.x * Math.sin(theta) + entry.y * Math.cos(theta));
    parent.root.style.transform = pose(x - dx, y - dy, -entry.angle * t, zoom);
    child.root.style.transform = pose(x, y, entry.angle * (1 - t), entry.scale * zoom);
    parent.root.style.opacity = 1 - ease(clamp((t - .54) / .45, 0, 1));
    parent.stamp.style.opacity = 1 - ease(clamp(t * 4, 0, 1));
    child.root.style.opacity = ease(clamp(t * 8, 0, 1));
    child.stamp.style.opacity = ease(clamp((t - .56) / .44, 0, 1));
    chart.style.transform = 'translate(' + .045 * x + 'px,' + .045 * y + 'px)';
  }

  function reflow() {
    if (disposed || !front) return;
    if (!flight) { place(front); return; }
    flight.entry = place(flight.parent);
    place(flight.child);
    paint(flight.t);
  }

  function settle(index, rebuild = false) {
    cancelAnimationFrame(tick);
    const restore = field.contains(document.activeElement)
      || (focusEntry && document.activeElement === document.body);
    focusEntry = false;
    const reuse = !rebuild && [flight?.parent, flight?.child, front]
      .find(card => card?.index === index);
    front = reuse || sheet(index);
    for (const root of field.querySelectorAll('.ic-sheet')) {
      if (root !== front.root) root.remove();
    }
    flight = null;
    front.root.removeAttribute('inert');
    front.root.style.transform = pose(0, 0, 0, 1);
    front.root.style.opacity = front.stamp.style.opacity = '1';
    chart.style.transform = '';
    place(front);
    if (restore && !paused) {
      (front.stamp.isConnected ? front.stamp : stamps).focus({ preventScroll: true });
    }
  }

  function prepare(from, to) {
    cancelAnimationFrame(tick);
    if (flight?.parent.index === from && flight.child.index === to) return;
    if (flight) settle(current);
    const parent = front.index === from ? front : sheet(from);
    const child = front.index === to ? front : sheet(to);
    focusEntry = field.contains(document.activeElement);
    parent.root.setAttribute('inert', '');
    child.root.setAttribute('inert', '');
    field.append(child.root);
    flight = { parent, child, t: current === from ? 0 : 1 };
    reflow();
  }

  function glide() {
    const start = performance.now();
    const a = flight.t, b = flight.child.index === current ? 1 : 0;
    const duration = Math.max(130, Math.abs(b - a) * 850);
    function animate(now) {
      const t = clamp((now - start) / duration, 0, 1);
      if (t === 1) { settle(current); return; }
      paint(a + (b - a) * ease(t));
      tick = requestAnimationFrame(animate);
    }
    tick = requestAnimationFrame(animate);
  }

  function show(index, previous, step) {
    pointer = null;
    const direction = step || Math.sign(index - previous);
    if (previous < 0 || !front || reduced || paused || !visible || index === previous
        || adjacent(previous, direction) !== index) {
      current = index;
      settle(index);
      return;
    }
    prepare(direction > 0 ? previous : index, direction > 0 ? index : previous);
    current = index;
    glide();
  }

  function move(direction) {
    const target = adjacent(current, direction);
    if (target < 0 || paused) return;
    go(target, direction);
  }

  stamps.onclick = () => {
    stamps.setAttribute('aria-pressed', String(visible = !visible));
    settle(current, true);
  };
  loop.onclick = () => {
    loop.setAttribute('aria-pressed', String(circular = !circular));
    setLoop(circular);
    settle(current, true);
  };
  field.addEventListener('click', event => {
    event.stopPropagation();
    if (paused || (suppressClick && event.detail)) return;
    if (event.target.closest('.ic-stamp')) move(1);
    else if (event.target.closest('.ic-sheet')) open(current);
  }, { signal });

  let wheel = 0, lastScroll = -Infinity, lastMove = -Infinity, lastDirection;
  field.addEventListener('wheel', event => {
    if (paused || event.ctrlKey || count === 1 || pointer) return;
    event.preventDefault();
    const now = performance.now();
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    const direction = Math.sign(delta);
    if (now - lastScroll > 180 || direction !== lastDirection) wheel = 0;
    lastScroll = now;
    if (now - lastMove < 640 && direction === lastDirection) return;
    wheel += delta * (event.deltaMode ? 20 : 1);
    lastDirection = direction;
    if (Math.abs(wheel) < 48) return;
    wheel = 0;
    lastMove = now;
    move(direction);
  }, { passive: false, signal });

  field.addEventListener('pointerdown', event => {
    if (paused || !event.isPrimary || event.button !== 0 || count === 1) return;
    suppressClick = false;
    if (flight) settle(current);
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, progress: 0 };
  }, { signal });
  window.addEventListener('pointermove', event => {
    if (!pointer || event.pointerId !== pointer.id) return;
    const dx = pointer.x - event.clientX, dy = pointer.y - event.clientY;
    if (!pointer.axis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      pointer.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      suppressClick = true;
      if (field.isConnected && field.hasPointerCapture?.(event.pointerId) === false) {
        field.setPointerCapture(event.pointerId);
      }
    }
    const offset = pointer.axis === 'x' ? dx : dy;
    const direction = Math.sign(offset);
    const next = adjacent(current, direction);
    const span = pointer.axis === 'x' ? field.clientWidth : field.clientHeight;
    const t = clamp(Math.abs(offset) / clamp(span * .53, 110, 400), 0, 1);
    pointer.progress = next < 0 ? 0 : direction * t;
    if (reduced || !visible) return;
    if (next < 0 || !direction) { if (flight) settle(current); return; }
    prepare(direction > 0 ? current : next, direction > 0 ? next : current);
    paint(direction > 0 ? t : 1 - t);
  }, { signal });
  function release(event) {
    if (!pointer || event.pointerId !== pointer.id) return;
    const { progress } = pointer;
    pointer = null;
    if (event.type !== 'pointercancel' && Math.abs(progress) >= .32) move(Math.sign(progress));
    else if (flight) glide();
  }
  window.addEventListener('pointerup', release, { signal });
  window.addEventListener('pointercancel', release, { signal });

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reflow) : null;
  if (observer) observer.observe(stage);
  else window.addEventListener('resize', reflow, { signal });
  return {
    show,
    pause(value) {
      paused = value;
      pointer = null;
      if (flight) settle(current);
    },
    destroy() {
      disposed = true;
      cancelAnimationFrame(tick);
      observer?.disconnect();
      field.remove();
      stamps.remove();
      loop.remove();
    },
  };
}
