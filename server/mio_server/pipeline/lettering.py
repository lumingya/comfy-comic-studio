"""Lettering beyond plain bubbles: SFX (拟声字), speaker anchors and cross-panel bubbles.

* SFX are drawn glyph by glyph onto a transparent layer (fill, stroke, letter spacing and a
  per-glyph effect: ``grow`` / ``shake`` / ``arc``), then rotated as a whole and centred on the
  layer box.  ``web/src/pages/canvas/sfx.ts`` implements the same glyph maths for the canvas.
* Without detected faces, tails aim at a head position estimated from the script
  (``PanelCharacter.position`` and the shot), and those estimates double as soft "don't cover"
  boxes for bubble placement.
* A dialogue with ``bridge`` straddles the gutter between its panel and the next one.
"""

from __future__ import annotations

import math
from contextlib import ExitStack, closing
from dataclasses import dataclass
from weakref import proxy

from PIL import Image, ImageColor, ImageDraw

from ..models import DialogueKind, LetteringLayer, LetterStyle
from . import layout as LY
from . import vertical as VT
from .composition import character_x

MAX_SFX_PIXELS = 8_000_000
MAX_SFX_SIDE = 16384


def _sfx_size(width, height):
    if width > MAX_SFX_SIDE or height > MAX_SFX_SIDE or width * height > MAX_SFX_PIXELS:
        raise ValueError("拟声字渲染超过尺寸上限")


SFX_PRESETS: dict[str, dict] = {
    "impact": {
        "fill": "#e03131",
        "stroke": "#ffffff",
        "stroke_width": 6,
        "rotation": -8,
        "effect": "grow",
        "letter_spacing": 0,
    },
    "shake": {
        "fill": "#111111",
        "stroke": "#ffffff",
        "stroke_width": 5,
        "rotation": 0,
        "effect": "shake",
        "letter_spacing": 6,
    },
    "soft": {
        "fill": "#868e96",
        "stroke": "#ffffff",
        "stroke_width": 3,
        "rotation": 0,
        "effect": "none",
        "letter_spacing": 10,
    },
    "cute": {
        "fill": "#f06595",
        "stroke": "#ffffff",
        "stroke_width": 5,
        "rotation": 6,
        "effect": "arc",
        "letter_spacing": 2,
    },
    "horror": {
        "fill": "#212529",
        "stroke": "#c92a2a",
        "stroke_width": 3,
        "rotation": 0,
        "effect": "shake",
        "letter_spacing": 14,
    },
}
DEFAULT_SFX_PRESET = "impact"

HEAD_Y = {"extreme_close": 0.3, "close": 0.3, "medium": 0.24, "cowboy": 0.22, "full": 0.18}
HEAD_SIZE = {"extreme_close": 0.62, "close": 0.4, "medium": 0.24, "cowboy": 0.18, "full": 0.11}


def preset_style(name: str = DEFAULT_SFX_PRESET) -> LetterStyle:
    return LetterStyle(preset=name, **SFX_PRESETS.get(name, SFX_PRESETS[DEFAULT_SFX_PRESET]))


# ----------------------------------------------------------------------------- anchors
def estimated_faces(panel) -> list[dict]:
    """Normalized head boxes guessed from character positions (``estimated`` = True)."""
    cast = panel.characters
    if panel.shot == "wide" or not cast:
        return []
    out = []
    size = HEAD_SIZE.get(panel.shot, 0.2)
    for pc, x in zip(cast, character_x(panel)):
        y = HEAD_Y.get(panel.shot, 0.24)
        s = size * (0.7 if pc.position == "background" else 1.0)
        if pc.position == "background":
            y += 0.08
        out.append(
            {
                "character": pc.character_id,
                "estimated": True,
                "box": (
                    max(0.0, x - s * 0.4),
                    max(0.0, y - s * 0.5),
                    min(1.0, x + s * 0.4),
                    min(1.0, y + s * 0.5),
                ),
            }
        )
    return out


