"""Strip canvas for v3 episodes: layout, lettering and rendering.

Layout honours each panel's strip attributes and keeps hand-edited geometry: panels with a box
in a ``manual`` strip keep it, and a locked layer preserves its panel's existing lettering.

Width modes: ``full`` edge to edge; ``bleed`` edge to edge *and* flush with its neighbours (the
gaps on both sides collapse); ``inset`` a framed panel of ``inset_scale`` × width aligned
left / centre / right; ``frameless`` no frame, all edges fading into the background track
(``backdrop``).  Bubble placement uses the face-avoiding placer (``layout.place_bubbles``);
cross-panel bubbles, SFX and vertical text live in ``lettering``.
"""

from __future__ import annotations

import math
from contextlib import closing
from types import SimpleNamespace
from weakref import proxy

from PIL import Image, ImageDraw

from ..models import DialogueKind, Episode, LetteringLayer, PanelWidth, Series, Strip, parse_ratio
from . import backdrop as BD
from . import layout as LY
from . import lettering as LT
from . import variables as V
from .face_geometry import framed_faces, source_rect
from .lettering_text import manual_layer, model_lettered_panels, visible_layers
from .strip_titles import END_SPACE, TITLE_SPACE, draw_titles, lettering_top

# The smallest automatic inset is 40% of a 320 px strip. Leave at least that much
# artwork when applying symmetric margins, without limiting hand-drawn boxes.
MIN_FRAMELESS_WIDTH = 128


def for_layout(episode: Episode, variant_id: str | None = None) -> Episode:
    """Project the requested takes onto the layout's default selection, on a copy."""
    rendering = episode.model_copy(deep=True)
    if variant_id is not None:
        rendering.takes = [take for take in rendering.takes if take.variant_id == variant_id]
        for take in rendering.takes:
            take.variant_id = None
    return rendering


def background_color(strip: Strip) -> str:
    return strip.background if BD.HEX_RE.match(strip.background or "") else "#ffffff"


def scale_panel(im: Image.Image, size: tuple[int, int], crop: tuple | None) -> Image.Image:
    """Crop in upright image coordinates, then filter only the selected pixels."""
    rect = source_rect(im.size, size[0] / size[1], crop)
    if rect == (0, 0, *im.size):
        # A full-frame crop would duplicate the entire decoded source.
        return im.resize(size, Image.Resampling.LANCZOS)
    with closing(im.crop(rect)) as framed:
        return framed.resize(size, Image.Resampling.LANCZOS)


def _fonts(style: LY.Style) -> dict:
    return {
        "text": LY.load_font(style.font_path, style.font_size),
        "caption": LY.load_font(style.bold_path or style.font_path, style.caption_size),
        "title": LY.load_font(style.bold_path or style.font_path, style.title_size),
        "sfx": LY.load_font(style.bold_path or style.font_path, style.font_size + 16),
    }


