// The chart and the close-up share a selection, but have independent cameras.
// Leaving a print always restores the reader's last view of the sky.
function createScene({ stage, tools, frames, go, open, initial, reduced, signal }) {
  const count = frames.length;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const make = (tag, className, parent) => {
    const el = document.createElement(tag);
    el.className = className;
    parent.append(el);
    return el;
  };
  const button = (parent, label, title, action) => {
    const el = make('button', 'cs-action', parent);
    el.type = 'button';
    el.textContent = label;
    el.title = title;
    el.setAttribute('aria-label', title);
    el.addEventListener('click', action, { signal });
    return el;
  };
  const picture = i => {
    const img = frames[i].image.cloneNode(false);
    img.removeAttribute('id');
    img.removeAttribute('data-mio-asset');
    img.loading = 'eager';
    img.draggable = false;
    img.alt = '';
    return img;
  };
  const root = make('div', 'cs-sky', stage);
  const dust = make('canvas', 'cs-dust', root);
  dust.setAttribute('aria-hidden', 'true');
  const map = make('div', 'cs-atlas', root);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  map.append(svg);
  const orbits = [0.41, 0.46, 0.62].map((radius, index) => {
    const ring = document.createElementNS(svg.namespaceURI, 'ellipse');
    ring.setAttribute('class', 'cs-orbit');
    if (index === 1) ring.setAttribute('stroke-dasharray', '1 7');
    svg.append(ring);
    return { ring, radius };
  });
  const tracks = ['cs-track', 'cs-route'].map(className => {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('class', className);
    svg.append(path);
    return path;
  });
  const detail = make('div', 'cs-detail', root);
  const print = button(detail, '', '查看原图', () => open(current));
  const back = button(detail, '↩  返回星图', '返回星图', () => explore(false));
  const legend = make('div', 'cs-legend', root);
  const chapter = make('strong', '', legend);
  const hint = make('span', '', legend);
  const scale = make('div', 'cs-scale', root);
  const minus = button(scale, '−', '缩小星图', () => magnify(zoom / 1.4));
  const home = button(scale, '', '复位星图', () => explore(true));
  const plus = button(scale, '＋', '放大星图', () => magnify(zoom * 1.4));
  const chart = button(tools, '星图', '返回星图或复位视角', () => explore(!focused));
  const cruise = button(tools, '巡航', '按顺序自动欣赏作品', () => {
    if (playing) return play(false);
    play(true);
    if (!focused) approach(current);
  });
  cruise.hidden = count < 2;

  // Each chapter gets its own constellation. Long chapters continue in nearby
  // groups of eight, linked by a faint, broken course in reading order.
  const groups = [];
  const stars = frames.map((frame, index) => {
    const last = groups[groups.length - 1];
    const chapter = frame.node.closest('[data-cc-book]');
    if (!last || last.chapter !== chapter || last.items.length === 8) {
      groups.push({ chapter, items: [] });
    }
    const el = make('button', 'cs-star', map);
    el.type = 'button';
    el.dataset.star = index;
    const color = frame.palette?.[1];
    if (/^#[0-9a-f]{6}$/i.test(color)) el.style.setProperty('--starlight', color + '99');
    el.title = [frame.book, frame.name || '第 ' + (index + 1) + ' 幅'].filter(Boolean).join(' · ');
    el.setAttribute('aria-label', '靠近 ' + el.title);
    const orb = make('span', 'cs-orb', el);
    const label = make('span', 'cs-label', el);
    label.textContent = String(index + 1).padStart(2, '0');
    const item = { el, orb, index };
    groups[groups.length - 1].items.push(item);
    return item;
  });
  const points = [
    [0.39, 0.50, 0.86], [0.16, 0.27, -0.45], [0.68, 0.23, 0.12],
    [0.81, 0.62, -0.28], [0.56, 0.79, 0.28], [0.19, 0.75, -0.60],
    [0.53, 0.16, -0.80], [0.63, 0.54, -0.56],
  ];
  const pointers = new Map();
  let width = 0, height = 0, zoom = 1, yaw = 0, pitch = 0, panX = 0, panY = 0;
  let current = initial, playing = false, paused = false, focused = false, disposed = false;
  let timer, repaint, flight, drag, moved = false;

  // A seeded, static exposure. Navigation never repaints this high-frequency
  // layer. All interactive geometry works without a 2D canvas context.
  function expose() {
    if (typeof CanvasRenderingContext2D === 'undefined') return;
    const ctx = dust.getContext('2d');
    if (!ctx) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2, 2400 / Math.max(width, height));
    dust.width = Math.round(width * ratio);
    dust.height = Math.round(height * ratio);
    ctx.scale(ratio, ratio);
    let seed = 731;
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    const spread = () => random() + random() + random() - 1.5;
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 105; i++) {
      const x = random() * width;
      const y = height * (0.78 - x / width * 0.60 + spread() * 0.27);
      const r = (0.03 + random() * 0.27) * Math.min(width, height);
      const gas = ctx.createRadialGradient(x, y, 0, x, y, r);
      gas.addColorStop(0, i % 4 ? '#19727625' : '#3651aa28');
      gas.addColorStop(1, '#06143900');
      ctx.fillStyle = gas;
      ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
    }
    for (let i = 0; i < Math.min(5200, width * height / 215); i++) {
      const x = random() * width;
      const y = height * (i % 3 ? random() : 0.78 - x / width * 0.6 + spread() * 0.27);
      const r = 0.22 + Math.pow(random(), 5) * 1.15;
      ctx.globalAlpha = 0.18 + random() * 0.68;
      ctx.fillStyle = i % 6 ? '#a1d6ff' : '#f4d6a7';
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      if (r > 1.28) {
        ctx.fillRect(x - 0.38, y - 5, 0.76, 10);
        ctx.fillRect(x - 3.5, y - 0.38, 7, 0.76);
      }
    }
  }

  function layout() {
    const usable = Math.max(1, height - 52);
    for (const { ring, radius } of orbits) {
      ring.setAttribute('rx', Math.max(width, usable) * radius);
      ring.setAttribute('ry', Math.min(width, usable) * radius * 0.67);
    }
    const columns = clamp(Math.round(Math.sqrt(groups.length * width / usable)), 1, groups.length);
    const rows = Math.ceil(groups.length / columns);
    const cellW = width / columns, cellH = usable / rows;
    groups.forEach(({ items }, g) => {
      const row = Math.floor(g / columns);
      const cols = Math.min(columns, groups.length - row * columns);
      const col = (row % 2 ? cols - 1 - g % columns : g % columns) + (columns - cols) / 2;
      const tall = cellW < cellH;
      const size = Math.min(Math.max(cellW, cellH) * 0.25, Math.min(cellW, cellH) * 0.38);
      items.forEach((star, j) => {
        let [u, v, z] = points[j];
        if (items.length === 1) [u, v, z] = [0.5, 0.5, 0.4 * Math.sin(g)];
        if (items.length === 2) [u, v] = j ? [0.73, 0.35] : [0.29, 0.60];
        if (items.length === 3) [u, v] = [[0.41, 0.54], [0.15, 0.26], [0.78, 0.38]][j];
        if (tall) [u, v] = [v, u];
        star.x = cellW * (col + u) - width / 2;
        star.y = cellH * (row + v) - usable / 2;
        star.z = z * size * 0.64;
        star.size = size * (items.length === 1 ? 1.36 : j ? 0.62 : 1);
      });
    });
  }

  function draw() {
    repaint = null;
    if (disposed || focused || !width || !height) return;
    const cos = Math.cos(yaw), sin = Math.sin(yaw);
    const tilt = Math.cos(pitch), lift = Math.sin(pitch);
    const depth = Math.max(width, height) * 1.65;
    const paths = ['', ''];
    const visible = [];
    const angle = (width < height ? -62 : -20) + sin * 12;
    for (const { ring } of orbits) {
      const center = (width / 2 + panX * 0.28) + ' ' + ((height - 52) / 2 + panY * 0.28);
      ring.setAttribute('transform', 'translate(' + center + ') rotate(' + angle + ') scale(' +
        Math.pow(zoom, 0.23) + ' ' + (1 + lift * 0.38) + ')');
    }
    let before;
    groups.forEach(({ items }) => {
      items.forEach((star, j) => {
        const z = star.z * cos - star.x * sin;
        const dz = star.y * lift + z * tilt;
        const perspective = depth / (depth - dz);
        const x = width / 2 + panX + zoom * perspective * (star.x * cos + star.z * sin);
        const y = (height - 52) / 2 + panY + zoom * perspective * (star.y * tilt - z * lift);
        const here = Math.round(x) + ' ' + Math.round(y);
        if (before) paths[j ? 0 : 1] += 'M' + before + 'L' + here;
        before = here;
        const active = star.index === current;
        const size = clamp(star.size * perspective * zoom, active ? 44 : 10, Math.min(width, height) * 0.65);
        star.cx = x;
        star.cy = y;
        star.diameter = size;
        const inside = x >= -size && x < width + size && y >= -size && y < height + size;
        star.el.hidden = !inside;
        if (!inside) return;
        visible.push(star);
        star.priority = size / (1 + Math.hypot(x / width - 0.5, y / height - 0.5));
        star.el.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) translate(-50%,-50%)';
        star.el.style.setProperty('--diameter', size + 'px');
        star.el.style.zIndex = active ? 1000 : Math.round(400 * perspective);
        star.el.setAttribute('aria-current', String(active));
        star.el.classList.toggle('cs-small', size < 49 && !active);
      });
    });
    tracks.forEach((path, i) => path.setAttribute('d', paths[i]));
    // The small points are real navigation targets. Only a bounded set of
    // near stars gets decoded artwork, even with hundreds of originals.
    visible.sort((a, b) => b.priority - a.priority);
    const illustrated = new Set(visible.slice(0, 18));
    illustrated.add(stars[current]);
    for (const star of stars) {
      const show = illustrated.has(star) && !star.el.hidden;
      if (show && !star.orb.firstChild) star.orb.append(picture(star.index));
      if (!show && star.orb.firstChild) star.orb.replaceChildren();
      star.el.classList.toggle('cs-point', !show);
    }
    home.textContent = Math.round(zoom * 100) + '%';
    hint.textContent = zoom > 1.1 ? '拖动平移 · 点选观赏' : '拖动旋转 · 点选观赏';
    minus.disabled = zoom <= 0.65;
    plus.disabled = zoom >= 6;
  }

  function resize() {
    if (disposed) return;
    const oldWidth = width, oldHeight = height;
    width = stage.clientWidth;
    height = stage.clientHeight;
    if (!width || !height) return;
    panX = oldWidth ? panX * width / oldWidth : 0;
    panY = oldHeight ? panY * height / oldHeight : 0;
    layout();
    expose();
    draw();
  }

  function invalidate() {
    if (repaint == null) repaint = requestAnimationFrame(draw);
  }

  function magnify(value, x = 0, y = 0) {
    const next = clamp(value, 0.65, 6);
    panX = clamp(x + (panX - x) * next / zoom, -width * next / 2, width * next / 2);
    panY = clamp(y + (panY - y) * next / zoom, -height * next / 2, height * next / 2);
    zoom = next;
    invalidate();
  }

  function schedule() {
    clearTimeout(timer);
    if (playing && !paused && !disposed && !document.hidden) {
      timer = setTimeout(() => go((current + 1) % count), 6000);
    }
  }

  function play(enabled) {
    playing = enabled;
    cruise.setAttribute('aria-pressed', String(enabled));
    cruise.textContent = enabled ? '暂停' : '巡航';
    cruise.title = enabled ? '暂停巡航' : '按顺序自动欣赏作品';
    cruise.setAttribute('aria-label', cruise.title);
    schedule();
  }

  function mode(near) {
    focused = near;
    root.classList.toggle('cs-near', near);
    map.inert = near;
    detail.hidden = !near;
    chart.setAttribute('aria-pressed', String(!near));
    chapter.textContent = frames[current].book || '万象星馆';
  }

  function explore(reset) {
    const restore = detail.contains(document.activeElement);
    play(false);
    flight?.cancel();
    print.replaceChildren();
    if (reset) {
      zoom = 1;
      yaw = pitch = panX = panY = 0;
    }
    mode(false);
    draw();
    if (restore) (stars[current].el.hidden ? chart : stars[current].el).focus({ preventScroll: true });
  }

  function approach(index) {
    const entering = !focused;
    const restore = map.contains(document.activeElement);
    current = index;
    const star = stars[index];
    pointers.clear();
    mode(true);
    flight?.cancel();
    const img = picture(index);
    print.replaceChildren(img);
    print.setAttribute('aria-label', '查看原图 ' + star.el.title);
    if (restore) back.focus({ preventScroll: true });
    if (!reduced && print.animate) {
      const x = clamp((star.cx || 0) - width / 2, -width, width);
      const y = clamp((star.cy || 0) - height / 2, -height, height);
      const from = entering ? 'translate(' + x + 'px,' + y + 'px) scale(.21)' : 'scale(.94)';
      flight = print.animate([{ transform: from, opacity: 0.25 }, { transform: 'none', opacity: 1 }],
        { duration: entering ? 560 : 380, easing: 'cubic-bezier(.2,.75,.18,1)' });
    }
    schedule();
  }

  function gesture() {
    const [a, b] = pointers.values();
    const x = b ? (a.x + b.x) / 2 : a.x;
    const y = b ? (a.y + b.y) / 2 : a.y;
    return { x, y, distance: b ? Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) : 0 };
  }

  map.addEventListener('pointerdown', e => {
    if (e.button !== 0 || paused || pointers.size >= 2) return;
    if (!pointers.size) moved = false;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    drag = gesture();
    if (drag.distance) moved = true;
  }, { signal });
  window.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId) || focused || paused) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const next = gesture();
    const dx = next.x - drag.x, dy = next.y - drag.y;
    if (!moved && Math.hypot(dx, dy) < 5) return;
    moved = true;
    if (drag.distance || zoom > 1.1 || e.shiftKey) {
      const rect = map.getBoundingClientRect();
      panX += dx;
      panY += dy;
      magnify(drag.distance ? zoom * next.distance / drag.distance : zoom,
        next.x - rect.left - width / 2, next.y - rect.top - (height - 52) / 2);
    } else {
      yaw += dx * Math.PI / width;
      pitch = clamp(pitch - dy * Math.PI / height, -1.15, 1.15);
      invalidate();
    }
    drag = next;
  }, { signal });
  const release = e => {
    if (!pointers.delete(e.pointerId)) return;
    drag = pointers.size ? gesture() : null;
    if (!drag) mode(focused);
  };
  window.addEventListener('pointerup', release, { signal });
  window.addEventListener('pointercancel', release, { signal });
  window.addEventListener('blur', () => pointers.clear(), { signal });
  map.addEventListener('click', e => {
    const el = e.target.closest('[data-star]');
    if (!el || (moved && e.detail)) return;
    const index = Number(el.dataset.star);
    if (index === current) approach(index);
    else go(index);
  }, { signal });
  map.addEventListener('wheel', e => {
    if (paused || !e.deltaY) return;
    e.preventDefault();
    const rect = map.getBoundingClientRect();
    const amount = e.deltaY * (e.deltaMode ? 16 : 1);
    magnify(zoom * Math.exp(-amount * 0.0018),
      e.clientX - rect.left - width / 2, e.clientY - rect.top - (height - 52) / 2);
  }, { passive: false, signal });
  detail.addEventListener('click', e => {
    if (e.target === detail) explore(false);
  }, { signal });
  document.addEventListener('keydown', e => {
    if (!paused && focused && e.key === 'Escape' && !e.defaultPrevented) explore(false);
  }, { signal });
  document.addEventListener('visibilitychange', schedule, { signal });
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  if (observer) observer.observe(stage);
  else window.addEventListener('resize', resize, { signal });
  resize();
  return {
    show(index, previous) {
      if (previous === -1) {
        current = index;
        explore(false);
      } else {
        approach(index);
      }
    },
    pause(value) {
      paused = value;
      pointers.clear();
      schedule();
    },
    destroy() {
      disposed = true;
      observer?.disconnect();
      clearTimeout(timer);
      if (repaint != null) cancelAnimationFrame(repaint);
      flight?.cancel();
      root.remove();
      chart.remove();
      cruise.remove();
    },
  };
}
