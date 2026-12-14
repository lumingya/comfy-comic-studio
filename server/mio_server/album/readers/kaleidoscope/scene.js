// 镜界 · The canvas is a temporary optical layer. The full resolution plate
// below it also serves as the reader when WebGL or animation is unavailable.
function createScene({ stage, tools, frames, go, open, initial, reduced, signal }) {
  const vertex = `
    attribute vec2 point;
    varying mediump vec2 uv;
    void main() {
      uv = point * .5 + .5;
      gl_Position = vec4(point, 0., 1.);
    }
  `;
  const fragment = `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
      precision highp float;
    #else
      precision mediump float;
    #endif
    varying mediump vec2 uv;
    uniform sampler2D plate;
    uniform int mode;
    uniform vec2 scale, cursor;
    uniform float phase, impulse, direction;
    uniform vec3 tint;

    float hash(vec2 p) {
      vec3 q = fract(p.xyx * vec3(.1031,.11369,.13787));
      q += dot(q, q.yzx + 19.19);
      return fract((q.x + q.y) * q.z);
    }
    // Mirrored edges keep the light continuous even on a portrait crop.
    vec2 mirror(vec2 x) { return 1. - abs(mod(x, 2.) - 1.); }
    vec3 spectrum(float x) {
      return .6 + .4 * cos(vec3(0., 2.094, 4.189) + x);
    }
    float bell(float x) { return 1. / (1. + x * x); }
    void main() {
      float settle = 1. - smoothstep(.12, .97, phase);
      vec2 p = (uv - vec2(.5 - .14 * direction, .53)) * scale;
      vec2 d = (uv - cursor) * scale;
      float ring = length(d);
      float touch = impulse * (1. - smoothstep(.01, .175, ring));
      vec2 offset = vec2(0.), split = vec2(0.);
      vec3 light = vec3(0.);
      float shade = 1.;

      if (mode == 0) {
        // Two ripples, one expanding through the page and one under the finger.
        float r = length(p);
        float crest = r - phase * .99 + .011 * sin(p.x * 22. + phase * 6.);
        float band = bell(crest * 16.) * (1. - smoothstep(.74, 1., phase));
        float wave = sin(crest * 62.);
        vec2 n = p / max(r, .001);
        vec2 lens = d / max(ring, .001);
        offset = n * (.067 * wave * band + .016 * settle * sin(crest * 21.));
        offset += d * touch * (.47 + .24 * cos(ring * 56.));
        split = .008 * n * band + .0034 * lens * touch;
        float spec = bell(crest * 198.) + .42 * bell((crest + .052) * 238.);
        light = spectrum(crest * 49. + p.y * 3.) * band * (.12 + .73 * spec);
        light += mix(tint, vec3(1.), .45) * touch * bell((ring - .065) * 170.) * .44;
        shade += .16 * band * wave;
      } else if (mode == 1) {
        // A twelve-facet mirror iris unfolds into the undivided plate.
        vec2 v = mix(p, d, smoothstep(.0, .1, touch));
        float r = length(v);
        float sector = .5235987756;
        float angle = atan(v.y, v.x + .00001) + .31 * settle * direction;
        float fold = abs(mod(angle + sector, 2. * sector) - sector);
        vec2 reflected = r * vec2(cos(fold + .56), sin(fold + .56));
        float amount = max(settle * (.72 + .28 * smoothstep(.0, .36, r)), touch * .7);
        offset = (reflected - v) * amount;
        float side = floor(angle / sector);
        vec2 normal = vec2(cos(side * sector), sin(side * sector));
        split = .011 * amount * normal;
        float edge = min(fold, sector - fold) * r;
        light = spectrum(fold * 10. + side * .68 + phase * 5.) *
                (.16 + .8 * bell(edge * 450.)) * amount;
        shade -= (.11 + .13 * cos(side * 4.19)) * amount;
      } else {
        // Staggered shards disperse along a diagonal, then condense into stars.
        vec2 cell = (uv - .5) * scale * 41.;
        cell.x += mod(floor(cell.y), 2.) * .5;
        vec2 id = floor(cell);
        vec2 f = fract(cell) - .5;
        float seed = hash(id), spin = hash(id.yx + .819);
        float delay = (uv.x * direction + .45 * uv.y) * .18 + seed * .33;
        if (direction < 0.) delay += .18;
        float dust = max(1. - smoothstep(delay, delay + .4, phase), touch);
        vec2 drift = vec2(direction * (.65 + seed), spin - .17);
        offset = drift * (.043 + .16 * spin) * dust * dust;
        split = .004 * vec2(spin, seed) * dust;
        vec2 star = abs(f - .46 * vec2(seed - .5, spin - .5));
        float ray = bell(110. * star.x) * bell(star.y * 6.) +
                    bell(110. * star.y) * bell(star.x * 6.);
        float glint = bell(length(star) * 32.) + ray * step(.72, spin);
        float twinkle = bell((dust - .51) * 4.6) * smoothstep(.0, .16, dust);
        light = mix(spectrum(seed * 4.), tint, .36) * glint * twinkle * 2.5;
        shade -= dust * (.1 + .3 * seed);
      }

      vec2 q = uv + offset / scale;
      vec2 fringe = split / scale;
      vec4 pixel = texture2D(plate, mirror(q));
      pixel.r = texture2D(plate, mirror(q + fringe)).r;
      pixel.b = texture2D(plate, mirror(q - fringe)).b;
      // During a hover, keep the original pixels everywhere outside the lens.
      float coverage = max(1. - smoothstep(.8, 1., phase), smoothstep(0., .08, touch));
      gl_FragColor = vec4(pixel.rgb * shade + light, pixel.a * coverage);
    }
  `;

  function make(parent, tag, name) {
    const el = document.createElement(tag);
    el.className = name;
    parent.append(el);
    return el;
  }
  const room = make(stage, 'div', 'iris');
  const field = make(room, 'div', 'iris-field');
  field.setAttribute('aria-hidden', 'true');
  // The fan, waterlines and needles of light are also present in still mode.
  for (let i = 0; i < 18; i++) {
    const facet = make(field, 'i', 'iris-facet');
    facet.style.setProperty('--turn', (i * 20 + 7) + 'deg');
    facet.style.setProperty('--lift', ((i * 29) % 43) + '%');
  }
  for (let i = 0; i < 56; i++) {
    const star = make(field, 'i', 'iris-star');
    star.style.left = ((i * 47.783 + 8) % 100) + '%';
    star.style.top = ((i * i * 19.217 + 13) % 100) + '%';
    star.style.setProperty('--ray', (i % 7 === 0 ? 18 : 2 + i % 3) + 'px');
  }
  const mount = make(room, 'div', 'iris-mount');
  const art = make(mount, 'button', 'iris-art');
  art.type = 'button';
  const canvas = make(art, 'canvas', 'iris-plane');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.hidden = true;

  let index = initial, mode = 0, direction = 1, image, pending;
  let paused = false, disposed = false, failed = false, gl, program, buffer, texture, uniforms;
  let raf = 0, started = -Infinity, touched = -Infinity, cx = .5, cy = .5, shimmer, reflection;
  let drag, dragged = false;
  const modes = ['液镜', '棱镜', '星尘'];
  const buttons = modes.map((title, i) => {
    const button = make(tools, 'button', 'iris-mode');
    button.type = 'button';
    button.textContent = title;
    button.title = reduced ? '选择' + title : '切换或重播' + title;
    button.addEventListener('click', () => {
      select(i);
      replay();
    }, { signal });
    return button;
  });
  function select(i) {
    mode = i;
    room.dataset.mode = String(i);
    buttons.forEach((button, n) => button.setAttribute('aria-pressed', String(n === i)));
  }
  select(0);

  function free() {
    if (!gl) return;
    if (texture) gl.deleteTexture(texture);
    if (buffer) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
    gl = null;
  }
  function init() {
    gl = canvas.getContext('webgl', {
      antialias: false, depth: false, premultipliedAlpha: false, powerPreference: 'low-power',
    });
    if (!gl) throw new Error('WebGL unavailable');
    program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Shader link failed');
    gl.useProgram(program);
    const point = gl.getAttribLocation(program, 'point');
    buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(point);
    gl.vertexAttribPointer(point, 2, gl.FLOAT, false, 0, 0);
    uniforms = {};
    for (const key of ['scale', 'mode', 'phase', 'direction', 'cursor', 'impulse', 'tint']) {
      uniforms[key] = gl.getUniformLocation(program, key);
    }
    texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  }

  // Bound texture and drawing-buffer memory separately from the original.
  function upload(tint) {
    if (reduced || failed || !window.requestAnimationFrame || !window.WebGLRenderingContext) return;
    try {
      if (!gl) init();
      const limit = Math.min(2048, gl.getParameter(gl.MAX_TEXTURE_SIZE));
      const ratio = Math.min(1, limit / Math.max(image.naturalWidth, image.naturalHeight));
      let source = image;
      if (ratio < 1) {
        source = document.createElement('canvas');
        source.width = Math.max(1, Math.round(image.naturalWidth * ratio));
        source.height = Math.max(1, Math.round(image.naturalHeight * ratio));
        source.getContext('2d').drawImage(image, 0, 0, source.width, source.height);
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('Texture unavailable');
      const rgb = parseInt(tint.slice(1), 16);
      gl.uniform3f(uniforms.tint, (rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255);
    } catch {
      failed = true;
      free();
    }
  }
  function fit() {
    if (!image || !image.naturalWidth || disposed) return;
    const width = mount.clientWidth, height = mount.clientHeight;
    if (!width || !height) return;
    const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
    const w = Math.max(1, Math.round(image.naturalWidth * scale));
    const h = Math.max(1, Math.round(image.naturalHeight * scale));
    art.style.width = w + 'px';
    art.style.height = h + 'px';
    if (!gl) return;
    const longest = Math.max(w, h);
    const ratio = Math.min(window.devicePixelRatio || 1, 2048 / longest, Math.sqrt(1260000 / (w * h)));
    canvas.width = Math.max(1, Math.round(w * ratio));
    canvas.height = Math.max(1, Math.round(h * ratio));
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(uniforms.scale, w / longest, h / longest);
  }
  function stop() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    started = touched = -Infinity;
    canvas.hidden = true;
    shimmer?.cancel();
    shimmer = null;
    reflection?.cancel();
    reflection = null;
  }
  function paint(now) {
    raf = 0;
    const phase = Math.min(1, Math.max(0, (now - started) / 1280));
    const impulse = Math.max(0, 1 - (now - touched) / 680);
    if (!gl || paused || disposed || (phase === 1 && !impulse)) {
      canvas.hidden = true;
      return;
    }
    gl.uniform1i(uniforms.mode, mode);
    gl.uniform1f(uniforms.direction, direction);
    gl.uniform1f(uniforms.phase, phase);
    gl.uniform2f(uniforms.cursor, cx, cy);
    gl.uniform1f(uniforms.impulse, impulse * impulse);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    canvas.hidden = false;
    raf = requestAnimationFrame(paint);
  }
  function replay() {
    stop();
    if (paused || disposed || pending || reduced || !image?.naturalWidth) return;
    const sweep = ['scale(1.08, .81)', 'scale(1.19) rotate(' + (-11 * direction) + 'deg)', 'scale(.84)'];
    reflection = field.animate?.([
      { opacity: .32, transform: sweep[mode] },
      { opacity: .88, offset: .27 },
      { opacity: .62, transform: 'none' },
    ], { duration: 1310, easing: 'cubic-bezier(.16,.6,.22,1)' });
    if (gl) {
      started = performance.now();
      raf = requestAnimationFrame(paint);
    } else {
      shimmer = art.animate?.([
        { opacity: .68, filter: 'saturate(1.65) brightness(1.24)' },
        { opacity: 1, filter: 'none' },
      ], { duration: 510, easing: 'ease-out' });
    }
  }
  canvas.addEventListener('webglcontextlost', () => {
    stop();
    failed = true;
    free();
  }, { signal });

  function show(next, previous) {
    stop();
    index = next;
    direction = next < previous ? -1 : 1;
    const frame = frames[index];
    const clone = frame.image.cloneNode(false);
    if (pending) pending.onload = pending.onerror = null;
    pending = clone;
    clone.removeAttribute('id');
    clone.removeAttribute('data-mio-asset');
    clone.hidden = false;
    clone.loading = 'eager';
    clone.draggable = false;
    clone.alt = frame.name || '画页';
    function ready() {
      if (disposed || clone !== pending) return;
      clone.onload = clone.onerror = pending = null;
      image?.remove();
      image = clone;
      art.prepend(clone);
      art.setAttribute('aria-label', '查看原图 · ' + clone.alt);
      const colors = ['#b7a4ff', '#89e5ff', '#efb3f1'].map((fallback, i) => {
        const hex = frame.palette?.[i];
        return /^#[\da-f]{6}$/i.test(hex) ? hex : fallback;
      });
      colors.forEach((color, i) => room.style.setProperty('--ink' + i, color));
      if (!image.naturalWidth) {
        art.style.width = art.style.height = '';
        return;
      }
      upload(colors[1]);
      fit();
      replay();
    }
    clone.onload = clone.onerror = ready;
    if (clone.complete && clone.naturalWidth) ready();
  }

  art.addEventListener('pointermove', event => {
    if (!gl || paused || pending || !image?.naturalWidth || event.pointerType === 'touch') return;
    const rect = art.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    cx = (event.clientX - rect.left) / rect.width;
    cy = 1 - (event.clientY - rect.top) / rect.height;
    touched = performance.now();
    if (!raf) raf = requestAnimationFrame(paint);
  }, { signal });
  room.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    dragged = false;
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
    event.target.setPointerCapture?.(event.pointerId);
  }, { signal });
  room.addEventListener('pointercancel', () => { drag = null; }, { signal });
  room.addEventListener('pointerup', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    drag = null;
    dragged = Math.hypot(dx, dy) > 10;
    if (Math.abs(dx) > Math.max(36, Math.abs(dy) * 1.35)) go(index + (dx < 0 ? 1 : -1));
  }, { signal });
  art.addEventListener('click', event => {
    if ((!dragged || !event.detail) && !pending) open(index);
  }, { signal });

  const observer = window.ResizeObserver ? new ResizeObserver(fit) : null;
  if (observer) observer.observe(mount);
  else window.addEventListener('resize', fit, { signal });
  function destroy() {
    disposed = true;
    if (pending) pending.onload = pending.onerror = null;
    observer?.disconnect();
    stop();
    free();
  }
  return {
    show,
    pause(value) {
      paused = value;
      if (paused) stop();
    },
    destroy,
  };
}
