(function () {
  const body = document.body;
  const layout = body.dataset.layout;
  const embedded = window.parent !== window;
  let trial = false;
  const mobile = window.matchMedia?.("(max-width:680px)");
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  const defaultPaged = ["flip", "folio", "cinema"].includes(layout);
  const zine =
    layout === "editorial" && !!body.querySelector(".zine[data-cc-book]");
  const printed = layout === "edition";
  const modes = ["template", "single", "double"];
  const initialView = body.dataset.mioInitialView;
  let mode = !printed && modes.includes(initialView) ? initialView : "template";
  let current = 0;
  let idleTimer;
  let decodeTimer;
  let scrollFrame;
  let navigationAnchor;
  let cueTimer;
  let pageCue;
  let framePoint;
  let viewportWidth = window.innerWidth;
  let viewportHeight = window.innerHeight;
  let readingDirection = "ltr";
  let swipe;
  let lastSwipe = -Infinity;
  let lightbox;

  const books = [];
  const frames = [];
  for (const book of document.querySelectorAll("[data-cc-book]")) {
    const pages = book.querySelector("[data-cc-pages]");
    if (!pages) continue;
    const panels = [...pages.querySelectorAll("[data-cc-frame]")];
    if (!panels.length) continue;
    const entry = {
      book,
      pages,
      start: frames.length,
      count: panels.length,
      fitViewport: book.hasAttribute("data-mio-fit-viewport"),
    };
    panels.forEach((panel) =>
      frames.push({ panel, image: panel.querySelector("img[src]"), entry }),
    );
    // Preserve the blank verso in legacy spreads without including it in navigation.
    if (panels.length % 2 && (layout === "manga" || defaultPaged)) {
      entry.blank = element("div", "cc-frame cc-blank", "留白");
      entry.blank.setAttribute("aria-hidden", "true");
      pages.append(entry.blank);
    }
    books.push(entry);
  }
  if (!frames.length) return;

  function isPaged() {
    return mode !== "template" || defaultPaged;
  }
  function navigationTarget() {
    const { entry, panel } = frames[current];
    // The heading shares the first frame in a scrolling book and every spread in paged mode.
    if (entry.fitViewport && (isPaged() || current === entry.start))
      return entry.book;
    return isPaged() ? entry.pages : panel;
  }
  const readingLine = () => Math.min(window.innerHeight / 3, 240);
  // A short last page can be selected while the entire book still fits.
  // Record the intended page, not just the scroll offset the browser allowed.
  function rememberScroll() {
    navigationAnchor = { frame: current, y: window.scrollY };
  }
  function clearPageCue() {
    if (!pageCue) return;
    window.clearTimeout(cueTimer);
    pageCue.remove();
    pageCue = null;
  }
  // Several pages may share a row or the final scroll position. Briefly
  // mark the requested page without adding space or modifying its artwork.
  function indicatePage(rect, moved) {
    const top = rect.top - moved;
    if (top <= 1 && Math.abs(moved) > Math.min(64, rect.height / 4)) {
      const sharedRow = [frames[current - 1], frames[current + 1]].some(
        (frame) =>
          frame && Math.abs(frame.panel.getBoundingClientRect().top - top) <= 1,
      );
      if (!sharedRow) return;
    }
    const left = Math.max(0, rect.left);
    const right = Math.min(window.innerWidth, rect.right);
    const start = Math.max(0, top);
    const end = Math.min(window.innerHeight, top + rect.height);
    if (!(right - left >= 24 && end - start >= 24)) return;
    pageCue = element("div", "mio-page-cue");
    pageCue.setAttribute("aria-hidden", "true");
    pageCue.style.left = left + "px";
    pageCue.style.top = (start + end) / 2 + "px";
    pageCue.style.width = right - left + "px";
    pageCue.style.height = Math.min(124, (end - start) * 0.42) + "px";
    body.append(pageCue);
    cueTimer = window.setTimeout(clearPageCue, 1500);
  }
  function reframe() {
    clearPageCue();
    if (isPaged() || framePoint === undefined) return false;
    const target =
      framePoint === "start" ? navigationTarget() : frames[current].panel;
    const { top, height } = target.getBoundingClientRect();
    if (!(height > 0)) return false;
    const offset =
      framePoint === "start" ? 0 : height * framePoint - readingLine();
    window.scrollTo({
      top: Math.max(0, top + window.scrollY + offset),
      behavior: "instant",
    });
    rememberScroll();
    return true;
  }
  function perPage() {
    if (mode === "single" || (mode === "template" && layout === "cinema"))
      return 1;
    if (mode === "double") return 2;
    return mobile?.matches ? 1 : 2;
  }
  function frameName(index) {
    return frames[index].image?.alt || "第 " + (index + 1) + " 幕";
  }

  const ambient = element("div", "mio-ambient");
  ambient.setAttribute("aria-hidden", "true");
  const glowLayers = [element("div"), element("div")];
  ambient.append(...glowLayers);
  let glow = 0;
  let activePalette = "";
  const controls = element("nav", "mio-controls");
  controls.setAttribute("aria-label", "画册阅读控制");
  const previous = button("‹", () => turn(-1));
  previous.setAttribute("aria-label", "上一页");
  const next = button("›", () => turn(1));
  next.setAttribute("aria-label", "下一页");
  const counter = element("output", "mio-progress");
  counter.setAttribute("aria-live", "polite");
  const progress = element("progress");
  progress.max = frames.length;
  progress.setAttribute("aria-label", "阅读进度");
  const directory = button("目录", () => toggleTray(tray.hidden));
  directory.setAttribute("aria-expanded", "false");
  directory.setAttribute("aria-controls", "mio-reader-directory");
  const view = button("版式", () =>
    setMode(modes[(modes.indexOf(mode) + 1) % modes.length]),
  );
  let directionControl;
  if (zine) {
    directionControl = element("select", "mio-reading-direction");
    directionControl.setAttribute("aria-label", "独立志阅读方向");
    for (const [value, label] of [
      ["webtoon", "条漫"],
      ["ltr", "左翻"],
      ["rtl", "右翻"],
    ]) {
      const option = element("option", "", label);
      option.value = value;
      directionControl.append(option);
    }
    directionControl.addEventListener("change", () => {
      const value = directionControl.value;
      if (value !== "webtoon") readingDirection = value;
      setMode(
        value === "webtoon"
          ? "template"
          : mode === "template"
            ? mobile?.matches
              ? "single"
              : "double"
            : mode,
      );
    });
  }
  const turns = element("div", "mio-turns");
  turns.append(previous, counter, next);
  controls.append(turns, directory, view);
  // Printed lettering is part of the image. An edition can only hide the
  // separate captions available when an artwork opens in its lightbox.
  const zoomAllowed = !printed || body.dataset.mioZoomEnabled === "true";
  const textSelector = printed
    ? "[data-mio-art] [data-cc-caption]"
    : "[data-cc-caption], [data-cc-prompt], figcaption, [data-mio-label]";
  if (
    zoomAllowed &&
    [...body.querySelectorAll(textSelector)].some(
      (node) => !node.closest('[aria-hidden="true"]') && captionText(node),
    )
  ) {
    const immerse = button(printed ? "隐藏图注" : "隐藏文字", () => {
      immerse.setAttribute(
        "aria-pressed",
        String(body.toggleAttribute("data-mio-immersive")),
      );
      reframe();
    });
    immerse.title = printed
      ? "放大单图时隐藏图注，保留画内文字"
      : "隐藏阅读器叠加的文字，保留画内文字";
    immerse.setAttribute("aria-pressed", "false");
    controls.append(immerse);
  }
  if (directionControl) controls.append(directionControl);
  const fullscreenAvailable = () =>
    document.fullscreenEnabled !== false &&
    typeof document.documentElement.requestFullscreen === "function";
  if (fullscreenAvailable()) {
    controls.append(button("全屏", toggleFullscreen));
  }
  controls.append(progress);
  const tray = element("aside", "mio-tray");
  tray.id = "mio-reader-directory";
  tray.setAttribute("aria-label", "分幕目录");
  tray.hidden = true;
  const trayHeader = element("header");
  const trayClose = button("关闭目录", () => toggleTray(false));
  const thumbnails = element("div", "mio-thumbnails");
  trayHeader.append(trayClose);
  tray.append(trayHeader, thumbnails);
  body.append(ambient, controls, tray);
  // Even a text-free spread shares its screen with the wrapping toolbar.
  // Its box stays put while it fades.
  if (window.ResizeObserver && books.some((entry) => entry.fitViewport)) {
    new ResizeObserver(() => {
      body.style.setProperty(
        "--mio-controls-height",
        controls.offsetHeight + "px",
      );
    }).observe(controls);
  }

  function spread() {
    const entry = frames[current].entry;
    const columns = perPage();
    const first = current - ((current - entry.start) % columns);
    return {
      first,
      end: Math.min(entry.start + entry.count, first + columns),
      entry,
    };
  }
  function updateChrome() {
    const { panel } = frames[current];
    // Keep the selected frame for the directory and resume, but count both visible pages.
    const { first, end } = isPaged()
      ? spread()
      : { first: current, end: current + 1 };
    const range = first + 1 === end ? String(end) : first + 1 + "–" + end;
    counter.value = range + " / " + frames.length;
    progress.value = end;
    previous.disabled = first === 0;
    next.disabled = end === frames.length;
    thumbnails.querySelector("[aria-current]")?.removeAttribute("aria-current");
    thumbnails.children[current]?.setAttribute("aria-current", "true");
    const colors = [
      ...panel.querySelectorAll(
        ".palette i, .cc-palette i, [data-cc-palette] i",
      ),
    ]
      .slice(0, 3)
      .map((swatch) => swatch.style.backgroundColor)
      .filter((color) => color);
    // CSSOM returns the color component only, including when the declared background has an image.
    const palette = colors.length
      ? [0, 1, 2].map((index) => colors[index] || colors[0]).join(",")
      : "";
    if (palette !== activePalette) {
      activePalette = palette;
      glowLayers[glow].removeAttribute("data-visible");
      glow = 1 - glow;
      if (palette) {
        glowLayers[glow].style.background =
          "linear-gradient(135deg," + palette + ")";
        glowLayers[glow].setAttribute("data-visible", "");
      }
    }
  }
  function isRightToLeft() {
    return zine && isPaged() && readingDirection === "rtl";
  }
  // Local and host arrow keys describe a physical side. The reader owns the
  // reading direction, including when a lightbox is above the page.
  function turnFromSide(side) {
    const direction = isRightToLeft() ? -side : side;
    if (lightbox && !lightbox.hidden) lightbox.move(direction);
    else if (tray.hidden) turn(direction);
  }
  // Hidden lazy images otherwise start decoding after the new captions paint.
  // Skip intermediate turns and stop at the next spread's chapter boundary.
  function prepareNextSpread(end, columns) {
    window.clearTimeout(decodeTimer);
    const entry = frames[end]?.entry;
    if (!isPaged() || !entry?.fitViewport) return;
    const limit = Math.min(end + columns, entry.start + entry.count);
    decodeTimer = window.setTimeout(() => {
      for (let index = end; index < limit; index++) {
        const { image } = frames[index];
        if (image?.loading !== "lazy" || !imageSource(image)) continue;
        image.loading = "eager";
        image.decode?.().catch(() => {
          // An unavailable image must never interrupt navigation.
        });
      }
    }, 120);
  }
  function show(animate, direction = 1) {
    clearPageCue();
    const paged = isPaged();
    const columns = perPage();
    const { entry, first, end } = spread();
    body.toggleAttribute("data-mio-paged", paged);
    if (zine) {
      body.dataset.mioDirection = paged ? readingDirection : "webtoon";
      directionControl.value = paged ? readingDirection : "webtoon";
      previous.textContent = isRightToLeft() ? "›" : "‹";
      next.textContent = isRightToLeft() ? "‹" : "›";
    }
    body.style.setProperty("--mio-columns", String(columns));
    for (const book of books) {
      book.book.hidden = paged && book !== entry;
      book.pages.toggleAttribute("data-mio-pair", paged && columns === 2);
      if (book.blank) {
        const showBlank = paged
          ? book === entry && columns === 2 && end === entry.start + entry.count
          : layout === "manga";
        book.blank.hidden = !showBlank;
      }
      for (const opening of book.book.querySelectorAll(
        ".edition-cover,.edition-opening,.edition-chapter,.cc-cover",
      )) {
        opening.hidden = paged && (book !== entry || first !== book.start);
      }
      for (const closing of book.book.querySelectorAll(".edition-end")) {
        closing.hidden =
          paged && (book !== entry || end !== book.start + book.count);
      }
    }
    frames.forEach(({ panel }, index) => {
      panel.hidden = paged && (index < first || index >= end);
      panel.dataset.mioLeaf =
        ((index - first) % 2 === 0) !== isRightToLeft() ? "left" : "right";
      panel.removeAttribute("data-mio-enter");
      panel.removeAttribute("data-mio-turn");
    });
    if (animate && paged && !reducedMotion?.matches) {
      const leaf = frames[zine && direction < 0 ? first : end - 1].panel;
      void leaf.offsetWidth;
      if (zine)
        leaf.dataset.mioTurn =
          direction > 0 !== isRightToLeft() ? "left" : "right";
      leaf.setAttribute("data-mio-enter", "");
    }
    updateChrome();
    prepareNextSpread(end, columns);
  }
  const artworkTrigger =
    "[data-ag-view],[data-mio-zoom],img[role=button],[data-cc-frame][role=button]";
  function go(index, animate = true) {
    clearPageCue();
    const before = current;
    const direction = index < current ? -1 : 1;
    current = clamp(index, frames.length);
    const active = document.activeElement;
    const focused = active?.closest("[data-cc-frame]");
    const { panel } = frames[current];
    if (isPaged()) show(animate, direction);
    else updateChrome();
    // In a scrolling layout the previous artwork stays visible to the keyboard.
    // Move its focus too, so Enter opens the page the reader just navigated to.
    if (
      focused &&
      focused !== panel &&
      (focused.hidden || active.matches(artworkTrigger))
    ) {
      const trigger = panel.matches(artworkTrigger)
        ? panel
        : panel.querySelector(artworkTrigger);
      if (!trigger && !panel.hasAttribute("tabindex")) panel.tabIndex = -1;
      (trigger || panel).focus({ preventScroll: true });
    }
    const target = navigationTarget();
    // Jump to the art without interpolating over large albums or skipping hidden spreads.
    const rect = target.getBoundingClientRect();
    const y = window.scrollY;
    window.scrollTo({
      top: rect.top + y,
      behavior: "instant",
    });
    if (animate && !isPaged() && before !== current)
      indicatePage(rect, window.scrollY - y);
    // A final/short panel cannot always reach the scroll marker. Retain an explicit
    // selection at its actual clamped position, until the reader scrolls elsewhere.
    framePoint = isPaged() ? undefined : "start";
    rememberScroll();
    wake();
    report();
  }
  function turn(direction) {
    let target = current + direction;
    if (isPaged()) {
      const columns = perPage();
      const { entry, first, end } = spread();
      target = direction < 0 ? first - columns : end;
      if (direction < 0 && first === entry.start) {
        const before = frames[first - 1]?.entry;
        target = before
          ? before.start + Math.floor((before.count - 1) / columns) * columns
          : 0;
      }
    }
    if (target >= 0 && target < frames.length && target !== current) go(target);
  }
  function updateMode(value) {
    mode = value;
    view.textContent = { template: "模板版式", single: "单页", double: "双页" }[
      mode
    ];
    view.setAttribute("aria-label", "切换版式（" + view.textContent + "）");
  }
  function setMode(value) {
    updateMode(value);
    show(false);
    go(current, false);
  }
  function toggleTray(open) {
    if (open) clearPageCue();
    if (open && !thumbnails.children.length) {
      thumbnails.append(
        ...frames.map(({ image, entry }, index) => {
          const label = frameName(index);
          const chapter = entry.book.querySelector("h1,h2")?.textContent;
          const thumb = button(index + 1 + " · " + label, () => {
            go(index);
            toggleTray(false);
          });
          thumb.setAttribute(
            "aria-label",
            (chapter ? chapter + " · " : "") + (index + 1) + " · " + label,
          );
          const src = imageSource(image);
          if (src) {
            const preview = element("img");
            preview.src = src;
            preview.alt = "";
            preview.loading = "lazy";
            preview.decoding = "async";
            thumb.prepend(preview);
          }
          return thumb;
        }),
      );
    }
    tray.hidden = !open;
    directory.setAttribute("aria-expanded", String(open));
    updateChrome();
    wake();
    if (open) {
      thumbnails.children[current].focus();
      thumbnails.children[current].scrollIntoView?.({ block: "nearest" });
    } else {
      directory.focus();
    }
  }
  function wake() {
    controls.removeAttribute("data-idle");
    window.clearTimeout(idleTimer);
    if (tray.hidden && lightbox?.hidden !== false) {
      idleTimer = window.setTimeout(
        () => controls.setAttribute("data-idle", ""),
        3500,
      );
    }
  }
  function toggleFullscreen() {
    const result = document.fullscreenElement
      ? document.exitFullscreen()
      : document.documentElement.requestFullscreen?.();
    // Embedded previews may be denied fullscreen by the parent.
    result?.catch(() => {});
  }

  // A printed page can contain several independent artworks. Navigation and
  // thumbnails follow the pages, while the lightbox follows the artwork.
  const pictures = printed
    ? [...body.querySelectorAll("[data-mio-art]")].map((panel) => ({
        panel,
        image: panel.querySelector("img[src]"),
      }))
    : frames;
  if (zoomAllowed) {
    lightbox = mountAlbumLightbox(
      body,
      pictures,
      (index) => pictures[index].image?.alt || "第 " + (index + 1) + " 幕",
      imageSource,
      reducedMotion,
      wake,
      element,
      button,
    );
  }
  updateMode(mode);
  show(false);
  wake();
  mobile?.addEventListener?.("change", () => {
    show(false);
    report();
  });
  window.addEventListener("resize", () => {
    // A phone browser's address bar can change the height on every scroll.
    if (
      window.innerWidth === viewportWidth &&
      Math.abs(window.innerHeight - viewportHeight) < 100
    )
      return;
    viewportWidth = window.innerWidth;
    viewportHeight = window.innerHeight;
    if (reframe()) report();
  });
  document.addEventListener("pointermove", wake, { passive: true });
  document.addEventListener("focusin", (event) => {
    if (pageCue && event.target.closest?.(".cc-lightbox")) clearPageCue();
    wake();
  });
  window.addEventListener(
    "scroll",
    () => {
      wake();
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = null;
        if (!isPaged()) {
          const anchored =
            navigationAnchor?.frame === current &&
            Math.abs(window.scrollY - navigationAnchor.y) <= 1;
          if (!anchored) {
            navigationAnchor = null;
            clearPageCue();
          }
          const marker = readingLine();
          const { top, bottom } = frames[current].panel.getBoundingClientRect();
          // Adjacent panels on a contact sheet share a row. Keep the selected panel in that row.
          if (!anchored && (top > marker || bottom <= marker)) {
            const candidate = frames.findIndex(
              ({ panel }) => panel.getBoundingClientRect().bottom > marker,
            );
            current = candidate < 0 ? frames.length - 1 : candidate;
            updateChrome();
          }
          if (!anchored) {
            const rect = frames[current].panel.getBoundingClientRect();
            framePoint =
              window.scrollY > 0 &&
              rect.height > 0 &&
              rect.top <= marker &&
              rect.bottom >= marker
                ? (marker - rect.top) / rect.height
                : undefined;
          }
        }
        report();
      });
    },
    { passive: true },
  );

  document.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const key = event.key.toLowerCase();
    if (key === "escape" && !tray.hidden) toggleTray(false);
    else if (
      event.target?.closest?.(
        "input,textarea,select,[contenteditable],.cc-lightbox",
      )
    )
      return;
    else if (
      key === "escape" &&
      trial &&
      !event.repeat &&
      !event.shiftKey &&
      !document.fullscreenElement
    ) {
      window.parent.postMessage({ type: "mio-reader-escape" }, "*");
    } else if (key === "g") toggleTray(tray.hidden);
    else if (key === "f" && fullscreenAvailable()) toggleFullscreen();
    else if (key === "arrowleft" && tray.hidden) turnFromSide(-1);
    else if (key === "arrowright" && tray.hidden) turnFromSide(1);
    else if (
      key === " " &&
      tray.hidden &&
      !event.target?.closest?.("button,a,[role=button]")
    ) {
      turn(event.shiftKey ? -1 : 1);
    } else if (key === "home" && tray.hidden) go(0);
    else if (key === "end" && tray.hidden) go(frames.length - 1);
    else return;
    event.preventDefault();
  });
  // The browser decides touch-action before touchstart. Release horizontal
  // panning as the viewport zooms, even if the next drag starts on a picture.
  const viewportZoomed = () => window.visualViewport?.scale > 1;
  function syncViewportZoom() {
    const zoomed = viewportZoomed();
    body.toggleAttribute("data-mio-viewport-zoomed", zoomed);
    if (zoomed) swipe = null;
  }
  window.visualViewport?.addEventListener("resize", syncViewportZoom);
  syncViewportZoom();
  document.addEventListener(
    "touchstart",
    (event) => {
      wake();
      const touch = event.touches[0];
      const interactive = event.target?.closest?.(
        ".mio-controls,.mio-tray,button:not([data-mio-zoom]),a,input",
      );
      swipe =
        touch &&
        event.touches.length === 1 &&
        !interactive &&
        !viewportZoomed() &&
        !lightbox?.zoomed?.()
          ? { x: touch.clientX, y: touch.clientY }
          : null;
    },
    { passive: true },
  );
  document.addEventListener(
    "touchend",
    (event) => {
      const touch = event.changedTouches[0];
      const start = swipe;
      swipe = null;
      if (!start || !touch || event.touches.length || viewportZoomed()) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      lastSwipe = performance.now();
      turnFromSide(dx < 0 ? 1 : -1);
    },
    { passive: true },
  );
  document.addEventListener(
    "touchcancel",
    () => {
      swipe = null;
    },
    { passive: true },
  );
  document.addEventListener(
    "click",
    (event) => {
      if (
        performance.now() - lastSwipe < 250 &&
        event.target?.closest?.("[data-cc-frame],.cc-lightbox-viewport")
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );

  // Scrolling is already coalesced by animation frame. The host can close
  // the trial as soon as the page indicator changes.
  function report() {
    if (!embedded) return;
    window.parent.postMessage(
      {
        type: "mio-reader-state",
        y: window.scrollY,
        spread: isPaged()
          ? Math.floor((current - frames[current].entry.start) / perPage())
          : 0,
        frame: current,
        ...(framePoint !== undefined ? { framePoint } : {}),
        mode,
        ...(zine ? { readingDirection } : {}),
      },
      "*",
    );
  }
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!embedded || event.source !== window.parent || !data) return;
    if (data.type === "mio-reader-trial") {
      trial = true;
    } else if (data.type === "mio-reader-turn") {
      if (data.direction !== 1 && data.direction !== -1) return;
      turnFromSide(data.direction);
    } else if (data.type === "mio-reader-restore") {
      if (modes.includes(data.mode)) updateMode(data.mode);
      if (
        zine &&
        (data.readingDirection === "ltr" || data.readingDirection === "rtl")
      )
        readingDirection = data.readingDirection;
      const hasFrame = Number.isSafeInteger(data.frame);
      if (hasFrame) current = clamp(data.frame, frames.length);
      else if (isPaged() && Number.isSafeInteger(data.spread)) {
        current = clamp(data.spread * perPage(), books[0].count);
      }
      show(false);
      const point = data.framePoint;
      framePoint =
        !isPaged() &&
        hasFrame &&
        (point === "start" ||
          (Number.isFinite(point) && point >= 0 && point <= 1))
          ? point
          : undefined;
      if (reframe()) return;
      const y = Number(data.y);
      window.scrollTo({
        top: Number.isFinite(y) ? Math.max(0, y) : 0,
        behavior: "instant",
      });
      // As in go(), a short last frame can sit below the scroll marker.
      navigationAnchor = hasFrame
        ? { frame: current, y: window.scrollY }
        : null;
    }
  });
})();
