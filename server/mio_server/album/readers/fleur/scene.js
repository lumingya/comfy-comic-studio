// Only generated numbers enter the engraving. The same plate blooms identically on return.
function herbarium(index) {
  let seed = index + 89;
  const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const repeat = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('');
  function flower(x, y, scale, petals) {
    const veins = repeat(17, i => {
      const dx = (i-8)*3.15;
      return `<path d="M${dx*.13} -9 Q${dx*1.15} -42 ${dx} ${-58-rand()*20}"/>`;
    });
    const ray = `<path d="M0 0 C-13 -15 -36 -51 -29 -72 Q-24 -86 -14 -81 L-8 -86 Q-2 -81 5 -86 L14 -80 Q25 -85 29 -72 C32 -44 16 -13 0 0Z"/>
      <g stroke-width=".62" fill="none">${veins}</g>`;
    return `<g transform="translate(${x} ${y}) scale(${scale}) rotate(${rand()*65})">
      ${repeat(petals, i => `<g transform="rotate(${i*360/petals}) scale(${.88+rand()*.22} ${.8+rand()*.28})">${ray}</g>`)}
      <circle r="17" fill="currentColor"/>
      ${repeat(42, i => `<circle transform="rotate(${i*137.5})" cy="${Math.sqrt(i)*2.35}" r="1.2" stroke="none"/>`)}
    </g>`;
  }
  function leaf(x,y,angle,k) {
    return `<g transform="translate(${x} ${y}) rotate(${angle}) scale(${k})">
      <path fill="currentColor" d="M0 0 Q-20 -49 26 -100 Q35 -36 0 0"/>
      <path stroke="var(--bg)" fill="none" d="M0 0 Q16 -57 26 -100 ${repeat(12, i => `M${i*1.65+3} ${-10-i*6} l${i%2 ? -10 : 11} -16`)}"/>
    </g>`;
  }
  return `<svg viewBox="0 0 400 340" aria-hidden="true" fill="var(--bg)" stroke="currentColor" stroke-width="1.25">
    <path d="M62 350 Q203 232 161 96 M75 350 Q150 216 296 179 M72 350 Q162 261 50 202" fill="none" stroke-width="2.5"/>
    ${leaf(133,251,-53,.83)}${leaf(158,192,23,.69)}${leaf(107,303,67,1.12)}${leaf(189,232,72,.68)}${leaf(107,279,-82,.72)}
    ${flower(50,202,.53,9)}${flower(296,179,.82,11-index%4)}${flower(161,96,1.03,8+index%4)}
  </svg>`;
}

function createScene({ stage, tools, frames, go, open, photos, signal }) {
  stage.innerHTML = `
    <div class="folio">
      <aside class="inscription">
        <div class="edition">Florilegium</div>
        <div class="serial"><i></i><small></small></div>
        <h2></h2><p></p>
        <div class="garden" aria-hidden="true"></div>
      </aside>
      <button class="print" aria-label="放大当前画作"></button>
      <div class="selvedge" aria-hidden="true"><span></span><b>✳</b></div>
    </div>`;
  tools.innerHTML = '<button type="button">图录</button><button type="button" aria-pressed="false">夜读</button>';
  const [gallery, night] = tools.querySelectorAll('button');
  gallery.onclick = photos;
  night.onclick = () => {
    const dark = document.body.classList.toggle('night');
    night.setAttribute('aria-pressed', String(dark));
    night.textContent = dark ? '日读' : '夜读';
  };
  const find = selector => stage.querySelector(selector);
  const plate = find('.print');
  const number = n => String(n).padStart(2, '0');
  find('.serial small').textContent = '/ ' + number(frames.length);
  find('.inscription p').textContent = document.getElementById('originals').dataset.credit?.trim() || '';
  let index = 0, touch, swiped = false;
  plate.onclick = e => { if (!swiped || !e.detail) open(index); };
  stage.addEventListener('pointerdown', e => {
    swiped = false;
    touch = e.isPrimary ? e : null;
  }, { signal });
  stage.addEventListener('pointerup', e => {
    if (!touch || e.pointerId !== touch.pointerId) return;
    const dx = e.clientX - touch.clientX;
    if (Math.abs(dx) > Math.max(42, Math.abs(e.clientY - touch.clientY)*1.5)) {
      swiped = true;
      go(index + (dx < 0 ? 1 : -1));
    }
    touch = null;
  }, { signal });
  return {
    show(i) {
      index = i;
      const frame = frames[i];
      const image = frame.image.cloneNode(false);
      image.removeAttribute('data-mio-asset');
      image.loading = 'eager';
      image.draggable = false;
      plate.replaceChildren(image);
      find('.serial i').textContent = number(i + 1);
      find('h2').textContent = frame.book || document.title;
      find('.garden').innerHTML = herbarium(i);
      find('.selvedge span').textContent = frame.name;
      stage.style.setProperty('--wash', frame.palette[0] || 'var(--accent)');
      stage.style.setProperty('--progress', (i+1)/frames.length);
    },
    destroy() { document.body.classList.remove('night'); },
  };
}
