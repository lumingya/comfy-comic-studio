// The platform and the engine share one vanishing point. Render their painted
// detail only on resize, then move the whole train along the rails.
function mountStation(canvas, reduced) {
  const noop = { depart() {}, destroy() {} };
  if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return noop;
  const view = canvas.getContext('2d');
  if (!view) return noop;
  const sky = document.createElement('canvas');
  const engine = document.createElement('canvas');
  const lamp = document.createElement('canvas');
  let ctx, w, h, scale, horizon, vanishing, nose, seed;
  let frame, last = -Infinity, departure, density, disposed = false;
  const start = performance.now();
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);

  function rect(x, y, width, height, fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, width, height);
  }
  function oval(x, y, rx, ry, fill) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, 2 * Math.PI);
    ctx.fill();
  }
  function line(x, y, endX, endY, color, weight = 1) {
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(endX, endY);
    ctx.stroke();
  }
  function shape(points, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
    ctx.closePath();
    ctx.fill();
  }
  function wash(y, bottom, ...colors) {
    const gradient = ctx.createLinearGradient(0, y, 0, bottom);
    colors.forEach((color, index) => gradient.addColorStop(index / (colors.length - 1), color));
    return gradient;
  }
  function halo(x, y, radius, color) {
    const light = ctx.createRadialGradient(x, y, 0, x, y, radius);
    light.addColorStop(0, color);
    light.addColorStop(1, color.slice(0, 7) + '00');
    rect(x - radius, y - radius, radius * 2, radius * 2, light);
  }
  function star(x, y, radius, color) {
    const a = radius * 0.16;
    shape([x - radius, y, x - a, y - a, x, y - radius * 1.6, x + a, y - a,
      x + radius, y, x + a, y + a, x, y + radius * 1.6, x - a, y + a], color);
  }

  function skyAndHills() {
    const size = Math.min(w, h);
    rect(0, 0, w, h, wash(0, horizon, '#040f26', '#0c2141', '#174267', '#5697aa', '#facca1'));
    // A curved belt of dust, fading into the light above the mountain ridge.
    for (let i = 0; i < 2400; i++) {
      const v = random();
      const spread = random() + random() + random() - 1.5;
      const x = w * (0.85 - v * 0.55 + spread * 0.22);
      const y = h * (0.54 * v * v - 0.04);
      if (i < 90) halo(x, y, size * (0.02 + random() * 0.12), '#9fcfff0b');
      else rect(x, y, random() * 1.2, 1, '#d2e3ff66');
    }
    for (let i = 0; i < 600; i++) {
      const x = w * random(), y = h * random() * 0.55;
      if (i < 22) {
        halo(x, y, 8, '#b1efff4c');
        star(x, y, 1 + random() * 2, '#d6f2ffe0');
      } else {
        const r = Math.pow(random(), 4) * 0.9 + 0.3;
        oval(x, y, r, r, '#eaf9ff99');
      }
    }
    const mx = w * 0.771, my = h * 0.235, radius = size * 0.058;
    halo(mx, my, radius * 6, '#81d3ff6a');
    halo(mx, my, radius * 1.55, '#fffde596');
    oval(mx, my, radius, radius, wash(my - radius, my + radius, '#fffbe7', '#ffe6ba'));
    for (let i = 0; i < 65; i++) {
      const angle = random() * 6.28, distance = random() * 0.85 * radius;
      const r = random() * radius * 0.13;
      oval(mx + Math.sin(angle) * distance, my + Math.cos(angle) * distance, r, r, '#be96721b');
    }
    for (let i = 0; i < 110; i++) {
      const x = random() * w, y = h * (0.25 + random() * 0.27);
      if (x < w * 0.6 && y < h * 0.45) continue;
      const length = (0.02 + random() * 0.16) * w;
      for (let j = 0; j < 7; j++) {
        oval(x + random() * length, y + random() * h * 0.01,
          random() * length * 0.58, h * (0.0005 + random() * 0.0028), '#cbdde515');
      }
    }
    halo(w * 0.22, h * 0.305, Math.min(w * 0.46, h * 0.8), '#04142dd4');
    for (let layer = 0; layer < 4; layer++) {
      const points = [0, horizon];
      let ridge = 0;
      for (let i = 0; i <= 580; i++) {
        const t = i / 580;
        ridge = ridge * 0.96 + (random() - 0.5) * 0.009;
        const altitude = Math.sin(t * 13 + layer * 7) * 0.68 + Math.cos(t * 47 + layer);
        const y = (0.498 + 0.04 * layer + altitude * 0.016 + ridge) * h;
        points.push(t * w, y);
        if (layer >= 2 && random() < 0.4) {
          const rise = size * random() * 0.024;
          points.push(t * w + rise * 0.22, y - rise, t * w + rise * 0.44, y + 1);
        }
      }
      points.push(w, horizon);
      shape(points, ['#44708a', '#2b506a', '#17394f', '#0d2539'][layer]);
    }
    for (let i = 0; i < 180; i++) {
      const x = w * random(), y = horizon - h * random() * 0.055;
      const width = size * (0.008 + random() * 0.025);
      rect(x, y, width, horizon - y, '#091f33');
      shape([x - 2, y, x + width / 2, y - width / 2, x + width + 2, y], '#091f33');
      for (let j = 0; j < 3; j++) {
        if (random() > 0.58) continue;
        const lx = x + width * (j + 0.5) / 3;
        halo(lx, y + 5, 7, '#ffa14f50');
        rect(lx, y + 3, width / 7, width / 5, '#ffe6ad');
      }
    }
  }

  function platform() {
    rect(0, horizon, w, h, wash(horizon, h, '#10415c', '#142e43', '#253e52', '#091627'));
    const slope = scale / (nose - vanishing);
    const ray = (y, color, weight) =>
      line(vanishing, horizon, w, horizon + (w - vanishing) * slope * y, color, weight * scale);
    for (let i = 0; i < 30; i++) {
      const x = w * Math.pow(i / 30, 2);
      line(x, horizon + (x - vanishing) * slope * 85,
        x + 76 * scale, horizon + (x + 76 * scale - vanishing) * slope * 146, '#081525', 5 * scale);
    }
    for (const height of [94, 129, 150]) {
      ray(height + 3, '#071325', 7);
      ray(height, '#8aa6af', 1.8);
    }
    ray(171, '#e6ab6c', 3);
    ray(180, '#b88256', 1);
    for (let i = -15; i < 12; i++) {
      const x = w * i / 10;
      line(vanishing, horizon, x, h, '#040e2045', 1);
    }
    for (let i = 0; i < 2000; i++) {
      const x = random() * w, y = horizon + random() * (h - horizon);
      rect(x, y, random() * 43, random() * 1.8, i % 2 ? '#c4ecff12' : '#00081e30');
    }
  }

  // Project a rectangle in the plane of the carriage, preserving the taper
  // even for a portrait viewport with a much shorter visible stretch of track.
  function train() {
    const d = (nose - vanishing) / scale;
    const depth = x => d / (d - x);
    const side = (left, top, right, bottom, color) => {
      const a = depth(left), b = depth(right);
      shape([left * a, top * a, right * b, top * b, right * b, bottom * b, left * a, bottom * a], color);
    };
    ctx.save();
    ctx.translate(nose, horizon);
    ctx.scale(scale, scale);
    for (let i = 17; i >= 0; i--) {
      const x = -353 - i * 470;
      if (x * depth(x) < -nose / scale - 8) continue;
      side(x - 470, -86, x, 98, '#061326');
      side(x - 460, -101, x, -80, '#152e3d');
      side(x - 460, -100, x, -96, '#9db8c6');
      side(x - 460, -84, x, 68, '#0c2736');
      for (const y of [-78, 23, 30, 64]) side(x - 460, y, x, y + 2, '#dc9953');
      for (let win = 0; win < 9; win++) {
        const a = x - 14 - win * 49;
        side(a - 39, -63, a, 10, '#03162b');
        side(a - 36, -59, a - 3, 7, random() < 0.15 ? '#7c5e41' : '#ffb957');
        side(a - 34, -57, a - 6, -26, '#ffe2a2b0');
        side(a - 37, -39, a, -36, '#39261e');
        side(a - 35, -59, a - 30, 7, '#ac521b');
        const p = depth(a - 18);
        halo((a - 18) * p, -22 * p, 61 * p, '#ffae453e');
        if (random() < 0.52) {
          oval((a - 18) * p, -11 * p, 7 * p, 11 * p, '#422c2b');
          side(a - 31, -4, a - 6, 7, '#422c2b');
        }
      }
      for (let j = 0; j < 4; j++) {
        const wx = x - [38, 102, 357, 419][j], p = depth(wx);
        oval(wx * p, 97 * p, 21 * p, 29 * p, '#06111d');
        oval(wx * p, 97 * p, 10 * p, 14 * p, '#273649');
      }
    }
    side(-385, -77, 0, 76, '#071929');
    side(-368, -116, -218, 40, '#164150');
    side(-384, -126, -205, -111, '#08192a');
    side(-384, -125, -205, -122, '#bfd3cc');
    for (const x of [-354, -287]) {
      side(x, -99, x + 52, -20, '#071525');
      side(x + 5, -94, x + 47, -25, '#ffbd5c');
      side(x + 7, -92, x + 45, -70, '#ffe1a4');
      side(x + 25, -94, x + 28, -21, '#4c3223');
    }
    side(-365, -8, -228, -4, '#efa952');
    for (const x of [-301, -223, -139, -59]) {
      const p = depth(x);
      ctx.save();
      ctx.translate(x * p, 88 * p);
      ctx.scale(0.86 * p, p);
      for (const [r, color] of [[43, '#030e1c'], [40, '#516575'], [36, '#081723']]) {
        oval(0, 0, r, r, color);
      }
      for (let i = 0; i < 8; i++) {
        ctx.rotate(Math.PI / 8);
        line(-35, 0, 35, 0, '#405366', 3);
      }
      oval(0, 0, 10, 10, '#b59d7e');
      ctx.restore();
    }
    side(-324, 81, -39, 88, '#a5afb1');
    side(-314, 88, -39, 93, '#283647');
    // Enamel boiler, copper bands, handrail, safety valves and chimney.
    side(-238, -78, -10, 56, wash(-78, 52, '#61798a', '#1b394c', '#09182a', '#06101f'));
    for (const x of [-215, -145, -78, -42]) {
      side(x, -75, x + 6, 56, '#061221');
      side(x, -74, x + 2, 48, '#bb9366');
    }
    for (const x of [-161, -106]) {
      const p = depth(x);
      oval(x * p, -81 * p, 18 * p, 21 * p,
        wash(-103 * p, -60 * p, '#8b9d9f', '#203141', '#0f1d2c'));
      side(x - 18, -79, x + 18, -74, '#cf9660');
    }
    side(-246, -16, 0, -12, '#dbab6e');
    side(-360, 38, 65, 53, '#070e19');
    side(-360, 38, 65, 41, '#c9af85');
    shape([-58,-62,-67,-136,-22,-136,-32,-62], '#07182a');
    rect(-71, -143, 53, 12, '#193344');
    rect(-71, -143, 53, 3, '#ecd7ac');
    rect(-65, -125, 41, 5, '#d8a35c');
    rect(-58, -119, 4, 48, '#587382');
    for (const [rx, ry, color] of [
      [60, 79, '#051223'], [57, 75, '#b78b51'], [55, 72, '#061422'],
      [50, 66, '#506070'], [48, 63, wash(-68, 55, '#233e4a', '#081627', '#030e1c')],
    ]) oval(0, -12, rx, ry, color);
    for (let i = 0; i < 20; i++) {
      const angle = i * Math.PI / 10;
      oval(52 * Math.cos(angle), -12 + 69 * Math.sin(angle), 1.3, 1.7, '#d2b78a');
    }
    line(-29, -10, 28, -10, '#a68153', 3);
    oval(0, -10, 16, 20, '#bf9350');
    oval(0, -10, 13, 17, '#163146');
    star(0, -10, 8, '#f1cc7d');
    rect(-61, 52, 127, 42, '#08101b');
    for (let i = -5; i <= 5; i++) line(i * 10, 90, i * 13 + 5, 123, '#46515a', 4);
    rect(-64, 123, 137, 5, '#101b24');
    rect(-65, 61, 136, 19, '#8c3729');
    rect(-65, 61, 136, 3, '#ffc774');
    for (const x of [-44, 46]) {
      oval(x, 74, 13, 14, '#263142');
      oval(x + 1, 76, 12, 13, '#050e16');
      halo(x, 46, 33, '#ff9029b3');
      oval(x, 46, 6, 7, '#ffe0a2');
    }
    oval(0, -85, 19, 20, '#0c1d2b');
    oval(0, -85, 17, 17, '#cb9459');
    halo(0, -85, 92, '#ffba4987');
    halo(0, -85, 40, '#ffbd54da');
    oval(0, -85, 12, 13, '#fffad2');
    star(0, -85, 23, '#fff6c688');
    ctx.restore();
  }

  function wetRails() {
    // Reflect the train about the receding rail, then break it into wet streaks.
    const slope = 131 * scale / (nose - vanishing);
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.transform(1, 1.7 * slope, 0, -0.7, 0, 1.7 * (horizon - slope * vanishing));
    ctx.drawImage(engine, 0, 0, w, h);
    ctx.restore();
    for (let i = 0; i < 670; i++) {
      const x = random() * nose;
      const y = horizon + (x - vanishing) * slope * (1 + random() * 1.2);
      rect(x, y, random() * 38, random() * 2, i % 5 ? '#0d243da1' : '#ffcb724d');
    }
  }

  function platformLamp() {
    const ink = '#071325';
    const amber = '#f7bc69';
    ctx.translate(126, 442);
    rect(-6, -376, 12, 377, ink);
    rect(-6, -359, 2, 352, '#bc9967');
    rect(-11, -78, 22, 76, ink);
    for (const y of [-356, -331, -83, -77, -9]) rect(-13, y, 26, 4, '#674c36');
    rect(-18, -10, 36, 13, ink);
    halo(0, -387, 117, '#ffad472f');
    halo(0, -387, 55, '#f69d39bb');
    shape([-24,-414, 24,-414, 15,-357, -15,-357], ink);
    shape([-20,-413, 20,-413, 12,-361, -12,-361], wash(-413, -361, amber, '#fffddb', amber));
    rect(-1.5, -414, 3, 55, '#88582e');
    shape([-32,-411, 0,-436, 32,-411], ink);
    rect(-31, -415, 62, 2, '#d79b58');
    oval(0, -435, 4, 5, amber);
    halo(0, -386, 53, '#ffd5768a');
    // A small cat waits beside the last lamp.
    ctx.fillStyle = ink;
    ctx.fill(new Path2D('M-90 1 Q-96 -8 -87 -22 L-87 -31 L-90 -40 L-82 -35 L-76 -43 L-74 -32 Q-67 -24 -67 -15 Q-55 -2 -68 0 Z'));
    ctx.strokeStyle = ink;
    ctx.lineWidth = 4;
    ctx.stroke(new Path2D('M-70 -2 Q-56 3 -48 -5 T-38 -4'));
    line(-77, -41, -74, -32, '#f0b269', 1.4);
  }

  function resize() {
    if (disposed) return;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(2600000 / (width * height)));
    if (w === width && h === height && density === ratio) return;
    w = width;
    h = height;
    density = ratio;
    horizon = h * 0.672;
    vanishing = -w * 0.055;
    nose = w * (w < h ? 0.683 : 0.744);
    scale = Math.min(h * 0.35, w * 0.59) / 300;
    seed = 8629;
    const prepare = (surface, width, height, dpi) => {
      surface.width = Math.max(1, Math.round(width * dpi));
      surface.height = Math.max(1, Math.round(height * dpi));
      ctx = surface.getContext('2d');
      ctx.scale(surface.width / width, surface.height / height);
    };
    prepare(canvas, w, h, ratio);
    prepare(sky, w, h, ratio);
    skyAndHills();
    platform();
    prepare(engine, w, h, ratio);
    train();
    wetRails();
    prepare(lamp, 252, 452, Math.min(3, ratio * scale));
    platformLamp();
    paint(performance.now());
  }

  function paint(now) {
    const t = reduced ? 3 : (now - start) / 1000;
    const arriving = Math.max(0, 1 - t / 2.6);
    const leaving = departure === undefined ? 0 : Math.min(1, (now - departure) / 900);
    const zoom = 1 - 0.27 * arriving ** 3 + 0.95 * leaving ** 2;
    const lampScale = Math.min(h * 0.00123, w * 0.0015);
    ctx = view;
    ctx.drawImage(sky, 0, 0, w, h);
    for (let i = 1; i < 20; i++) {
      const a = (1 + Math.sin(i * 15 + t * 1.7)) / 2;
      star((i * 0.618 % 1) * w, (i * 0.131 % 0.44) * h, a * 3, '#f8f3dcbb');
    }
    ctx.save();
    ctx.translate(vanishing, horizon);
    ctx.scale(zoom, zoom);
    ctx.translate(-vanishing, -horizon);
    for (let i = 0; i < 19; i++) {
      const age = (i / 19 + t * 0.095) % 1;
      const x = nose - scale * (44 + 202 * age ** 1.4 + 13 * Math.sin(i * 4) * age);
      const y = horizon - scale * (146 + 75 * age ** 0.6 + 7 * Math.sin(i * 6.8));
      ctx.globalAlpha = 1 - age;
      halo(x, y, (20 + 63 * age) * scale, '#c1dce64a');
    }
    ctx.globalAlpha = 1;
    ctx.drawImage(engine, 0, 0, w, h);
    ctx.restore();
    ctx.drawImage(lamp, w * 0.929 - 126 * lampScale, h * 0.91 - 442 * lampScale,
      252 * lampScale, 452 * lampScale);
  }
  function animate(now) {
    if (disposed || document.hidden || reduced) return;
    if (w && now - last >= (now - start > 2600 && departure === undefined ? 64 : 30)) {
      paint(now);
      last = now;
    }
    frame = requestAnimationFrame(animate);
  }
  function visibility() {
    cancelAnimationFrame(frame);
    if (!document.hidden && !reduced) frame = requestAnimationFrame(animate);
  }
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  if (observer) observer.observe(canvas);
  else window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', visibility);
  resize();
  visibility();
  return {
    depart() {
      if (!reduced) departure = performance.now();
    },
    destroy() {
      disposed = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', visibility);
      sky.width = engine.width = lamp.width = 0;
    },
  };
}