def faces_for(panel, detected: list[dict] | None) -> list[dict]:
    """Detected faces win; characters without a detected face get an estimated box."""
    detected = list(detected or [])
    have = {f.get("character") for f in detected if f.get("character")}
    return detected + [f for f in estimated_faces(panel) if f["character"] not in have]


def _anchor(face_box, panel_box) -> tuple[float, float]:
    px0, py0, px1, py1 = panel_box
    x1, y1, x2, y2 = face_box
    return px0 + (x1 + x2) / 2 * (px1 - px0), py0 + y1 * (py1 - py0)


# ----------------------------------------------------------------------------- bridges
def place_bridge(
    panel_id: str,
    spec: dict,
    box,
    next_box,
    faces: list[dict],
    occupied: list,
    style: LY.Style,
    fonts: dict,
    strip_width: int,
    *,
    min_top: int = 0,
) -> LY.Placement:
    """A bubble centred on the gutter between ``box`` and ``next_box``, tail to the speaker."""
    lines, bw, bh, vertical, font_size = LY.measure(spec, style, fonts, strip_width)
    # Keep an upward tail visible even if the first panel is only a few rows tall.
    # Thought dots need more clearance than the pointed speech tail.
    clearance = {"speech": 18, "thought": 36}.get(spec["kind"], 0)
    cy = max((box[3] + next_box[1]) / 2, min_top + clearance + bh / 2)
    speaker = next((f for f in faces if f.get("character") == spec.get("speaker")), None)
    target = _anchor(speaker["box"], box) if speaker else None
    xs = [target[0]] if target else []
    xs += [strip_width * f for f in (0.5, 0.3, 0.7, 0.2, 0.8)]
    chosen = None
    for cx in xs:
        cx = min(max(cx, bw / 2 + 12), strip_width - bw / 2 - 12)
        cand = (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2)
        if not any(LY._overlap(cand, o) > 0 for o in occupied):
            chosen = cand
            break
    chosen = tuple(round(v) for v in (chosen or cand))
    tail = None
    if spec["kind"] in ("speech", "thought"):
        cx, cy = (chosen[0] + chosen[2]) / 2, (chosen[1] + chosen[3]) / 2
        tx, ty = target or (cx - bw * 0.2, box[3] - 40)
        ty = min(ty, chosen[1] - 10) if ty < chosen[1] else ty
        ty = max(min_top, ty)
        dist = math.hypot(tx - cx, ty - cy) or 1
        reach = min(dist, bh / 2 + 80)
        tail = (round(cx + (tx - cx) * reach / dist), round(cy + (ty - cy) * reach / dist))
    return LY.Placement(
        panel_id,
        spec["kind"],
        spec["text"],
        lines,
        chosen,
        tail,
        spec.get("speaker"),
        0.0,
        vertical,
        spec.get("source_text"),
        spec.get("source_location_id"),
        font_size,
    )


# ----------------------------------------------------------------------------- SFX
def glyph_layout(text: str, size: int, style: LetterStyle, vertical: bool, advance) -> list[dict]:
    """Per-glyph ``{ch, size, x, y, angle}`` (centre coordinates, degrees clockwise).

    ``advance(ch, size)`` measures a glyph.  Mirrors ``glyphLayout`` in ``sfx.ts``.
    """
    chars = [c for c in text if not c.isspace()]
    n = len(chars)
    out, pos = [], 0.0
    for i, ch in enumerate(chars):
        t = i / (n - 1) if n > 1 else 0.5
        scale, angle, off = 1.0, 0.0, 0.0
        if style.effect == "grow":
            scale = 0.7 + 0.6 * t
        elif style.effect == "shake":
            sign = 1 if i % 2 else -1
            angle, off = 12.0 * sign, 0.12 * size * sign
        elif style.effect == "arc":
            u = 2 * t - 1
            off, angle = -0.45 * size * (1 - u * u), 18.0 * u
        s = max(6, round(size * scale))
        step = advance(ch, s) if not vertical else s * 1.02
        centre = pos + step / 2
        out.append(
            {
                "ch": ch,
                "size": s,
                "x": off if vertical else centre,
                "y": centre if vertical else off,
                "angle": angle,
            }
        )
        pos += step + style.letter_spacing
    total = pos - style.letter_spacing if chars else 0.0
    for g in out:  # centre the run on (0, 0)
        if vertical:
            g["y"] -= total / 2
        else:
            g["x"] -= total / 2
    return out


