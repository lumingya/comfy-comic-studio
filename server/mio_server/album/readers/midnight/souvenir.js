// Render at twice the display resolution. No album images are sampled, so the
// downloadable keepsake remains a clean canvas even in the sandboxed preview.
function drawTicket(canvas, { title, signature, date, stops, current, visited }) {
  if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return false;
  const c = canvas.getContext('2d');
  if (!c) return false;
  canvas.width = 1664;
  canvas.height = 680;
  c.scale(2, 2);
  const ink = '#103c41', red = '#b64536', brass = '#b59151', light = '#f6d795';
  const serif = 'Georgia, "Songti SC", SimSun, "Noto Serif CJK SC", serif';
  const rect = (x, y, w, h, color) => {
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
  };
  const disk = (x, y, r, color, stroke = 0) => {
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    if (stroke) {
      c.lineWidth = stroke;
      c.strokeStyle = color;
      c.stroke();
    } else {
      c.fillStyle = color;
      c.fill();
    }
  };
  const line = (xy, color, width = 1) => {
    c.beginPath();
    c.moveTo(xy[0], xy[1]);
    for (let i = 2; i < xy.length; i += 2) c.lineTo(xy[i], xy[i + 1]);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
  };
  const label = (value, x, y, size, color, maxWidth, align = 'center', weight = 500) => {
    c.fillStyle = color;
    c.textAlign = align;
    c.textBaseline = 'middle';
    c.font = weight + ' ' + size + 'px ' + serif;
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    let clipped = text;
    if (c.measureText(text).width > maxWidth) {
      const chars = Array.from(text.slice(0, 256));
      while (chars.length && c.measureText(chars.join('') + '…').width > maxWidth) chars.pop();
      clipped = chars.join('') + '…';
    }
    c.fillText(clipped, x, y);
  };
  const star = (x, y, size, color) => {
    c.save();
    c.translate(x, y);
    c.rotate(Math.PI / 4);
    rect(-size / 2, -size / 2, size, size, color);
    c.restore();
  };

  const paper = c.createLinearGradient(0, 0, 610, 340);
  paper.addColorStop(0, '#e6cd9a');
  paper.addColorStop(0.4, '#ffefc9');
  paper.addColorStop(1, '#efd7ac');
  rect(0, 0, 610, 340, paper);
  rect(610, 0, 222, 340, ink);
  // Interlaced engraving and a clipped-corner double rule.
  for (let i = 0; i < 22; i++) {
    c.beginPath();
    c.moveTo(0, 285 - i * 2);
    c.bezierCurveTo(235, 365 - i * 7, 350, 155 + i * 6, 610, 270 - i * 1.3);
    c.strokeStyle = '#98763929';
    c.lineWidth = 0.7;
    c.stroke();
  }
  for (const [l, r] of [[13, 595], [625, 819]]) {
    for (const inset of [0, 4]) {
      const a = l + inset, b = r - inset, t = 13 + inset, u = 340 - t;
      line([a, t+12, a+12, t, b-12, t, b, t+12, b, u-12, b-12, u,
        a+12, u, a, u-12, a, t+12], brass, inset ? 0.7 : 1.6);
    }
    for (const x of [l + 14, r - 14]) for (const y of [27, 313]) star(x, y, 4, brass);
  }
  c.globalCompositeOperation = 'destination-out';
  for (const x of [0, 832]) for (let y = 10; y < 340; y += 16) disk(x, y, 3.5, ink);
  for (const y of [0, 340]) disk(610, y, 11, ink);
  for (let y = 20; y <= 320; y += 10) disk(610, y, 1.6, ink);
  c.globalCompositeOperation = 'source-over';

  const count = stops.length;
  label('永 夜 列 车', 42, 49, 20, ink, 166, 'left', 700);
  line([168, 49, 376, 49], brass);
  star(272, 49, 7, brass);
  label(date, 565, 49, 17, ink, 175, 'right');
  label(title || '永夜列车', 304, signature ? 103 : 118, 36, ink, 516, 'center', 700);
  if (signature) label(signature, 304, 146, 16, ink, 496);

  // A long journey shows a moving strip of numbered stops. A leap to the last
  // stop must never stamp intervening stations the reader did not visit.
  const shown = Math.min(count, 6);
  const start = Math.min(count - shown, Math.max(0, current - 2));
  const spacing = 516 / Math.max(1, shown);
  if (shown > 1) line([46 + spacing/2, 209, 562 - spacing/2, 209], brass, 1.5);
  for (let n = 0; n < shown; n++) {
    const i = n + start, x = 46 + (n + 0.5) * spacing;
    const arrived = visited.has(i);
    const color = arrived ? red : '#786b51';
    disk(x, 209, 21, '#f9e7c0');
    c.save();
    c.translate(x, 209);
    c.rotate(arrived ? (i % 2 ? 0.09 : -0.13) : 0);
    if (!arrived) c.setLineDash([2, 3]);
    disk(0, 0, 21, color, arrived ? 2 : 1);
    if (arrived) {
      disk(0, 0, 17.5, color, 0.8);
      for (const y of [-13, 13]) star(0, y, 3.3, color);
    }
    label(String(i + 1).padStart(2, '0'), 0, 1, i < 99 ? 17 : 13, color, 32, 'center', 700);
    c.restore();
    label(stops[i] || '第 ' + (i + 1) + ' 站', x, 252, 14, ink, spacing - 8);
    if (i === current) star(x, 176, 6, ink);
  }
  line([43, 277, 566, 277], brass);
  label('本 站', 43, 300, 14, ink, 49, 'left', 700);
  label(stops[current] || '第 ' + (current + 1) + ' 站', 108, 300, 16, ink, 285, 'left');
  label('已抵达  ' + visited.size + ' / ' + count + '  站', 566, 300, 15, red, 162, 'right', 700);

  // A small engraved steam locomotive, wheels and connecting rod on the stub.
  label('旅 程 纪 念 票', 722, 54, 20, light, 162, 'center', 700);
  disk(750, 117, 27, light);
  disk(741, 110, 25, ink);
  for (const [x,y,s] of [[656,114,4],[682,90,6],[704,115,3],[787,95,4],[795,134,6]]) {
    star(x, y, s, light);
  }
  for (const [x, y, r] of [[767,169,4],[759,161,6],[746,157,5],[735,150,7],[720,148,4]]) {
    disk(x, y, r, brass, 1);
  }
  line([643,213,666,158,692,194,709,173,729,201,747,183,782,211,803,171], brass, 1);
  rect(661, 184, 41, 42, light);
  rect(656, 179, 50, 5, light);
  for (const x of [666, 682]) rect(x, 190, 13, 18, ink);
  rect(702, 199, 79, 27, light);
  rect(716, 190, 15, 10, light);
  rect(762, 179, 10, 21, light);
  rect(758, 177, 18, 5, light);
  for (const x of [708, 736, 756, 775]) rect(x, 200, 2, 24, ink);
  rect(658, 226, 130, 5, light);
  line([780,222,794,245,777,245], light, 3);
  for (const x of [680,711,742,768]) {
    const r = x === 768 ? 8 : 13;
    disk(x, 247 - r, r, ink);
    disk(x, 247 - r, r, light, 2.5);
    disk(x, 247 - r, 3, light);
  }
  line([680,234,742,234,759,226], light, 2);
  rect(646, 248, 151, 2, light);
  for (let x = 649; x < 795; x += 11) rect(x, 252, 6, 3, brass);
  label('Midnight Express', 722, 289, 18, light, 157);
  return true;
}

