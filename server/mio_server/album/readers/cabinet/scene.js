// Hotspots are positioned in the illustration's own coordinates. The picture
// in the frame is always a separate print, so even tall pages remain intact.
function createScene({ stage, tools, frames, open, initial, signal, journal, photos, note }) {
  const room = document.createElement('div');
  room.className = 'cab-room';
  const stars = document.createElement('div');
  stars.className = 'cab-stars';
  stars.setAttribute('aria-hidden', 'true');
  room.append(stars);
  const visited = new Set();
  let current = initial, paused = false, audio = null;
  function button(parent, name, label, action) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'cab-' + name;
    el.setAttribute('aria-label', label);
    el.addEventListener('click', action, { signal });
    parent.append(el);
    return el;
  }
  function hotspot(name, label, action) {
    const el = button(room, name, label, action);
    el.classList.add('cab-spot');
    const tip = document.createElement('span');
    tip.textContent = label;
    el.append(tip);
    return el;
  }
  const hints = button(tools, 'hints', '显示物件名称', () => {
    hints.setAttribute('aria-pressed', String(room.classList.toggle('cab-labels')));
  });
  hints.textContent = '线索';
  hints.setAttribute('aria-pressed', 'false');
  const tally = document.createElement('span');
  tally.className = 'cab-tally';
  tally.setAttribute('aria-live', 'polite');
  tools.append(tally);
  const frame = button(room, 'frame', '查看原图', () => open(current));
  const closeup = button(stage, 'closeup', '查看原图', () => open(current));
  const lamp = hotspot('lamp', '台灯', () => {
    const dim = room.classList.toggle('cab-dim');
    lamp.setAttribute('aria-pressed', String(!dim));
  });
  lamp.setAttribute('aria-pressed', 'true');
  const music = hotspot('music', '八音盒', play);
  const Audio = window.AudioContext || window.webkitAudioContext;
  music.hidden = !Audio;
  music.setAttribute('aria-pressed', 'false');
  hotspot('envelope', '拆信', () => {
    const { name, book, caption } = frames[current];
    note('第 ' + (current + 1) + ' 封信 · ' + name, caption.trim() || book || name);
  });
  hotspot('diary', '日记', journal);
  hotspot('camera', '相册', photos);
  stage.append(room);

  // A short, hand-scored music-box phrase. Nothing is created before a click.
  function stop() {
    const ctx = audio;
    audio = null;
    music.setAttribute('aria-pressed', 'false');
    if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
  }
  function play() {
    if (audio) { stop(); return; }
    if (!Audio || paused) return;
    try {
      const ctx = audio = new Audio();
      music.setAttribute('aria-pressed', 'true');
      ctx.resume().catch(() => { if (ctx === audio) stop(); });
      const score = [0, 7, 12, 16, 14, 7, 4, 9, 12, 19, 16, 12, 2, 7, 11, 14, 12, 7, 0];
      score.forEach((pitch, i) => {
        const when = ctx.currentTime + .06 + i * .38;
        for (const partial of [1, 2.01, 4.12]) {
          const tone = ctx.createOscillator(), gain = ctx.createGain();
          tone.frequency.value = 392 * 2 ** (pitch / 12) * partial;
          gain.gain.setValueAtTime(0, when);
          gain.gain.linearRampToValueAtTime(.05 / (partial ** 2), when + .011);
          gain.gain.exponentialRampToValueAtTime(.00001, when + 1.9 / partial);
          tone.connect(gain).connect(ctx.destination);
          tone.start(when);
          tone.stop(when + 2);
          if (i === score.length - 1 && partial === 1) {
            tone.onended = () => { if (ctx === audio) stop(); };
          }
        }
      });
    } catch {
      stop();
      music.hidden = true;
    }
  }
  return {
    show(index) {
      current = index;
      const { image, name, palette } = frames[index];
      const art = image.cloneNode(false);
      art.removeAttribute('data-mio-asset');
      art.loading = 'eager';
      art.draggable = false;
      for (const target of [frame, closeup]) {
        target.setAttribute('aria-label', '查看原图 · ' + name);
        target.style.backgroundColor = palette[0] || '#102e31';
        target.replaceChildren(target === frame ? art : art.cloneNode(false));
      }
      if (visited.has(index)) return;
      visited.add(index);
      // A long collection still fits in the upper panes of the window.
      if (stars.childElementCount < 40) {
        const star = document.createElement('i');
        star.style.left = (visited.size * 61.8034 % 100) + '%';
        star.style.top = (visited.size * 37 % 97) + '%';
        stars.append(star);
      }
      tally.textContent = (visited.size === frames.length ? '集齐 ' : '拾取 ') +
        visited.size + ' / ' + frames.length;
    },
    pause(value) {
      paused = value;
      room.classList.toggle('cab-paused', value);
      closeup.classList.toggle('cab-paused', value);
      const ctx = audio;
      if (ctx) (value ? ctx.suspend() : ctx.resume()).catch(() => { if (ctx === audio) stop(); });
    },
    destroy() {
      stop();
      room.remove();
      closeup.remove();
      hints.remove();
      tally.remove();
    },
  };
}