class LetteringDraw(ImageDraw.ImageDraw):
    """Keep the pixel core out of Pillow's glyph rasterization traceback."""

    def text(self, *args, **kwargs):
        # Even through a proxy, a bound method gets the real brush as self.
        # As in _RegionDraw, pass a weak receiver to Pillow's nested draw_text.
        draw = proxy(self)
        del self
        return ImageDraw.ImageDraw.text(draw, *args, **kwargs)


def render_sfx(
    text: str, font_path: str | None, size: int, style: LetterStyle, vertical: bool = False
) -> Image.Image:
    """Transparent RGBA image of the SFX, rotation applied, tightly cropped."""
    if not 0 < size <= 4096 or len(text) > 4096:
        raise ValueError("拟声字渲染超过尺寸上限")
    fonts: dict[int, object] = {}

    def font(s: int):
        if s not in fonts:
            fonts[s] = LY.load_font(font_path, s)
        return fonts[s]

    glyphs = glyph_layout(text, size, style, vertical, lambda ch, s: font(s).getlength(ch))
    pad = style.stroke_width + 4
    span = sum(g["size"] for g in glyphs) + abs(style.letter_spacing) * len(glyphs) + size * 2
    origin = (round(span) + pad * 2) / 2
    cells = []
    for g in glyphs:
        cell = round(g["size"] * 1.6) + pad * 2
        _sfx_size(cell, cell)
        cells.append(
            (g, cell, round(origin + g["x"] - cell / 2), round(origin + g["y"] - cell / 2))
        )
    if not cells:
        return Image.new("RGBA", (1, 1))
    x0, y0 = min(row[2] for row in cells), min(row[3] for row in cells)
    width = max(x + cell for _, cell, x, _ in cells) - x0
    height = max(y + cell for _, cell, _, y in cells) - y0
    _sfx_size(width, height)
    if style.rotation:
        angle = math.radians(style.rotation)
        c, s = abs(math.cos(angle)), abs(math.sin(angle))
        _sfx_size(math.ceil(width * c + height * s) + 2, math.ceil(width * s + height * c) + 2)
    # Pillow's bound _getink would retain the tile if colour parsing failed.
    fill = ImageColor.getcolor(style.fill, "RGBA")
    stroke = ImageColor.getcolor(style.stroke, "RGBA") if style.stroke_width else None
    with ExitStack() as images:
        canvas = images.enter_context(closing(Image.new("RGBA", (width, height))))
        for g, cell, x, y in cells:
            with closing(Image.new("RGBA", (cell, cell))) as tile:
                draw = LetteringDraw(tile)
                try:
                    draw.text(
                        (cell / 2, cell / 2),
                        g["ch"],
                        font=font(g["size"]),
                        fill=fill,
                        anchor="mm",
                        stroke_width=style.stroke_width,
                        stroke_fill=stroke,
                    )
                finally:
                    del draw
                if g["angle"]:
                    with closing(tile.rotate(-g["angle"], resample=Image.BICUBIC)) as rotated:
                        canvas.alpha_composite(rotated, (x - x0, y - y0))
                else:
                    canvas.alpha_composite(tile, (x - x0, y - y0))
        if style.rotation:
            canvas = images.enter_context(
                closing(canvas.rotate(-style.rotation, resample=Image.BICUBIC, expand=True))
            )
        bbox = canvas.getbbox()
        return canvas.crop(bbox) if bbox else canvas.copy()


def sfx_box(text: str, font_path, size: int, style: LetterStyle, center, vertical=False):
    with closing(render_sfx(text, font_path, size, style, vertical)) as im:
        cx, cy = center
        return (cx - im.width / 2, cy - im.height / 2, cx + im.width / 2, cy + im.height / 2)


