// 校样台 · Proof Press — crafted with claude-sonnet-5-5-high.
// A Vandercook-inspired proofing bench: D50 gray surround, roller impression,
// Beer-Lambert spot separation, halftone rosette loupe, and spring registration.

function createProofAudio() {
  const AC = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : undefined;
  const supported = !!AC;
  let ctx = null, master = null, noise = null, enabled = false, held = false, lastRustle = 0;

  function ensure() {
    if (!supported) return false;
    if (!ctx) {
      try {
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = 0.06;
        master.connect(ctx.destination);
        const n = Math.max(1, Math.floor(ctx.sampleRate));
        const b = ctx.createBuffer(1, n, ctx.sampleRate), d = b.getChannelData(0);
        for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
        noise = b;
      } catch (e) { ctx = master = noise = null; return false; }
    }
    return true;
  }
  const call = (m) => { try { const r = ctx[m](); if (r && r.catch) r.catch(() => {}); } catch (e) {} };
  const live = () => enabled && !held && !!ctx;
  function env(t, peak, a, d) {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
    g.connect(master);
    return g;
  }
  function burst(t, dur, type, freq, q, g) {
    const s = ctx.createBufferSource(), f = ctx.createBiquadFilter();
    s.buffer = noise; f.type = type; f.frequency.value = freq; f.Q.value = q;
    s.connect(f); f.connect(g);
    s.start(t, Math.random() * 0.5); s.stop(t + dur + 0.03);
  }
  function tone(t, type, f0, f1, dur, g) {
    const o = ctx.createOscillator();
    o.type = type; o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    o.connect(g); o.start(t); o.stop(t + dur + 0.03);
  }
  function play(fn) {
    if (!live()) return;
    try { fn(ctx.currentTime + 0.005); } catch (e) {}
  }

  return {
    supported,
    setEnabled(on) {
      enabled = !!on;
      if (enabled) { held = false; if (ensure()) call('resume'); }
      else if (ctx) call('suspend');
    },
    suspend() { held = true; if (ctx) call('suspend'); },
    resume() { held = false; if (enabled && ctx) call('resume'); },
    slide() {
      play((t) => burst(t, 0.22, 'highpass', 1800, 0.7, env(t, 0.5, 0.09, 0.13)));
    },
    press() {
      play((t) => {
        tone(t, 'sine', 60, 42, 0.14, env(t, 0.9, 0.004, 0.136));
        burst(t, 0.14, 'bandpass', 180, 0.9, env(t, 0.35, 0.004, 0.136));
      });
    },
    lock() {
      play((t) => {
        tone(t, 'sine', 1800, 1800, 0.01, env(t, 0.3, 0.0005, 0.0095));
        tone(t, 'sine', 3100, 3100, 0.01, env(t, 0.2, 0.0005, 0.0095));
      });
    },
    tick() {
      play((t) => burst(t, 0.005, 'highpass', 4500, 0.7, env(t, 0.35, 0.0004, 0.0046)));
    },
    plate(index) {
      const f = [740, 831, 988, 1175][Math.max(0, Math.min(3, (index | 0)))];
      play((t) => {
        tone(t, 'triangle', f, f, 0.12, env(t, 0.22, 0.002, 0.118));
        tone(t, 'sine', f * 2.76, f * 2.76, 0.07, env(t, 0.1, 0.001, 0.069));
      });
    },
    rustle(speed) {
      if (!live()) return;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - lastRustle < 45) return;
      const v = Math.max(0, Math.min(1, +speed || 0));
      if (v < 0.02) return;
      lastRustle = now;
      play((t) => burst(t, 0.07, 'bandpass', 900 + v * 2600, 1.1, env(t, 0.05 + v * 0.5, 0.012, 0.058)));
    },
    destroy() {
      enabled = false; held = false;
      if (ctx) call('close');
      ctx = master = noise = null;
    }
  };
}

function createProofGL(plateCanvas, loupeCanvas) {
  const VS = 'attribute vec2 a_pos;varying vec2 v_uv;void main(){v_uv=a_pos*.5+.5;gl_Position=vec4(a_pos,0.,1.);}';
  const COMMON = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform mat3 u_sep;
uniform float u_spot;
uniform vec3 u_pal[3];
uniform vec3 u_paper;
uniform vec4 u_mask;
uniform vec2 u_off[3];
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);}
vec4 sep(vec2 uv){
  if(uv.x<0.||uv.y<0.||uv.x>1.||uv.y>1.) return vec4(0.);
  vec3 s=texture2D(u_tex,uv).rgb;
  float k=1.-max(s.r,max(s.g,s.b));
  vec3 r=k>.996?vec3(1.):min(s/(1.-k),vec3(1.));
  if(u_spot>.5) return vec4(clamp(u_sep*(-log(max(r,vec3(.02)))),0.,1.),k);
  return vec4(1.-r,k);
}
vec3 inkMix(vec4 c){
  vec3 col=u_paper;
  if(u_spot>.5) col*=mix(vec3(1.),u_pal[0],c.x)*mix(vec3(1.),u_pal[1],c.y)*mix(vec3(1.),u_pal[2],c.z);
  else col*=mix(vec3(1.),vec3(.05,.62,.9),c.x)*mix(vec3(1.),vec3(.92,.08,.52),c.y)*mix(vec3(1.),vec3(1.,.93,.05),c.z);
  return col*mix(vec3(1.),vec3(.08,.075,.085),c.w);
}`;
  const PLATE = COMMON + `
