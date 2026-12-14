// The artwork stays in an untouched <img>. Only the reflected light behind it
// is sampled, so even a very large frame needs just one small GPU texture.
function mountGlass(canvas, reduced) {
  const vertex = `
    attribute vec2 position;
    void main() { gl_Position = vec4(position, 0., 1.); }
  `;
  const fragment = `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
      precision highp float;
    #else
      precision mediump float;
    #endif
    uniform sampler2D reflection;
    uniform vec2 size;
    uniform float time, day, crossing;

    float hash(float p) {
      vec3 q = fract(vec3(p) * vec3(.1031, .1030, .0973));
      q += dot(q, q.yzx + 19.19);
      return fract((q.x + q.y) * q.z);
    }
    float ridge(float x) {
      float n = floor(x);
      return mix(hash(n), hash(n + 1.), smoothstep(0., 1., fract(x)));
    }
    // Beads fixed to the glass, with a few heavier ones running down the pane.
    // xy bends the rays behind each bead. z is the lit rim and its shadow.
    vec3 rain(vec2 p, float scale, float speed) {
      vec2 cell = p * scale;
      float col = hash(floor(cell.x));
      cell.y += col * 7. + time * speed * smoothstep(.58, .98, col);
      float k = hash(floor(cell.x) * 31. + floor(cell.y));
      vec2 d = fract(cell) - .24 - .52 * vec2(k, hash(k * 91.));
      d.y *= .9 - .34 * speed * col;
      d /= .036 + .085 * k * k;
      float r = dot(d, d);
      float pane = 1. - smoothstep(.65, 1., r);
      float rim = smoothstep(.08, .58, r) * pane;
      return vec3(d * pane * .047, rim * (.12 - .35 * d.y));
    }
    float lamps(vec2 q, float speed, float spacing, float width) {
      q.x = (q.x + time * speed) / spacing;
      float k = hash(floor(q.x));
      vec2 d = vec2((fract(q.x) - .5) * spacing, q.y - k * .061);
      d /= vec2(width * (1. + speed), width);
      return (1. - smoothstep(.28, .48, abs(fract(q.x) - .5))) *
             step(.24, k) * (.4 + k) / (1. + dot(d, d));
    }
    void main() {
      vec2 uv = gl_FragCoord.xy / size;
      vec2 ratio = vec2(size.x / size.y, 1.);
      vec2 p = uv * ratio;
      vec3 drop = rain(p, 11., .74) + rain(p + .3, 27., .03) * .51;
      p += drop.xy;
      vec2 tex = p / ratio;
      tex.y = 1. - tex.y;
      vec3 photo = texture2D(reflection, tex).rgb * .38;
      photo += (texture2D(reflection, tex + vec2(.043, .027)).rgb +
                texture2D(reflection, tex - vec2(.043, .027)).rgb +
                texture2D(reflection, tex + vec2(-.043, .027)).rgb +
                texture2D(reflection, tex - vec2(-.043, .027)).rgb) * .155;
      vec3 sky = mix(vec3(.055,.114,.215), vec3(.51,.68,.72), day);
      vec3 mist = mix(vec3(.24,.36,.425), vec3(.99,.80,.62), day);
      vec3 land = mix(vec3(.018,.065,.128), vec3(.15,.32,.38), day);
      vec3 gold = mix(vec3(1.,.658,.3), vec3(1.,.854,.62), day);
      vec3 color = mix(sky, mist, 1. - smoothstep(0., .56, abs(p.y - .47)));
      color = mix(color, photo, .34);

      float farX = (p.x + .012 * time) * 3.9;
      float nearX = (p.x + .042 * time) * 6.6;
      float farY = .355 + ridge(farX) * .14 + ridge(farX * 6.) * .023;
      float nearY = .21 + ridge(nearX) * .081 + ridge(nearX * 9.) * .024;
      color = mix(color, land, .46 * smoothstep(-.011, .011, farY - p.y));
      color += gold * lamps(p - vec2(0., .322), .027, .027, .0019) * (.83 - day * .65);
      color = mix(color, land, .74 * smoothstep(-.007, .007, nearY - p.y));
      color += gold * lamps(p - vec2(0., .153), .125, .109, .007) * (1.2 - day);
      color *= .72 + .28 * smoothstep(0., .27, p.y);
      color += gold * lamps(p - vec2(0., .041), .43, .47, .027) * .53;

      // The train passes a row of amber tunnel lights during the page turn.
      float shade = sin(crossing * 3.14159);
      float x = fract((p.x + crossing * 4.) * 1.62);
      float flash = smoothstep(.05, .42, x) * (1. - smoothstep(.42, .47, x));
      color = mix(color, land * .3 + gold * flash * .54 *
                  (1. - smoothstep(0., .08, abs(p.y - .69))), shade);
      color += vec3(.74,.91,1.) * drop.z;
      color *= 1. - .23 * dot(uv - .5, uv - .5);
      gl_FragColor = vec4(color, 1.);
    }
  `;

  const sample = document.createElement("canvas");
  sample.width = sample.height = 16;
  let paint, gl;
  try {
    paint = sample.getContext("2d");
    if (paint && !reduced) {
      gl = canvas.getContext("webgl", {
        antialias: false, depth: false, powerPreference: "low-power",
      });
    }
  } catch {
    // Canvas may be disabled by a local viewer.
  }

  let current, program, texture, buffer, uniforms, observer;
  let day = false, disposed = false, raf = 0, previous = 0, elapsed = 0, trip = -Infinity;
  let backdrop = "";

  function still() {
    const tint = day
      ? "linear-gradient(#729da9aa, #facd9b99 57%, #436275df)"
      : "linear-gradient(#061734c9, #1b425a99 59%, #0b1e35ed)";
    canvas.style.background = tint + (backdrop ? ', url("' + backdrop + '") center/100% 100%' : "")
      + (day ? " #b5d2d3" : " #152b42");
  }

  function upload() {
    if (!program || !backdrop) return;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sample);
  }

  function reflect() {
    if (disposed || !paint) return;
    const wasLit = Boolean(backdrop);
    // Reset the origin-clean flag even if a previous image could not be sampled.
    sample.width = 16;
    backdrop = "";
    if (current?.naturalWidth) {
      try {
        paint.fillStyle = "#29445e";
        paint.fillRect(0, 0, 16, 16);
        paint.imageSmoothingQuality = "high";
        paint.drawImage(current, 0, 0, 16, 16);
        backdrop = sample.toDataURL();
      } catch {
        // Keep the static wash when the browser won't let us sample an image.
      }
    }
    still();
    upload();
    if (program && wasLit !== Boolean(backdrop)) resize();
  }

  function draw(now) {
    raf = requestAnimationFrame(draw);
    if (previous && now - previous < 1000 / 24) return;
    if (previous) elapsed += Math.min(now - previous, 100) / 1000;
    previous = now;
    gl.uniform1f(uniforms.time, elapsed);
    gl.uniform1f(uniforms.day, Number(day));
    gl.uniform1f(uniforms.crossing, Math.min(1, (now - trip) / 600));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function resize() {
    cancelAnimationFrame(raf);
    previous = 0;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!program) return;
    if (!backdrop) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    if (document.hidden || !w || !h) return;
    const scale = Math.min(
      window.devicePixelRatio || 1, 1.25, Math.sqrt(640000 / (w * h)), 1800 / Math.max(w, h),
    );
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(uniforms.size, canvas.width, canvas.height);
    raf = requestAnimationFrame(draw);
  }

  function release() {
    cancelAnimationFrame(raf);
    if (texture) gl.deleteTexture(texture);
    if (buffer) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
    texture = buffer = program = null;
  }

  function init() {
    if (disposed) return;
    program = gl.createProgram();
    if (!program) return;
    for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(kind);
      if (!shader) return release();
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return release();
    gl.useProgram(program);
    texture = gl.createTexture();
    buffer = gl.createBuffer();
    if (!texture || !buffer) return release();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const attr = gl.getAttribLocation(program, "position");
    gl.enableVertexAttribArray(attr);
    gl.vertexAttribPointer(attr, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    uniforms = {};
    for (const key of ["time", "day", "crossing", "size"]) {
      uniforms[key] = gl.getUniformLocation(program, key);
    }
    upload();
    resize();
  }

  function lost(event) {
    event.preventDefault();
    cancelAnimationFrame(raf);
    program = texture = buffer = null;
  }

  still();
  if (gl) {
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", init);
    document.addEventListener("visibilitychange", resize);
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(resize);
      observer.observe(canvas);
    } else {
      window.addEventListener("resize", resize);
    }
    init();
  }

  return {
    setFrame(img) {
      if (disposed) return;
      current?.removeEventListener("load", reflect);
      current = img;
      if (img && !img.complete) img.addEventListener("load", reflect, { once: true });
      reflect();
    },
    travel() {
      trip = performance.now();
    },
    setDay(value) {
      day = Boolean(value);
      still();
    },
    destroy() {
      disposed = true;
      current?.removeEventListener("load", reflect);
      current = null;
      if (!gl) return;
      observer?.disconnect();
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", resize);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", init);
      release();
    },
  };
}