# ----------------------------------------------------------------------------- drawing
def layer_font(layer: LetteringLayer, fonts: dict, style):
    """Resolve the effective font for ``layer``, respecting custom ``font_size`` overrides."""
    font = LY.font_for(layer.kind.value, fonts)
    if layer.font_size and layer.font_size != font.size:
        if hasattr(font, "font_variant"):
            # Pillow's default FreeType font has an exhausted BytesIO path; font_variant
            # rebuilds it from cached font_bytes while preserving the selected font face.
            return font.font_variant(size=layer.font_size)
        path = (
            style.bold_path or style.font_path
            if layer.kind == DialogueKind.caption
            else style.font_path
        )
        return LY.load_font(path, layer.font_size)
    return font


def layer_lines(layer: LetteringLayer, font, style) -> tuple[list[str], bool]:
    """Wrap or columnize ``layer.text`` identically to the canvas renderer."""
    x0, y0, x1, y1 = layer.box
    vertical = layer.vertical and layer.kind != DialogueKind.caption
    # Preserve the single-word mask limit before breaking a long name across lines.
    if not vertical and len(layer.text) * font.size >= MAX_SFX_SIDE:
        _check_text_masks((word for word in LY._tokens(layer.text) if len(word) > 1), font, False)
    if layer.source_text is not None and not layer.manual_text:
        # The saved text stays editable, without injected soft breaks. Reuse the
        # placer's lines while the box still matches. Dragging does not change them.
        spec = {"kind": layer.kind.value, "text": layer.text, "vertical": vertical}
        for limit in (None, style.width - 24):
            lines, width, height, _ = LY.measure_text(spec, style, font, limit)
            if abs(width - (x1 - x0)) <= 1 and abs(height - (y1 - y0)) <= 1:
                return lines, vertical
    if vertical:
        max_chars = max(2, int((y1 - y0 - 40) / (font.size * 1.05)))
        return VT.columns(layer.text, max_chars), True
    pad = 44 if layer.kind in (DialogueKind.speech, DialogueKind.thought) else 24
    return LY.wrap(layer.text, font, max(40, x1 - x0 - pad)), False


def text_fits(layer: LetteringLayer, font, style) -> bool:
    """Check row or column corners inside the frame, as in the canvas inspector."""
    x0, y0, x1, y1 = layer.box
    w, h = x1 - x0 - 6, y1 - y0 - 6  # Allow three pixels for the outline on each side.
    if w <= 0 or h < font.size:
        return False
    lines, vertical = layer_lines(layer, font, style)

    def inside(width, height):
        if layer.kind in (DialogueKind.speech, DialogueKind.thought):
            return (width / w) ** 2 + (height / h) ** 2 <= 1
        return width <= w and height <= h

    if vertical:
        return inside(*VT.block_size(lines, font.size, style.line_gap))
    stride = font.size + style.line_gap
    return all(
        inside(font.getlength(line), abs(2 * i + 1 - len(lines)) * stride + font.size)
        for i, line in enumerate(lines)
        if line
    )


def _check_text_masks(lines, font, vertical):
    """Bound Pillow's actual glyph masks, which are allocated before canvas clipping.

    Horizontal text draws a line at once; vertical text draws one glyph at a time.
    Reuse the SFX pixel/side budget without imposing a font-size limit on sparse glyphs.
    The two extra pixels cover fractional-origin rounding in FreeType's mask sizing.
    """
    fragments = (
        (ch for line in lines for ch in line)
        if vertical
        else (part for line in lines for part in line.split("\n"))
    )
    for fragment in fragments:
        left, top, right, bottom = font.getbbox(fragment)
        width, height = right - left + 2, bottom - top + 2
        if width > MAX_SFX_SIDE or height > MAX_SFX_SIDE or width * height > MAX_SFX_PIXELS:
            raise ValueError("文字渲染超过尺寸上限")