uniform vec2 u_css;
uniform float u_prog,u_dir,u_wet,u_sheen;
float rev(float pos,float lag){float f=u_prog*1.18;return 1.-smoothstep(f-.09-lag,f-lag,pos);}
void main(){
  vec2 uv=v_uv;
  float pos=u_dir>0.?1.-uv.y:uv.y;
  vec4 c=vec4(sep(uv-u_off[0]/u_css).x,sep(uv-u_off[1]/u_css).y,sep(uv-u_off[2]/u_css).z,sep(uv).w);
  c*=u_mask*vec4(rev(pos,0.),rev(pos,.03),rev(pos,.06),rev(pos,.09));
  vec3 col=inkMix(c);
  float ink=clamp(1.-dot(col,vec3(1.))/max(dot(u_paper,vec3(1.)),.001),0.,1.);
  col*=.975+.05*vn(uv*u_css*.9);
  float t=(dot(uv,vec2(.57,.43))-u_sheen)/.09;
  float rough=.6+.4*vn(uv*u_css*.35);
  col+=vec3(1.,.98,.94)*u_wet*exp(-t*t)*(.15+.85*ink)*rough*.4;
  col*=1.-.07*u_wet*ink;
  float e=(pos-(u_prog*1.18-.045))/.012;
  col*=1.-.1*exp(-e*e)*step(.001,u_prog)*step(u_prog,.999);
  gl_FragColor=vec4(col,1.);
}`;
  const LOUPE = COMMON + `
