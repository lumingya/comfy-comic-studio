// Four physical planes: painted silk, cut paper hills, a hanging scroll, and flowering boughs.
// The scroll owns a real image. It never needs a sample of the visitor's artwork.
function createScene({ stage, tools, frames, open, initial, reduced, signal }) {
  const seasons = [
    { name: '落樱', sun: '#ffeeae', mist: '#fff4ca', edge: '#bf925a', hills: ['#a5b7a1', '#6d998b', '#3b7a73', '#235353', '#113b37'], blooms: ['#faacaa', '#ffd3c0', '#fff1db'] },
    { name: '夜萤', sun: '#fffad0', mist: '#a6d9da', edge: '#84c5b3', hills: ['#517687', '#345978', '#214c5b', '#143945', '#092735'], blooms: ['#98d6bc', '#b2e0c8', '#e6e8b6'] },
    { name: '初雪', sun: '#fffdf2', mist: '#ecfcff', edge: '#e2eff1', hills: ['#aec3cb', '#8ba9bd', '#5e829d', '#456480', '#243e57'], blooms: ['#afd2df', '#ebfcfa', '#fffefa'] },
  ];
  let index = initial, season = 0, still = reduced, paused = false, disposed = false;
  let width = 0, height = 0, drag, dragged = false;
  const host = document.createElement('div');
  host.className = 'ukiyo';
  stage.append(host);

  function add(tag, className, parent = host) {
    const node = document.createElement(tag);
    node.className = className;
    parent.append(node);
    return node;
  }

  const sky = add('canvas', 'ukiyo-sky');
  const hills = add('canvas', 'ukiyo-hills');
  const scroll = add('button', 'ukiyo-scroll');
  scroll.type = 'button';
  const boughs = add('canvas', 'ukiyo-boughs');
  const air = add('div', 'ukiyo-air');
  [sky, hills, boughs, air].forEach(node => node.setAttribute('aria-hidden', 'true'));
  const foreground = document.getElementById('foreground-src')?.value;
  if (/^(?:data:image\/|blob:)/i.test(foreground || '')) {
    const layer = add('img', 'ukiyo-extra');
    layer.alt = '';
    layer.src = foreground;
    layer.onerror = () => layer.remove();
  }
  const mood = add('button', 'ukiyo-mood', tools);
  const motion = add('button', 'ukiyo-motion', tools);
  mood.type = motion.type = 'button';
  const rad = Math.PI * 2;
  let seed;
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  function ellipse(c, x, y, rx, ry, color, angle = 0) {
    c.fillStyle = color;
    c.beginPath();
    c.ellipse(x, y, rx, ry, angle, 0, rad);
    c.fill();
  }

  function backdrop(c, w, h, p) {
    const x = w * .84, y = h * .29, r = Math.min(w * .069, h * .11);
    const halo = c.createRadialGradient(x, y, 0, x, y, 3.6 * r);
    halo.addColorStop(0, p.sun);
    halo.addColorStop(.36, p.sun + '55');
    halo.addColorStop(1, p.sun + '00');
    ellipse(c, x, y, r * 3.6, r * 3.6, halo);
    ellipse(c, x, y, r, r, p.sun);
    for (let i = 0; i < 70; i++) {
      const u = random() * w, v = random() * h * .63;
      ellipse(c, u, v, random() * r * 1.1, .25 + random() * .7, p.mist + '58');
    }
    // Silver speckle, like metallic dust on silk.
    for (let i = 0; i < 1250; i++) {
      ellipse(c, random() * w, random() * h, random() * 1.25, .42, p.sun + 'a0', -.3);
    }
    for (let i = 0; i < 5; i++) {
      c.save();
      c.translate(x + (i - 2) * r * .42, y + (i % 2) * r * .25 - i * r * .06);
      const s = r * (.045 + random() * .06);
      c.scale(s, s);
      c.fillStyle = p.hills[4];
      c.beginPath();
      c.moveTo(-2, -.84);
      c.quadraticCurveTo(-.8, -1.06, 0, -.12);
      c.quadraticCurveTo(1, -1.05, 2, -.5);
      c.quadraticCurveTo(.5, -.6, .1, .43);
      c.lineTo(-.23, .2);
      c.quadraticCurveTo(-.73, -.65, -2, -.84);
      c.fill();
      c.restore();
    }
  }

  function scenery(c, w, h, p) {
    // Continuous contours keep the folded edges and foil lines exactly registered.
    for (let i = 0; i < 5; i++) {
      const contour = [];
      const phase = i * 3.7;
      const steps = Math.min(2000, Math.floor(w / 2) + 1);
      for (let j = 0; j <= steps; j++) {
        const t = j / steps;
        const ridge = .054 * Math.sin(t * 18 + phase) + .027 * Math.cos(t * 33 + i)
          + .011 * Math.sin(t * 63 - phase) + .006 * Math.cos(t * 122 + i);
        const y = h * (.36 + i * .11 + ridge + .17 * Math.sin(t * Math.PI) + random() * .005);
        contour.push([w * t, y]);
      }
      c.beginPath();
      c.moveTo(0, h);
      for (const [x, y] of contour) c.lineTo(x, y);
      c.lineTo(w, h);
      c.fillStyle = p.hills[i];
      c.shadowColor = '#09263680';
      c.shadowBlur = 12;
      c.shadowOffsetY = -4;
      c.fill();
      c.shadowColor = 'transparent';
      c.strokeStyle = p.edge;
      c.lineWidth = .85;
      c.stroke();
      if (i >= 2) {
        // Small clusters of tall pines on the nearer ridges.
        for (let j = 2; j < steps - 2; j += 3) {
          const [x, y] = contour[j];
          if (Math.sin(x / 37 - i * 2) < 0 || random() < .4) continue;
          const size = (h * .004 + random() * h * .01) * i;
          c.fillStyle = p.hills[i];
          c.beginPath();
          for (let tier = 0; tier < 3; tier++) {
            const top = y - size + tier * size * .28;
            const span = size * (.09 + .05 * tier);
            c.moveTo(x, top);
            c.lineTo(x - span, top + size * .56);
            c.lineTo(x + span, top + size * .53);
          }
          c.fill();
        }
      }
      if (i < 3) {
        const band = c.createLinearGradient(0, h * (.36 + i * .11), 0, h * (.58 + i * .11));
        band.addColorStop(0, p.mist + '00');
        band.addColorStop(1, p.mist + '94');
        c.fillStyle = band;
        c.fillRect(0, 0, w, h);
      }
    }
    // Repeated crests cut into the foot of the stage.
    const r = Math.max(10, Math.min(h * .037, w / 28));
    c.strokeStyle = p.edge + '8c';
    c.lineWidth = .75;
    for (let i = 0; i < 5; i++) {
      for (let x = -(i % 2) * r; x < w + r; x += r * 2) {
        const y = h - (3 - i) * r * .86;
        ellipse(c, x, y, r, r, p.hills[4]);
        for (let line = 1; line <= 4; line++) {
          c.beginPath();
          c.arc(x, y, line * r / 4, Math.PI, rad);
          c.stroke();
        }
      }
    }
  }

  function blossoms(c, w, h, p) {
    const scale = Math.min(w / 1000, h / 580);
    const ink = p.hills[4];
    function flower(x, y, size) {
      c.save();
      c.translate(x, y);
      c.rotate(random() * rad);
      c.scale(size, size);
      const color = p.blooms[Math.floor(random() * 3)];
      for (let i = 0; i < 5; i++) {
        c.rotate(rad / 5);
        c.fillStyle = color;
        c.beginPath();
        c.moveTo(0, 0);
        c.bezierCurveTo(-.82, -.51, -.35, -1.22, 0, -.85);
        c.bezierCurveTo(.33, -1.27, .82, -.45, 0, 0);
        c.fill();
        ellipse(c, 0, -.26, .045, .16, '#c57762');
      }
      ellipse(c, 0, 0, .17, .17, '#f9b445');
      c.restore();
    }
    function twig(length, radius, depth) {
      const bend = length * (.1 + random() * .19);
      c.save();
      c.fillStyle = ink;
      c.beginPath();
      c.moveTo(0, -radius);
      c.quadraticCurveTo(length * .44, bend - radius, length, -radius * .4);
      c.lineTo(length, radius * .4);
      c.quadraticCurveTo(length * .44, bend + radius, -.5, radius);
      c.fill();
      c.strokeStyle = p.edge;
      c.lineWidth = Math.min(radius * .25, 1.2);
      c.beginPath();
      c.moveTo(0, -radius);
      c.quadraticCurveTo(length * .44, bend - radius, length, -radius * .4);
      c.stroke();
      c.translate(length, 0);
      if (depth) {
        for (const angle of [-.55, .33]) {
          c.save();
          c.rotate(angle + random() * .42 - .21);
          twig(length * (.55 + random() * .21), radius * .59, depth - 1);
          c.restore();
        }
      } else {
        ellipse(c, 5, -4, 13, 3, ink, -.72);
        flower(0, 0, 6 + random() * 6);
        flower(-14, 6, 3 + random() * 6);
        ellipse(c, 12, 8, 4, 3, p.blooms[0], .8);
      }
      c.restore();
    }
    function spray(x, y, rotation, direction, size) {
      c.save();
      c.translate(x, y);
      c.scale(direction * size, size);
      c.rotate(rotation);
      twig(110, 12, 4);
      c.restore();
    }
    c.shadowColor = '#11162473';
    c.shadowOffsetY = 3;
    c.shadowBlur = 4;
    spray(-12, h * .18, -.19, 1, scale * .92);
    spray(w + 10, h * .063, .28, -1, scale * .68);
    spray(w + 12, h * .937, -.42, -1, scale * .86);
    spray(-16, h * .87, -.32, 1, scale * .52);
  }

  function paint() {
    if (!width || !height || typeof CanvasRenderingContext2D === 'undefined') return;
    const dpi = Math.min(window.devicePixelRatio || 1, 1.65, Math.sqrt(1350000 / (width * height)));
    seed = 857182;
    for (const [layer, draw] of [[sky, backdrop], [hills, scenery], [boughs, blossoms]]) {
      const c = layer.getContext('2d');
      if (!c) return;
      const w = width * 1.08, h = height * 1.08;
      layer.width = Math.max(1, Math.round(w * dpi));
      layer.height = Math.max(1, Math.round(h * dpi));
      c.scale(layer.width / w, layer.height / h);
      draw(c, w, h, seasons[season]);
    }
  }

  function resize() {
    if (disposed || (width === stage.clientWidth && height === stage.clientHeight)) return;
    width = stage.clientWidth;
    height = stage.clientHeight;
    host.style.setProperty('--art-w', width * (width < height ? .89 : .77) + 'px');
    host.style.setProperty('--art-h', height * .81 + 'px');
    paint();
  }

  seed = 63991;
  for (let i = 0; i < 48; i++) {
    const flake = add('i', '', air);
    flake.style.cssText = 'left:' + (random() * 106 - 3) + '%;--drift:' + (random() * 114 - 57)
      + 'px;--time:' + (7 + random() * 9) + 's;--start:-' + (random() * 20) + 's;--size:'
      + (random() * .83 + .3) + ';--level:' + (random() * 90 + 5) + '%';
  }
  function changeSeason() {
    mood.dataset.season = host.dataset.season = ['spring', 'summer', 'winter'][season];
    mood.textContent = seasons[season].name;
    mood.title = '切换到' + seasons[(season + 1) % seasons.length].name;
    mood.setAttribute('aria-label', mood.textContent + '，' + mood.title);
    paint();
  }
  function point(x = 0, y = 0) {
    host.style.setProperty('--eye-x', Math.min(width * .03, 30) * x + 'px');
    host.style.setProperty('--eye-y', Math.min(height * .03, 23) * y + 'px');
  }
  function sync() {
    host.classList.toggle('ukiyo-paused', still || paused);
    motion.textContent = still ? '流动' : '静止';
    motion.title = still ? '开启景深和天气动画' : '暂停景深和天气动画';
    if (still || paused) {
      drag = null;
      point();
    }
  }
  function listen(node, event, callback) {
    node.addEventListener(event, callback, { signal });
  }
  listen(mood, 'click', () => {
    season = (season + 1) % seasons.length;
    changeSeason();
  });
  listen(motion, 'click', () => {
    still = !still;
    sync();
  });
  listen(host, 'pointerdown', event => {
    if (!event.isPrimary) return;
    dragged = false;
    if (still || paused) return;
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
    event.target.setPointerCapture?.(event.pointerId);
  });
  listen(host, 'pointermove', event => {
    if (paused || still || !event.isPrimary) return;
    const rect = host.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = event.clientX - (drag?.x ?? rect.left + rect.width / 2);
    const dy = event.clientY - (drag?.y ?? rect.top + rect.height / 2);
    if (drag && Math.hypot(dx, dy) > 6) dragged = true;
    const limit = n => Math.max(-1, Math.min(n, 1));
    point(limit(dx * (drag ? 4 : 2) / rect.width), limit(dy * (drag ? 4 : 2) / rect.height));
  });
  function release(event) {
    if (drag && event.pointerId !== drag.id) return;
    drag = null;
    point();
  }
  for (const event of ['pointerup', 'pointerleave', 'pointercancel']) listen(host, event, release);
  listen(scroll, 'click', event => {
    if (!dragged || !event.detail) open(index);
    dragged = false;
  });
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  if (observer) observer.observe(stage);
  else listen(window, 'resize', resize);
  changeSeason();
  sync();
  resize();
  return {
    show(next, previous) {
      index = next;
      const art = frames[index].image.cloneNode(false);
      art.loading = 'eager';
      art.draggable = false;
      art.removeAttribute('data-mio-asset');
      // Fill the available stage even for small originals without changing their aspect ratio.
      const fit = () => {
        if (!art.naturalWidth || !art.naturalHeight) return;
        const ratio = art.naturalWidth / art.naturalHeight;
        art.style.width = 'min(var(--art-w), calc(var(--art-h) * ' + ratio + '))';
      };
      if (art.naturalWidth) fit();
      else art.addEventListener('load', fit, { once: true });
      scroll.setAttribute('aria-label', '查看原图，' + frames[index].name);
      scroll.replaceChildren(art);
      if (previous >= 0 && !still && !paused) {
        art.animate?.([{ clipPath: 'inset(0 0 100%)' }, { clipPath: 'inset(0)' }],
          { duration: 500, easing: 'cubic-bezier(.3,.6,.25,1)' });
      }
    },
    pause(value) {
      paused = value;
      sync();
    },
    destroy() {
      disposed = true;
      observer?.disconnect();
      for (const layer of [sky, hills, boughs]) layer.width = layer.height = 0;
      host.remove();
      mood.remove();
      motion.remove();
    },
  };
}