// A seamless noise buffer holds the paired impacts of the wheelsets. Audio
// runs on the audio clock, so a stalled render frame never delays a beat.
function createRailAudio() {
  let context, enabled = false, disposed = false;
  function buildTrack() {
    const rate = context.sampleRate;
    const track = context.createBuffer(1, Math.round(rate * 3.2), rate);
    const samples = track.getChannelData(0);
    let rumble = 0, hiss = 0;
    for (let i = 0; i < samples.length; i++) {
      const t = i / rate, cycle = t % 0.8;
      const noise = Math.random() * 2 - 1;
      rumble += (noise - rumble) * 0.017;
      hiss += (noise - hiss) * 0.22;
      const pulse = Math.exp(-cycle * 25) + (cycle < 0.16 ? 0 : 0.7 * Math.exp(-(cycle - 0.16) * 31));
      const edge = Math.min(1, i / 180, (samples.length - i - 1) / 180);
      samples[i] = edge * (rumble * 0.44 + hiss * (0.012 + 0.13 * pulse)
        + Math.sin(2 * Math.PI * 75 * t) * pulse * 0.042);
    }
    const source = context.createBufferSource();
    source.buffer = track;
    source.loop = true;
    source.connect(context.destination);
    source.start();
  }
  function chime() {
    if (!enabled || document.hidden || context?.state !== 'running') return;
    const now = context.currentTime;
    for (const [delay, pitch] of [[0, 523.25], [0.19, 659.25], [0.44, 783.99]]) {
      const tone = context.createOscillator();
      const envelope = context.createGain();
      const t = now + delay;
      tone.frequency.value = pitch;
      envelope.gain.setValueAtTime(0, t);
      envelope.gain.linearRampToValueAtTime(0.05, t + 0.016);
      envelope.gain.exponentialRampToValueAtTime(0.0001, t + 1.22);
      tone.connect(envelope);
      envelope.connect(context.destination);
      tone.start(t);
      tone.stop(t + 1.25);
    }
  }
  async function sync() {
    if (!context || disposed) return;
    try {
      if (enabled && !document.hidden) await context.resume();
      else await context.suspend();
    } catch {
      enabled = false;
      release();
    }
  }
  function release() {
    context?.close().catch(() => {});
    context = null;
  }
  document.addEventListener('visibilitychange', sync);
  return {
    async toggle() {
      if (disposed) return false;
      if (!context) {
        try {
          context = new (window.AudioContext || window.webkitAudioContext)();
          buildTrack();
        } catch {
          release();
          return false;
        }
      }
      enabled = !enabled;
      await sync();
      return enabled;
    },
    chime,
    destroy() {
      disposed = true;
      enabled = false;
      document.removeEventListener('visibilitychange', sync);
      release();
    },
  };
}