uniform vec2 u_res,u_plate,u_ctr;
uniform float u_zoom;
const float PITCH=3.2;
float dotCov(vec2 pp,vec2 o,float ang,vec4 sel){
  pp-=o;
  float cs=cos(ang),sn=sin(ang);
  mat2 R=mat2(cs,-sn,sn,cs);
  vec2 g=R*pp/PITCH;
  vec2 id=floor(g)+.5;
  vec2 f=g-id;
  vec4 s=sep((id*PITCH)*R/u_plate);
  float a=clamp(dot(s,sel),0.,1.);
  float aa=.8/(PITCH*u_zoom);
  float r=mix(sqrt(a/3.14159),.72,smoothstep(.75,1.,a));
  return (1.-smoothstep(r-aa,r+aa,length(f)))*smoothstep(0.,.05,a);
}
void main(){
  vec2 q=(v_uv-.5)*u_res;
  float R=.5*min(u_res.x,u_res.y);
  float dist=length(q);
  float alpha=clamp(R-dist+.5,0.,1.);
  if(alpha<=0.){gl_FragColor=vec4(0.);return;}
  vec2 pp=u_ctr*u_plate+q/u_zoom;
  vec4 c=vec4(
    u_mask.x>.5?dotCov(pp,u_off[0],.2618,vec4(1.,0.,0.,0.)):0.,
    u_mask.y>.5?dotCov(pp,u_off[1],1.309,vec4(0.,1.,0.,0.)):0.,
    u_mask.z>.5?dotCov(pp,u_off[2],0.,vec4(0.,0.,1.,0.)):0.,
    u_mask.w>.5?dotCov(pp,vec2(0.),.7854,vec4(0.,0.,0.,1.)):0.);
  vec3 col=inkMix(c);
  col*=.96+.07*vn(pp*1.7);
  col*=1.-.28*smoothstep(R-8.,R,dist);
  gl_FragColor=vec4(col*alpha,alpha);
}`;
  const NAMES = ['u_tex', 'u_sep', 'u_spot', 'u_pal', 'u_paper', 'u_mask', 'u_off', 'u_css', 'u_prog', 'u_dir', 'u_wet', 'u_sheen', 'u_res', 'u_plate', 'u_ctr', 'u_zoom'];
  const DEF_PAL = [[0.12, 0.35, 0.62], [0.88, 0.28, 0.4], [0.96, 0.78, 0.2]], DEF_PAPER = [0.96, 0.94, 0.89];
  const dpr = () => Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
  let iw = 0, ih = 0, pw = 0, ph = 0;

  function open(canvas, frag, alpha) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    let gl = null;
    try {
      const o = { alpha, premultipliedAlpha: alpha, antialias: false, depth: false, stencil: false };
      gl = canvas.getContext('webgl', o) || canvas.getContext('experimental-webgl', o);
    } catch (e) { gl = null; }
    if (!gl || typeof gl.createShader !== 'function') return null;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { gl.deleteShader(s); return null; }
      return s;
    };
    const vs = sh(gl.VERTEX_SHADER, VS), fs = sh(gl.FRAGMENT_SHADER, frag);
    const prog = vs && fs ? gl.createProgram() : null;
    if (prog) {
      gl.attachShader(prog, vs); gl.attachShader(prog, fs);
      gl.bindAttribLocation(prog, 0, 'a_pos');
      gl.linkProgram(prog);
    }
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    if (!prog || !gl.getProgramParameter(prog, gl.LINK_STATUS)) { if (prog) gl.deleteProgram(prog); return null; }
    const buf = gl.createBuffer(), tex = gl.createTexture(), U = {};
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    NAMES.forEach((n) => { U[n] = gl.getUniformLocation(prog, n) || gl.getUniformLocation(prog, n + '[0]'); });
    return { gl, canvas, prog, buf, tex, U, has: false };
  }
  let P = open(plateCanvas, PLATE, false);
  if (!P) return null;
  let L = open(loupeCanvas, LOUPE, true);

  function shrink(img, w, h, max) {
    if (w <= max && h <= max) return img;
    const k = max / Math.max(w, h), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c;
  }
  function upload(c, src) {
    const gl = c.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, c.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      c.has = true;
    } catch (e) { c.has = false; }
  }
  function sepMatrix(pal) {
    const d = [0, 1, 2].map((i) => [0, 1, 2].map((ch) => {
      const v = pal[i] && pal[i][ch];
      return -Math.log(Math.min(1, Math.max(0.04, typeof v === 'number' ? v : 0.5)));
    }));
    const G = d.map((a, i) => d.map((b, j) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + (i === j ? 0.05 : 0)));
    const [a, b, c, dd, e, f, g, h, k] = [].concat(...G);
    const det = a * (e * k - f * h) - b * (dd * k - f * g) + c * (dd * h - e * g);
    const inv = [[e * k - f * h, c * h - b * k, b * f - c * e], [f * g - dd * k, a * k - c * g, c * dd - a * f], [dd * h - e * g, b * g - a * h, a * e - b * dd]]
      .map((r) => r.map((x) => x / det));
    const out = new Float32Array(9);
    for (let i = 0; i < 3; i++) for (let ch = 0; ch < 3; ch++)
      out[ch * 3 + i] = inv[i][0] * d[0][ch] + inv[i][1] * d[1][ch] + inv[i][2] * d[2][ch];
    return out;
  }
  function fitSize(c, s) {
    const cv = c.canvas, d = dpr();
    const w = s.width || cv.clientWidth || cv.width / d || 128;
    const h = s.height || cv.clientHeight || cv.height / d || w;
    const W = Math.max(1, Math.round(w * d)), H = Math.max(1, Math.round(h * d));
    if (cv.width !== W) cv.width = W;
    if (cv.height !== H) cv.height = H;
    c.gl.viewport(0, 0, W, H);
    return [w, h];
  }
  function common(c, s) {
    const gl = c.gl, U = c.U, m = s.mask || [1, 1, 1, 1], o = s.off || [0, 0, 0, 0, 0, 0];
    const pal = s.palette || DEF_PAL, pp = s.paper || DEF_PAPER;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, c.tex);
    gl.uniform1i(U.u_tex, 0);
    gl.uniform4f(U.u_mask, m[0] ? 1 : 0, m[1] ? 1 : 0, m[2] ? 1 : 0, m[3] ? 1 : 0);
    gl.uniform2fv(U.u_off, new Float32Array([+o[0] || 0, -o[1] || 0, +o[2] || 0, -o[3] || 0, +o[4] || 0, -o[5] || 0]));
    gl.uniform1f(U.u_spot, s.spot ? 1 : 0);
    gl.uniform3fv(U.u_pal, new Float32Array([0, 1, 2].map((i) => [0, 1, 2].map((j) => (pal[i] && typeof pal[i][j] === 'number') ? pal[i][j] : 0.5)).reduce((a, b) => a.concat(b), [])));
    gl.uniform3f(U.u_paper, pp[0], pp[1], pp[2]);
    gl.uniformMatrix3fv(U.u_sep, false, sepMatrix(pal));
  }
  const usable = (c) => c && !c.gl.isContextLost();

  return {
    get size() { return [iw, ih]; },
    setImage(img) {
      const w = img ? (img.naturalWidth || img.width || 0) : 0, h = img ? (img.naturalHeight || img.height || 0) : 0;
      iw = w; ih = h;
      [P, L].forEach((c) => {
        if (!usable(c)) return;
        c.has = false;
        if (w > 0 && h > 0) {
          const max = Math.min(c.gl.getParameter(c.gl.MAX_TEXTURE_SIZE) || 2048, 4096);
          try { upload(c, shrink(img, w, h, max)); } catch (e) { c.has = false; }
        }
      });
    },
    renderPlate(s) {
      s = s || {};
      if (!usable(P)) return;
      const gl = P.gl, U = P.U, paper = s.paper || DEF_PAPER;
      const wh = fitSize(P, s);
      pw = wh[0]; ph = wh[1];
      gl.useProgram(P.prog);
      if (!P.has) {
        gl.clearColor(paper[0], paper[1], paper[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        return;
      }
      common(P, s);
      gl.uniform2f(U.u_css, pw, ph);
      gl.uniform1f(U.u_prog, s.progress == null ? 1 : Math.max(0, Math.min(1, +s.progress || 0)));
      gl.uniform1f(U.u_dir, s.dir < 0 ? -1 : 1);
      gl.uniform1f(U.u_wet, Math.max(0, Math.min(1, +s.wet || 0)));
      gl.uniform1f(U.u_sheen, +s.sheen || 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    renderLoupe(s) {
      s = s || {};
      if (!usable(L)) return;
      try {
        const gl = L.gl, U = L.U, uv = s.uv || [0.5, 0.5];
        const wh = fitSize(L, s);
        gl.useProgram(L.prog);
        if (!L.has) {
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          return;
        }
        common(L, s);
        gl.uniform2f(U.u_res, wh[0], wh[1]);
        gl.uniform2f(U.u_plate, pw || iw || wh[0], ph || ih || wh[1]);
        gl.uniform2f(U.u_ctr, +uv[0] || 0, +uv[1] || 0);
        gl.uniform1f(U.u_zoom, Math.max(4, Math.min(24, +s.zoom || 8)));
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } catch (e) {}
    },
    destroy() {
      [P, L].forEach((c) => {
        if (!c) return;
        const gl = c.gl;
        try {
          gl.deleteTexture(c.tex);
          gl.deleteBuffer(c.buf);
          gl.deleteProgram(c.prog);
          gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch (e) {}
      });
      P = L = null;
    }
  };
}

function createScene({ stage, tools, frames, go, open, initial, reduced, signal, setLoop }) {
  const doc = stage.ownerDocument, win = doc.defaultView || window;
  const NS = 'http://www.w3.org/2000/svg';
  const ZOOMS = [4, 6, 8, 12, 16, 24];
  const KEYS = ['c', 'm', 'y', 'k'];
  const DIR = { c: [1, 0.5], m: [-0.9, 0.7], y: [0.4, -1] };
  const INK = { c: '#00aeef', m: '#ec008c', y: '#fff200', k: '#161616' };
  const NAMES = { c: '青版 C', m: '品红版 M', y: '黄版 Y', k: '黑版 K' };
  const N = frames.length, uid = Math.random().toString(36).slice(2, 8);
  const ac = new AbortController(), opt = { signal: ac.signal };
  const timers = new Set();
  const hasRaf = typeof win.requestAnimationFrame === 'function';
  const req = (cb) => hasRaf ? win.requestAnimationFrame(cb) : win.setTimeout(() => cb(win.performance.now()), 16);
  const cancel = (id) => hasRaf ? win.cancelAnimationFrame(id) : win.clearTimeout(id);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const px = (v) => v.toFixed(2) + 'px';
  const call = (o, k, ...a) => { try { return o && typeof o[k] === 'function' ? o[k](...a) : undefined; } catch (_) { return undefined; } };
  const later = (fn, ms) => { const id = win.setTimeout(() => { timers.delete(id); if (!destroyed) fn(); }, ms); timers.add(id); return id; };
  const unlater = (id) => { win.clearTimeout(id); timers.delete(id); };
  const mk = (tag, cls, parent, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; if (parent) parent.appendChild(e); return e; };
  const clear = (n) => { while (n.firstChild) n.removeChild(n.lastChild); };
  const safeColor = (c) => { c = typeof c === 'string' ? c.trim() : ''; return /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%/-]+\))$/i.test(c) ? c : '#8a8478'; };
  const colorOf = (c) => safeColor(c && typeof c === 'object' ? (c.hex || c.color) : c);
  const rgbOf = (c) => {
    const h = /^#([0-9a-f]{6}|[0-9a-f]{3})/i.exec(c);
    if (h) { let x = h[1]; if (x.length === 3) x = x.replace(/./g, '$&$&'); return [0, 2, 4].map((i) => parseInt(x.substr(i, 2), 16)); }
    const n = /^rgba?/i.test(c) && c.match(/[\d.]+/g);
    return n && n.length >= 3 ? n.slice(0, 3).map(Number) : [128, 128, 128];
  };
  const inkFor = (c) => { const [r, g, b] = rgbOf(c); return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#1a1612' : '#fbf7ee'; };
  const nodeOf = (i) => frames[i].node || frames[i].image || null;
  const srcOf = (i) => { const n = nodeOf(i); return (n && (n.currentSrc || n.src)) || frames[i].src || frames[i].url || ''; };
  const chOf = (i) => { const f = frames[i]; return f.chapter ?? f.ch ?? f.episode ?? 1; };
  const chLabel = (v) => /^\d+$/.test(String(v)) ? '第' + v + '话' : String(v);
  const multiCh = N > 1 && new Set(frames.map((_, i) => chOf(i))).size > 1;
  const palOf = (i) => { const p = frames[i].palette; return Array.isArray(p) && p.length ? p.map(colorOf) : ['#8a8478']; };
  const pageColor = (i) => { const p = palOf(i); return p[(i & 1) && p.length > 1 ? 1 : 0]; };

  // ---- audio / GL ----
  const audio = createProofAudio() || {};
  let audioOn = false, paused = false, destroyed = false;
  const snd = (k, ...a) => { if (audioOn && !paused) call(audio, k, ...a); };
  let gl = null;

  // ---- DOM ----
  stage.style.perspective = '1400px';
  stage.style.setProperty('--warp', reduced ? '0' : '1');
  stage.classList.toggle('is-still', !!reduced);
  const bench = mk('div', 'pp-bench', stage);
  const stacks = { left: mk('div', 'pp-stack is-left', bench), right: mk('div', 'pp-stack is-right', bench) };
  const edges = { left: mk('div', 'pp-edge', stacks.left), right: mk('div', 'pp-edge', stacks.right) };
  const tabsOf = { left: [], right: [] };
  const sheet = mk('div', 'pp-sheet', bench);
  const slug = mk('div', 'pp-slug', sheet);
  const barTop = mk('div', 'pp-colorbar is-top', sheet);
  const barSide = mk('div', 'pp-colorbar is-side', sheet);
  const caption = mk('div', 'pp-caption', sheet);
  caption.setAttribute('aria-hidden', 'true');
  ['tl', 'tr', 'bl', 'br'].forEach((p) => mk('div', 'pp-reg is-' + p, sheet).setAttribute('aria-hidden', 'true'));
  const plate = mk('div', 'pp-plate', sheet);
  const art = mk('img', 'pp-art', plate);
  art.alt = ''; art.draggable = false;
  const svgBox = mk('div', 'pp-svg-plates', plate);
  const glCanvas = mk('canvas', 'pp-gl', plate);
  mk('div', 'pp-impression', plate); const sheenEl = mk('div', 'pp-sheen', plate);
  const carriage = mk('div', 'pp-carriage', bench), roller = mk('div', 'pp-roller', carriage);
  const loupe = mk('div', 'pp-loupe is-docked', stage);
  loupe.setAttribute('aria-hidden', 'true');
  const lens = mk('div', 'pp-loupe-lens', loupe);
  const loupeGL = mk('canvas', 'pp-loupe-gl', lens), loupeImg = mk('div', 'pp-loupe-img', lens);
  mk('div', 'pp-loupe-ring', lens);
  const mag = mk('div', 'pp-loupe-mag', loupe, ZOOMS[2] + '×');
  loupeImg.style.backgroundRepeat = 'no-repeat';

  const defs = doc.createElementNS(NS, 'svg');
  defs.setAttribute('width', '0'); defs.setAttribute('height', '0'); defs.setAttribute('aria-hidden', 'true');
  defs.style.position = 'absolute';
  const dd = doc.createElementNS(NS, 'defs'); defs.appendChild(dd);
  const MATRIX = { c: '1 0 0 0 0  0 0 0 0 1  0 0 0 0 1  0 0 0 1 0', m: '0 0 0 0 1  0 1 0 0 0  0 0 0 0 1  0 0 0 1 0', y: '0 0 0 0 1  0 0 0 0 1  0 0 1 0 0  0 0 0 1 0' };
  ['c', 'm', 'y'].forEach((k) => {
    const f = doc.createElementNS(NS, 'filter'), m = doc.createElementNS(NS, 'feColorMatrix');
    f.setAttribute('id', 'pp-' + k + '-' + uid); f.setAttribute('color-interpolation-filters', 'sRGB');
    m.setAttribute('type', 'matrix'); m.setAttribute('values', MATRIX[k]);
    f.appendChild(m); dd.appendChild(f);
  });
  stage.appendChild(defs);

  try { gl = createProofGL(glCanvas, loupeGL); } catch (_) { gl = null; }
  let useGL = !!gl && gl.supported !== false && gl.ok !== false;
  const applyMode = () => {
    plate.classList.toggle('is-svg', !useGL);
    if (!useGL) plate.classList.remove('is-gl');
    glCanvas.hidden = !useGL;
    loupeGL.style.display = useGL ? '' : 'none';
    loupeImg.style.display = useGL ? 'none' : '';
  };
  applyMode();

  // ---- state ----
  const on = { c: true, m: true, y: true, k: true };
  let spot = false, looping = false, loupeOn = true, zi = 2, follow = false;
  let index = -1, token = 0, reprints = 0, ready = false;
  let progress = 0, wet = 0, press = 0, sweepT = 0, dryT = 0, sweeping = false, drying = false;
  let W = 960, H = 640, M = 28, fw = 1, fh = 1, dpr = 1, raf = 0, last = 0, ro = null;
  let drag = null, pendingLock = false, lockT = 0, lastWheel = 0;
  const uv = { u: 0.5, v: 0.5 };
  const S = {};
  ['cx', 'cy', 'mx', 'my', 'yx', 'yy', 'amp', 'tx', 'ty'].forEach((k) => { S[k] = { x: 0, v: 0, t: 0 }; });
  const offs = () => ['c', 'm', 'y'].map((k) => [S[k + 'x'].x + DIR[k][0] * S.amp.x, S[k + 'y'].x + DIR[k][1] * S.amp.x]);

  // ---- tools ----
  clear(tools);
  const inkBtns = KEYS.map((k) => {
    const b = mk('button', 'pp-ink', tools, k.toUpperCase());
    b.type = 'button'; b.dataset.plate = k; b.setAttribute('aria-pressed', 'true'); b.setAttribute('aria-label', NAMES[k]);
    b.style.setProperty('--ink', INK[k]);
    b.addEventListener('click', () => togglePlate(k), opt);
    return b;
  });
  const btn = (cls, label, fn, pressed) => {
    const b = mk('button', 'pp-btn ' + cls, tools, label);
    b.type = 'button'; if (pressed) b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', fn, opt);
    return b;
  };
  const spotBtn = btn('is-spot', '专色', () => toggleSpot(), true);
  btn('is-reprint', '重印', () => reprint(), false);
  const audioBtn = btn('is-audio', '声', () => toggleAudio(), true);
  audioBtn.hidden = !audio.supported;
  const loopBtn = btn('is-loop', '循环', () => toggleLoop(), true);
  loopBtn.hidden = N < 2;
  const counter = mk('div', 'pp-counter', tools);
  const nEl = mk('span', 'pp-n', counter), chEl = mk('span', 'pp-ch', counter);

  function togglePlate(k) {
    on[k] = !on[k];
    inkBtns[KEYS.indexOf(k)].setAttribute('aria-pressed', String(on[k]));
    paintPlates(); snd('tick'); kick();
  }
  function toggleSpot() {
    spot = !spot; stage.classList.toggle('is-spot', spot);
    spotBtn.setAttribute('aria-pressed', String(spot)); snd('tick'); kick();
  }
  function toggleAudio() {
    audioOn = !audioOn; audioBtn.setAttribute('aria-pressed', String(audioOn));
    if (audioOn) { call(audio, 'resume'); snd('tick'); } else call(audio, 'suspend');
  }
  function toggleLoop() {
    looping = !looping; loopBtn.setAttribute('aria-pressed', String(looping));
    if (typeof setLoop === 'function') setLoop(looping);
    snd('tick');
  }
  function toggleLoupe() {
    loupeOn = !loupeOn; loupe.hidden = !loupeOn;
    if (loupeOn) updateLoupe();
    snd('tick');
  }
  function reprint() {
    if (!ready || index < 0) return;
    reprints++; setCaption(); snd('tick'); beginPrint();
  }

  // ---- content ----
  const cmykSw = [];
  const swatch = (parent, color, key) => {
    const s = mk('span', '', parent); s.style.background = color;
    if (key) { s.dataset.plate = key; s.classList.toggle('is-off', !on[key]); cmykSw.push(s); }
  };
  function setBars() {
    clear(barTop); clear(barSide); cmykSw.length = 0;
    const pal = palOf(index);
    pal.forEach((c) => swatch(barTop, c)); KEYS.forEach((k) => swatch(barTop, INK[k], k));
    KEYS.forEach((k) => swatch(barSide, INK[k], k)); pal.forEach((c) => swatch(barSide, c));
    const t = rgbOf(pal[0]);
    sheet.style.setProperty('--paper-tint', 'rgb(' + [246, 241, 230].map((b, i) => Math.round(b * 0.93 + t[i] * 0.07)).join(',') + ')');
  }
  function setCaption() {
    const f = frames[index], nar = f.narration || f.caption || f.text || '';
    caption.textContent = nar ? String(nar) : '第 ' + (index + 1) + ' / ' + N + ' 页' + (reprints ? ' · 重印 ' + reprints : '');
  }
  function setCounter() {
    const w = Math.max(2, String(N).length);
    nEl.textContent = String(index + 1).padStart(w, '0') + '/' + String(N).padStart(w, '0');
    chEl.textContent = chLabel(chOf(index));
    counter.classList.remove('is-tick'); void counter.offsetWidth; counter.classList.add('is-tick');
    later(() => counter.classList.remove('is-tick'), 320);
  }
  function stops(list) {
    if (!list.length) return 'transparent 0 100%';
    const step = 100 / list.length;
    return list.map((i, k) => pageColor(i) + ' ' + (k * step).toFixed(2) + '% ' + ((k + 1) * step).toFixed(2) + '%').join(', ');
  }
  function buildStacks() {
    ['left', 'right'].forEach((side) => {
      const st = stacks[side], list = [];
      st.hidden = N < 2;
      tabsOf[side].forEach((t) => t.remove()); tabsOf[side] = [];
      for (let i = side === 'left' ? 0 : index + 1, e = side === 'left' ? index : N; i < e; i++) list.push(i);
      const frac = N > 1 ? (side === 'left' ? index : N - 1 - index) / (N - 1) : 0;
      st.style.setProperty('--stack-w', Math.round(clamp(6 + 50 * frac, 6, 56)) + 'px');
      edges[side].style.setProperty('--edge-stops', stops(list));
      if (!multiCh) return;
      list.forEach((i, k) => {
        if (i > 0 && chOf(i) === chOf(i - 1)) return;
        const c = pageColor(i), t = mk('div', 'pp-tab', st, String(chOf(i)).slice(0, 3));
        t.style.setProperty('--y', (k / list.length * 100).toFixed(2) + '%');
        t.style.setProperty('--tab-c', c); t.style.setProperty('--tab-ink', inkFor(c));
        tabsOf[side].push(t);
      });
    });
  }
  function buildPlates(src) {
    clear(svgBox);
    const node = nodeOf(index);
    ['c', 'm', 'y'].forEach((k) => {
      const im = node && node.tagName === 'IMG' ? node.cloneNode(false) : doc.createElement('img');
      ['id', 'data-mio-asset', 'class', 'style', 'hidden'].forEach((a) => im.removeAttribute(a));
      im.dataset.plate = k; im.alt = ''; im.draggable = false; im.setAttribute('aria-hidden', 'true');
      if (src && im.getAttribute('src') !== src) im.src = src;
      im.style.filter = 'url(#pp-' + k + '-' + uid + ')';
      im.classList.toggle('is-off', !on[k]);
      svgBox.appendChild(im);
    });
  }
  function paintPlates() {
    Array.prototype.forEach.call(svgBox.children, (im) => im.classList.toggle('is-off', !on[im.dataset.plate]));
    cmykSw.forEach((s) => s.classList.toggle('is-off', !on[s.dataset.plate]));
    art.style.opacity = !useGL && !on.k ? '0' : '';
  }

  // ---- layout ----
  const lensSize = () => lens.offsetWidth || 132;
  const setLoupe = (x, y) => { loupe.style.setProperty('--lx', px(x)); loupe.style.setProperty('--ly', px(y)); };
  const dock = () => { const L = lensSize(); setLoupe(W - M - L / 2, H - M - L / 2); };
  function dimsOf(i) {
    const n = nodeOf(i), d = (n && n.dataset) || {};
    let w = +d.width, h = +d.height;
    if (!(w > 0 && h > 0)) { w = (n && n.naturalWidth) || (i === index && art.naturalWidth); h = (n && n.naturalHeight) || (i === index && art.naturalHeight); }
    return w > 0 && h > 0 ? [w, h] : [4, 3];
  }
  function layout() {
    if (index < 0 || destroyed) return;
    M = parseFloat(win.getComputedStyle(stage).getPropertyValue('--m')) || 28;
    const r = stage.getBoundingClientRect();
    W = stage.clientWidth || r.width || 960; H = stage.clientHeight || r.height || 640;
    const [w, h] = dimsOf(index), rs = W <= 640 ? 0 : 56;
    const s = Math.min(Math.max(40, W - 2 * M - 2 * rs) / w, Math.max(40, H - 2 * M) / h);
    fw = Math.max(1, Math.round(w * s)); fh = Math.max(1, Math.round(h * s));
    sheet.style.setProperty('--w', fw + 'px'); sheet.style.setProperty('--h', fh + 'px');
    dpr = Math.min(2, win.devicePixelRatio || 1);
    const cw = Math.round(fw * dpr), ch = Math.round(fh * dpr);
    if (glCanvas.width !== cw || glCanvas.height !== ch) { glCanvas.width = cw; glCanvas.height = ch; }
    const lp = Math.round(lensSize() * dpr);
    if (loupeGL.width !== lp) { loupeGL.width = lp; loupeGL.height = lp; }
    if (!follow) dock();
    updateLoupe();
  }
  function updateLoupe() {
    if (!loupeOn || index < 0) return;
    const L = lensSize(), z = ZOOMS[zi];
    if (useGL) call(gl, 'loupe', { u: uv.u, v: uv.v, zoom: z, size: L, dpr, width: fw, height: fh });
    else {
      const bw = fw * z, bh = fh * z;
      loupeImg.style.backgroundSize = bw + 'px ' + bh + 'px';
      loupeImg.style.backgroundPosition = px(L / 2 - uv.u * bw) + ' ' + px(L / 2 - uv.v * bh);
    }
  }

  // ---- animation ----
  function beginPrint() {
    progress = 0; wet = 1; sweepT = 0; dryT = 0; drying = false; sweeping = false;
    if (reduced) { progress = 1; wet = 0; for (const k in S) { S[k].x = S[k].v = S[k].t = 0; } }
    else {
      sweeping = true; stage.classList.add('is-printing');
      ['cx', 'cy', 'mx', 'my', 'yx', 'yy'].forEach((k) => { S[k].x = (Math.random() < 0.5 ? -1 : 1) * (1.5 + Math.random() * 3.5); S[k].v = 0; S[k].t = 0; });
      snd('roll');
    }
    render(); kick();
  }
  function step(dt) {
    if (sweeping) {
      sweepT += dt;
      const t = Math.min(1, sweepT / 1.1);
      progress = 0.5 - Math.cos(Math.PI * t) / 2;
      if (t >= 1) { sweeping = false; progress = 1; drying = true; dryT = 0; stage.classList.remove('is-printing'); snd('tick'); }
    } else if (drying) {
      dryT += dt; wet = 1 - clamp(dryT / 1.5, 0, 1);
      if (dryT >= 1.5) { drying = false; wet = 0; }
    }
    press += ((sweeping ? 1 : 0) - press) * Math.min(1, dt * 10);
    if (press < 0.005) press = 0;
    for (const k in S) {
      const s = S[k];
      if (reduced) { s.x = s.t; s.v = 0; continue; }
      s.v += ((s.t - s.x) * 140 - s.v * 15) * dt; s.x += s.v * dt;
      if (Math.abs(s.t - s.x) < 0.01 && Math.abs(s.v) < 0.08) { s.x = s.t; s.v = 0; }
    }
    if (pendingLock && !drag && offs().reduce((m, [x, y]) => Math.max(m, Math.abs(x), Math.abs(y)), 0) < 0.5) {
      pendingLock = false;
      for (const k in S) { S[k].x = S[k].t = 0; S[k].v = 0; }
      sheet.classList.add('is-locked'); snd('lock');
      unlater(lockT); lockT = later(() => sheet.classList.remove('is-locked'), 600);
    }
  }
  const busy = () => sweeping || drying || press > 0 || pendingLock || (drag && drag.moving) || Object.keys(S).some((k) => S[k].x !== S[k].t || S[k].v);
  function render() {
    if (index < 0) return;
    const o = offs(), sheen = clamp(0.15 + wet * 0.6 + S.amp.x / 20, 0, 1);
    plate.style.setProperty('--press', press.toFixed(3));
    plate.style.setProperty('--wet', wet.toFixed(3));
    plate.style.setProperty('--sheen', sheen.toFixed(3));
    plate.style.setProperty('--progress', progress.toFixed(3));
    sheet.style.setProperty('--tilt-x', S.tx.x.toFixed(2) + 'deg');
    sheet.style.setProperty('--tilt-y', S.ty.x.toFixed(2) + 'deg');
    Array.prototype.forEach.call(svgBox.children, (im) => {
      const i = ['c', 'm', 'y'].indexOf(im.dataset.plate);
      im.style.setProperty('--dx', px(o[i][0])); im.style.setProperty('--dy', px(o[i][1]));
    });
    roller.style.setProperty('--roller-y', px(progress * fh));
    carriage.style.setProperty('--roller-y', px(progress * fh));
    const sharp = useGL && ready && progress >= 1 && wet <= 0 && !spot && KEYS.every((k) => on[k]) && o.every((v) => v[0] === 0 && v[1] === 0);
    if (useGL) {
      plate.classList.toggle('is-gl', !sharp);
      if (!sharp) {
        try { gl.draw({ progress, press, wet, sheen, offsets: o, plates: { c: on.c, m: on.m, y: on.y, k: on.k }, spot, width: fw, height: fh, dpr }); }
        catch (_) { useGL = false; applyMode(); paintPlates(); }
      }
    }
    if (!useGL) {
      const c = progress >= 1 ? '' : 'inset(0 0 ' + ((1 - progress) * 100).toFixed(1) + '% 0)';
      art.style.clipPath = c; svgBox.style.clipPath = c;
    }
    if (loupeOn) updateLoupe();
  }
  function frame(t) {
    raf = 0;
    if (paused || destroyed) return;
    const dt = last ? clamp((t - last) / 1000, 0.001, 0.05) : 1 / 60;
    last = t; step(dt); render();
    if (busy()) raf = req(frame);
  }
  function kick() { if (raf || paused || destroyed) return; last = 0; raf = req(frame); }

  // ---- show ----
  function leave(dir) {
    const c = art.cloneNode(false);
    ['id', 'data-mio-asset', 'class', 'style'].forEach((a) => c.removeAttribute(a));
    const box = mk('div', 'pp-leaving ' + dir, plate);
    box.appendChild(c);
    let tid = 0;
    const rm = () => { unlater(tid); if (box.parentNode) box.parentNode.removeChild(box); };
    box.addEventListener('animationend', rm, opt);
    tid = later(rm, 700);
  }
  function show(i, previous, direction) {
    if (destroyed || !N) return;
    i = clamp(Math.round(+i) || 0, 0, N - 1);
    const prev = previous === undefined ? index : previous;
    if (prev !== -1 && !reduced && art.getAttribute('src')) leave(direction < 0 || direction === 'back' ? 'is-back' : 'is-go');
    const tk = ++token;
    if (i !== index) reprints = 0;
    index = i; ready = false; sweeping = drying = false; progress = 0; wet = 0; press = 0;
    drag = null; pendingLock = false;
    stage.classList.remove('is-printing', 'is-dragging');
    for (const k in S) { S[k].x = S[k].v = S[k].t = 0; }
    const name = String(frames[i].name ?? ''), src = srcOf(i);
    slug.textContent = name; slug.title = name;
    setBars(); setCaption(); buildStacks(); setCounter(); buildPlates(src); paintPlates();
    loupeImg.style.backgroundImage = src ? 'url("' + src.replace(/["\\\n]/g, encodeURIComponent) + '")' : 'none';
    layout(); render();
    let started = false, lt = 0;
    const start = () => {
      if (started || tk !== token || destroyed) return;
      started = true; unlater(lt); ready = true; layout();
      if (useGL) call(gl, 'upload', art);
      beginPrint();
    };
    art.onload = start; art.onerror = start;
    art.src = src;
    lt = later(start, 2500);
    if (art.complete && art.naturalWidth) start();
  }

  // ---- pointer: drag plates, tap to open, loupe ----
  const stageXY = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const uvOf = (e) => {
    const r = plate.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) { uv.u = clamp((e.clientX - r.left) / r.width, 0, 1); uv.v = clamp((e.clientY - r.top) / r.height, 0, 1); }
  };
  sheet.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'touch') return;
    follow = true; loupe.classList.remove('is-docked', 'is-glide');
    uvOf(e); const [x, y] = stageXY(e); setLoupe(x, y); updateLoupe();
  }, opt);
  sheet.addEventListener('pointerleave', () => {
    if (!follow) return;
    follow = false; loupe.classList.add('is-docked', 'is-glide'); dock();
    later(() => loupe.classList.remove('is-glide'), 500);
  }, opt);
  sheet.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || drag) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, lt: e.timeStamp, moving: false };
    call(sheet, 'setPointerCapture', e.pointerId);
  }, opt);
  sheet.addEventListener('pointermove', (e) => {
    uvOf(e);
    if (follow) { const [x, y] = stageXY(e); setLoupe(x, y); }
    updateLoupe();
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y, dist = Math.hypot(dx, dy);
    if (!drag.moving) {
      if (dist <= 6) return;
      drag.moving = true; drag.lx = e.clientX; drag.ly = e.clientY; drag.lt = e.timeStamp;
      stage.classList.add('is-dragging');
    }
    S.amp.t = clamp(dist / 160, 0, 1) * 12;
    S.tx.t = reduced ? 0 : -clamp(dy / 160, -1, 1) * 3;
    S.ty.t = reduced ? 0 : clamp(dx / 160, -1, 1) * 3;
    const speed = Math.hypot(e.clientX - drag.lx, e.clientY - drag.ly) / Math.max(1, e.timeStamp - drag.lt);
    drag.lx = e.clientX; drag.ly = e.clientY; drag.lt = e.timeStamp;
    snd('rustle', speed); kick();
  }, opt);
  let dragged = false;
  const endDrag = (e, cancelled) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    call(sheet, 'releasePointerCapture', e.pointerId);
    stage.classList.remove('is-dragging');
    dragged = d.moving || cancelled;
    if (d.moving) { pendingLock = S.amp.x > 1; S.amp.t = S.tx.t = S.ty.t = 0; kick(); }
  };
  sheet.addEventListener('pointerup', (e) => endDrag(e, false), opt);
  sheet.addEventListener('pointercancel', (e) => endDrag(e, true), opt);
  sheet.addEventListener('click', (e) => {
    if (dragged && e.detail) { dragged = false; return; }
    dragged = false;
    if (typeof open === 'function') open(index);
  }, opt);
  sheet.addEventListener('wheel', (e) => {
    if (!loupeOn || !follow || !e.deltaY) return;
    e.preventDefault();
    if (e.timeStamp - lastWheel < 90) return;
    lastWheel = e.timeStamp;
    const n = clamp(zi + (e.deltaY < 0 ? 1 : -1), 0, ZOOMS.length - 1);
    if (n === zi) return;
    zi = n; mag.textContent = ZOOMS[zi] + '×'; snd('tick'); updateLoupe();
  }, { signal: ac.signal, passive: false });

  // ---- keyboard / resize ----
  doc.addEventListener('keydown', (e) => {
    if (destroyed || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
    const k = String(e.key || '').toLowerCase();
    if (k.length !== 1) return;
    if (k >= '1' && k <= '4') togglePlate(KEYS[+k - 1]);
    else if (k === 'l') toggleLoupe();
    else if (k === 's') toggleSpot();
    else if (k === 'r') reprint();
  }, opt);
  const onResize = () => { layout(); kick(); };
  if (typeof win.ResizeObserver === 'function') { ro = new win.ResizeObserver(onResize); ro.observe(stage); }
  else win.addEventListener('resize', onResize, opt);

  // ---- lifecycle ----
  function pause(v = true) {
    paused = !!v;
    if (paused) { if (raf) { cancel(raf); raf = 0; } call(audio, 'suspend'); }
    else { if (audioOn) call(audio, 'resume'); kick(); }
  }
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (raf) cancel(raf);
    raf = 0;
    timers.forEach((id) => win.clearTimeout(id)); timers.clear();
    ac.abort();
    if (ro) ro.disconnect();
    art.onload = art.onerror = null;
    call(gl, 'destroy'); call(audio, 'destroy');
    stage.classList.remove('is-printing', 'is-dragging', 'is-spot', 'is-still');
    stage.style.perspective = ''; stage.style.removeProperty('--warp');
    [bench, loupe, defs].forEach((n) => { if (n.parentNode) n.parentNode.removeChild(n); });
    clear(tools);
  }
  if (signal) {
    if (signal.aborted) { destroy(); return { show() {}, pause() {}, destroy }; }
    signal.addEventListener('abort', destroy, { signal: ac.signal, once: true });
  }
  if (N) show(Number.isFinite(+initial) ? +initial : 0, -1, 0);
  return { show, pause, destroy };
}