def panel_x(panel, strip: Strip) -> tuple[int, int]:
    W, m = strip.width, strip.margin
    if panel.width_mode in (PanelWidth.full, PanelWidth.bleed):
        return 0, W
    if panel.width_mode == PanelWidth.frameless:
        m = min(m, (W - MIN_FRAMELESS_WIDTH) // 2)
        return m, W - m
    w = round(W * panel.inset_scale)
    # Preserve the chosen scale. A large margin must never push a left inset to
    # the right of centre (or vice versa), even when the strip width is odd.
    m = min(m, (W - w) // 2)
    if panel.inset_align == "left":
        x0 = m
    elif panel.inset_align == "right":
        x0 = W - m - w
    else:
        x0 = (W - w) // 2
    return x0, x0 + w


def _layout_ratio(episode: Episode, strip: Strip, panel) -> float:
    # Earlier shelf imports used 2:3 when the record omitted both dimensions. Only
    # reflow that fallback for the original adopted image, never a generated take.
    if (
        episode.id.startswith("episode_album_")
        and panel.aspect_ratio == "2:3"
        and panel.overrides.width is None
        and panel.overrides.height is None
        and not strip.rasterized
        and panel.id not in strip.crops
    ):
        take = episode.adopted(panel.id)
        if (
            take
            and take.stage == "final"
            and not (take.job_id or take.parent_take_id or take.edits or take.parameter_snapshot)
            and take.width
            and take.height
            and 0.1 <= take.width / take.height <= 10
        ):
            return take.width / take.height
    return parse_ratio(panel.aspect_ratio)


def panel_geometry(
    episode: Episode, strip: Strip, present: set[str], title: bool = True
) -> tuple[dict, int]:
    """Boxes (x0, y0, x1, y1) in strip pixels for every panel that has an image."""
    y = TITLE_SPACE if title else strip.margin
    boxes = {}
    panels = [p for p in episode.ordered_panels() if p.id in present]
    for i, panel in enumerate(panels):
        nxt = panels[i + 1] if i + 1 < len(panels) else None
        flush = nxt is not None and PanelWidth.bleed in (panel.width_mode, nxt.width_mode)
        gap = 0 if flush else panel.gap_after
        if strip.manual and panel.id in strip.panel_boxes:
            x0, y0, x1, y1 = map(round, strip.panel_boxes[panel.id])
            # Both endpoints of a one-pixel interval can round to the same even pixel.
            box = (x0, y0, max(x0 + 1, x1), max(y0 + 1, y1))
            boxes[panel.id] = box
            y = max(y, box[3] + gap)
            continue
        x0, x1 = panel_x(panel, strip)
        h = round((x1 - x0) / _layout_ratio(episode, strip, panel))
        boxes[panel.id] = (x0, y, x1, y + h)
        y += h + gap
    return boxes, y + END_SPACE


def dialogue_spec(dialogue, text: str, vertical: bool) -> dict:
    return {
        "kind": dialogue.kind.value,
        "text": text,
        "source_text": dialogue.text,
        "speaker": None if dialogue.kind == DialogueKind.narration else dialogue.speaker_id,
        "vertical": vertical and dialogue.kind != DialogueKind.sfx,
    }


def _specs(
    panel, names: dict, prev_loc, vertical: bool, values: dict
) -> tuple[list[dict], list[dict]]:
    """``(in_panel, bridges)`` bubble specs for one panel."""
    specs, bridges = [], []
    if panel.location_id and panel.location_id != prev_loc and names.get(panel.location_id):
        text = names[panel.location_id]
        specs.append(
            {
                "kind": "caption",
                "text": text,
                "speaker": None,
                "source_text": text.replace("{", "{{").replace("}", "}}"),
                "source_location_id": panel.location_id,
            }
        )
    for d in panel.dialogues:
        spec = dialogue_spec(d, V.display(d.text, values), vertical)
        (bridges if d.bridge and d.kind != DialogueKind.sfx else specs).append(spec)
    return specs, bridges


def _layer(q: LY.Placement, style: LY.Style, bridge_to: str | None = None) -> LetteringLayer:
    kind = DialogueKind(q.kind)
    return LetteringLayer(
        panel_id=q.panel,
        kind=kind,
        text=q.text,
        source_text=q.source_text,
        source_location_id=q.source_location_id,
        speaker_id=q.speaker,
        box=tuple(float(v) for v in q.box),
        tail_to=tuple(float(v) for v in q.tail) if q.tail else None,
        font_size=q.font_size or (style.caption_size if kind == DialogueKind.caption else None),
        vertical=q.vertical,
        bridge_to=bridge_to,
        style=LT.preset_style() if kind == DialogueKind.sfx else None,
    )


def _fit_sfx(q: LY.Placement, style: LY.Style, *, min_top: int = 0) -> None:
    """Styled SFX are measured from their rendered glyphs, centred where the placer put them."""
    center = ((q.box[0] + q.box[2]) / 2, (q.box[1] + q.box[3]) / 2)
    box = LT.sfx_box(
        q.text, style.bold_path or style.font_path, style.font_size + 16, LT.preset_style(), center
    )
    x0, y0, x1, y1 = map(round, box)
    dy = max(0, min_top - y0)
    q.box = (x0, y0 + dy, x1, y1 + dy)


def auto_lettering(
    series: Series,
    episode: Episode,
    strip: Strip,
    boxes: dict,
    scaled: dict,
    faces: dict[str, list[dict]],
    style: LY.Style,
    *,
    image_sizes: dict | None = None,
) -> list[LetteringLayer]:
    fonts = _fonts(style)
    min_top = lettering_top(series, episode, strip, fonts, style)
    # Placement skips the whole source panel once a layer is locked. Preserve its other
    # layers too, including bubbles bridging to the next (independently laid out) panel.
    model_panels = model_lettered_panels(episode)
    locked_panels = {
        layer.panel_id for layer in strip.lettering if layer.locked and layer.panel_id is not None
    }
    kept = [
        layer
        for layer in strip.lettering
        if layer.panel_id in locked_panels
        or layer.panel_id is None
        or (layer.panel_id in model_panels and manual_layer(layer))
    ]
    occupied = [tuple(l.box) for l in visible_layers(kept, model_panels)]
    out = list(kept)
    vertical = strip.text_direction == "vertical"
    prev_bottom, prev_loc = TITLE_SPACE - style.gutter, None
    names = {loc.id: loc.name for loc in series.bible.locations}
    panels = [p for p in episode.ordered_panels() if p.id in boxes]
    for i, panel in enumerate(panels):
        box = boxes[panel.id]
        if panel.id in model_panels:
            prev_bottom, prev_loc = box[3], panel.location_id or prev_loc
            continue
        specs, bridges = _specs(panel, names, prev_loc, vertical, V.table(series, panel))
        panel_faces = framed_faces(
            LT.faces_for(panel, faces.get(panel.id)),
            box,
            strip.crops.get(panel.id),
            (image_sizes or {}).get(panel.id),
        )
        free = panel.id not in locked_panels
        if specs and free:
            placed = LY.place_bubbles(
                panel.id,
                box,
                specs,
                panel_faces,
                LY.EdgeMap(scaled[panel.id]),
                style,
                fonts,
                occupied,
                box[1] - prev_bottom,
                strip.width,
                rtl=vertical,
                min_top=min_top,
            )
            for q in placed:
                if q.kind == "sfx":
                    _fit_sfx(q, style, min_top=min_top)
                occupied.append(q.box)
                out.append(_layer(q, style))
        nxt = panels[i + 1] if i + 1 < len(panels) else None
        for spec in bridges if free else []:
            if nxt is None:  # last panel: nothing to bridge to, keep it inside
                q = LY.place_bubbles(
                    panel.id,
                    box,
                    [spec],
                    panel_faces,
                    None,
                    style,
                    fonts,
                    occupied,
                    0,
                    strip.width,
                    rtl=vertical,
                    min_top=min_top,
                )[0]
            else:
                q = LT.place_bridge(
                    panel.id,
                    spec,
                    box,
                    boxes[nxt.id],
                    panel_faces,
                    occupied,
                    style,
                    fonts,
                    strip.width,
                    min_top=min_top,
                )
            occupied.append(q.box)
            out.append(_layer(q, style, nxt.id if nxt else None))
        prev_bottom, prev_loc = box[3], panel.location_id or prev_loc
    return out


def layout(
    series: Series,
    episode: Episode,
    images: dict[str, Image.Image],
    faces: dict | None = None,
    style: LY.Style | None = None,
    relayout_lettering: bool = True,
) -> tuple[Strip, dict]:
    """Compute a new :class:`Strip` (boxes, crops, lettering).  ``images``: panel id → PIL image."""
    style = style or LY.Style(width=episode.strip.width)
    strip = episode.strip.model_copy(deep=True)
    boxes, height = panel_geometry(episode, strip, set(images), title=bool(series.title))
    scaled = {}
    try:
        for panel in episode.ordered_panels():
            if panel.id in boxes:
                x0, y0, x1, y1 = boxes[panel.id]
                scaled[panel.id] = scale_panel(
                    images[panel.id], (x1 - x0, y1 - y0), strip.crops.get(panel.id)
                )
        strip.panel_boxes = {pid: tuple(float(v) for v in b) for pid, b in boxes.items()}
        strip.height = height
        if relayout_lettering:
            strip.lettering = auto_lettering(
                series,
                episode,
                strip,
                boxes,
                scaled,
                faces or {},
                style,
                image_sizes={pid: image.size for pid, image in images.items()},
            )
        visible = visible_layers(strip.lettering, model_lettered_panels(episode))
        strip.height = content_height(strip.model_copy(update={"lettering": visible}), style)
        return strip, scaled
    except BaseException:
        for image in scaled.values():
            image.close()
        raise


def content_height(strip: Strip, style: LY.Style | None = None) -> int:
    """Keep bottom lettering and moved panels above the ending, including speech tails."""
    bottoms = [b[3] for b in strip.panel_boxes.values()]
    style = style or LY.Style(width=strip.width)
    for layer in strip.lettering:
        bottoms.append(layer.box[3])
        if layer.kind == DialogueKind.sfx:
            x0, y0, x1, y1 = layer.box
            bounds = LT.sfx_box(
                layer.text,
                style.bold_path or style.font_path,
                layer.font_size or style.font_size + 16,
                layer.style or LT.preset_style(),
                ((x0 + x1) / 2, (y0 + y1) / 2),
                layer.vertical,
            )
            bottoms.append(bounds[3])
        if layer.tail_to:
            bottoms.append(layer.tail_to[1])
    return max(
        strip.height, math.ceil(max(bottoms, default=0)) + (0 if strip.rasterized else END_SPACE)
    )


def render(
    series: Series,
    episode: Episode,
    strip: Strip,
    scaled: dict[str, Image.Image],
    style: LY.Style | None = None,
) -> Image.Image:
    canvas = None
    try:
        style = style or LY.Style(width=strip.width)
        fonts = _fonts(style)
        bg = background_color(strip)
        canvas = Image.new("RGB", (strip.width, max(strip.height, 1)), bg)
        ordered = [
            p for p in episode.ordered_panels() if p.id in strip.panel_boxes and p.id in scaled
        ]
        BD.paint_track(canvas, bg, ordered, strip.panel_boxes)
        for panel in ordered:
            box = tuple(round(v) for v in strip.panel_boxes[panel.id])
            im = scaled[panel.id]
            if panel.width_mode == PanelWidth.frameless:
                with closing(BD.frameless_mask(im.size)) as mask:
                    canvas.paste(im, box[:2], mask)
            else:
                canvas.paste(im, box[:2])
            if panel.width_mode == PanelWidth.inset:
                ImageDraw.Draw(canvas).rectangle(box, outline="black", width=3)

        # ImageDraw pins the pixel core even after close(). A retained helper
        # traceback must not own the drawing context.
        draw = LT.LetteringDraw(canvas)
        for layer in visible_layers(strip.lettering, model_lettered_panels(episode)):
            LT.draw_layer(canvas, proxy(draw), layer, fonts, style)
        draw_titles(
            proxy(draw),
            series,
            episode,
            strip,
            fonts,
            style,
            lambda y: BD.ink_for(BD.color_at(canvas, round(y))),
            (0, 0),
            canvas.height,
        )
        return canvas
    except BaseException:
        draw = im = scaled = None
        if canvas is not None:
            canvas.close()
        raise


def cut_points(strip: Strip, height: int) -> list[int]:
    """Slice boundaries ≤ ``height`` apart, preferring gutters and never cutting a bubble."""
    fake = LY.StripResult(
        SimpleNamespace(height=max(1, strip.height)),
        [
            LY.Placement("", "speech", "", [], tuple(round(v) for v in l.box))
            for l in strip.lettering
        ],
        {k: tuple(round(v) for v in b) for k, b in strip.panel_boxes.items()},
    )
    return LY.cut_points(fake, height)