@dataclass(frozen=True, slots=True)
class TextLayout:
    """Snapshot-local lines and metrics, without holding open a font per layer."""

    lines: list[str]
    vertical: bool
    width: int
    height: int


def text_layout(layer: LetteringLayer, fonts: dict, style) -> TextLayout:
    font = layer_font(layer, fonts, style)
    lines, vertical = layer_lines(layer, font, style)
    if vertical:
        width, height = VT.block_size(lines, font.size, style.line_gap)
    else:
        width, height, _ = LY.text_block(lines, font, style.line_gap)
    return TextLayout(lines, vertical, width, height)


def layer_bounds(
    layer: LetteringLayer,
    fonts: dict,
    style,
    *,
    pad: float = 4.0,
    layout: TextLayout | None = None,
) -> tuple[float, float, float, float]:
    """Conservative rendered pixel bounds ``(x0, y0, x1, y1)``."""
    x0, y0, x1, y1 = layer.box
    if layer.kind == DialogueKind.sfx:
        x0, y0, x1, y1 = sfx_box(
            layer.text,
            style.bold_path or style.font_path,
            layer.font_size or style.font_size + 16,
            layer.style or preset_style(),
            ((x0 + x1) / 2, (y0 + y1) / 2),
            layer.vertical,
        )
        return x0 - 8, y0 - 8, x1 + 8, y1 + 8

    layout = layout or text_layout(layer, fonts, style)
    tw, th = layout.width, layout.height
    bx0, by0, bx1, by1 = LY.bubble_extent(layer.box, layer.kind.value, layer.tail_to, style.outline)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    if layout.vertical:
        tx0, ty0, tx1, ty1 = cx - tw / 2 - 4, cy - th / 2 - 4, cx + tw / 2 + 4, cy + th / 2 + 4
    else:
        size = layer.font_size or LY.font_for(layer.kind.value, fonts).size
        tx0 = cx - tw / 2 - 4
        tx1 = cx + tw / 2 + 4
        ty0 = cy - th / 2 - size * 0.2 - 4
        ty1 = cy + th / 2 + 6
    return (
        min(bx0, tx0) - pad,
        min(by0, ty0) - pad,
        max(bx1, tx1) + pad,
        max(by1, ty1) + pad,
    )


def draw_layer(
    canvas: Image.Image,
    draw: ImageDraw.ImageDraw,
    layer: LetteringLayer,
    fonts: dict,
    style,
    *,
    origin=(0, 0),
    layout: TextLayout | None = None,
) -> None:
    x0, y0, x1, y1 = layer.box
    if layer.kind == DialogueKind.sfx:
        size = layer.font_size or style.font_size + 16
        im = render_sfx(
            layer.text,
            style.bold_path or style.font_path,
            size,
            layer.style or preset_style(),
            layer.vertical,
        )
        with closing(im):
            cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
            # Round half-pixel ties on the full strip so odd crop origins keep the same pixels.
            left = round(cx + origin[0] - im.width / 2) - origin[0]
            top = round(cy + origin[1] - im.height / 2) - origin[1]
            canvas.paste(im, (left, top), im)
        return
    font = layer_font(layer, fonts, style)
    if font is not LY.font_for(layer.kind.value, fonts):
        fonts = {**fonts, {"caption": "caption"}.get(layer.kind.value, "text"): font}
    if layout is None:
        lines, vertical = layer_lines(layer, font, style)
    else:
        lines, vertical = layout.lines, layout.vertical
    _check_text_masks(lines, font, vertical)
    q = LY.Placement(
        layer.panel_id or "",
        layer.kind.value,
        layer.text,
        lines,
        tuple(
            round(v + offset) - offset
            for v, offset in zip(layer.box, (*origin, *origin), strict=True)
        ),
        tuple(round(v + offset) - offset for v, offset in zip(layer.tail_to, origin, strict=True))
        if layer.tail_to
        else None,
        layer.speaker_id,
        vertical=vertical,
    )
    LY.draw_bubble(draw, q, fonts, style)
