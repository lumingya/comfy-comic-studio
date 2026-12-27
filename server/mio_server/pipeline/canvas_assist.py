"""Pure, explicitly selected lettering placement over saved canvas geometry.

The normal bubble placer proposes a position; exact existing dimensions, cropped face boxes
and other visible lettering layers then act as hard constraints. Nothing is persisted here.
"""

from __future__ import annotations

import math

from ..models import Episode, LetteringLayer, Series, Strip
from . import layout as LY
from . import lettering as LT
from . import readability as RD
from . import strip as SP
from .face_geometry import detected_faces
from .lettering_text import model_lettered_panels, visible_layers
from .strip_titles import lettering_top


def _validate(episode: Episode, strip: Strip, layer_ids: list[str]) -> None:
    known = {panel.id for panel in episode.panels}
    if strip.height > 10_000_000 or any(
        abs(value) > 10_000_000 for box in strip.panel_boxes.values() for value in box
    ):
        raise ValueError("Canvas geometry is outside the supported range")
    if (set(strip.panel_boxes) | set(strip.crops)) - known:
        raise ValueError("Canvas contains unknown panels")
    if len(strip.lettering) > 512 or len(layer_ids) > 64:
        raise ValueError("Select at most 64 of at most 512 lettering layers")
    ids = [layer.id for layer in strip.lettering]
    if len(set(ids)) != len(ids) or len(set(layer_ids)) != len(layer_ids):
        raise ValueError("Lettering identifiers must be unique")
    if not layer_ids or set(layer_ids) - set(ids):
        raise ValueError("Select existing lettering layers")
    for layer in strip.lettering:
        values = [*layer.box, *(layer.tail_to or ())]
        if not all(math.isfinite(v) and abs(v) <= 10_000_000 for v in values):
            raise ValueError("Lettering coordinates must be finite canvas pixels")
        if layer.box[2] <= layer.box[0] or layer.box[3] <= layer.box[1]:
            raise ValueError("Lettering boxes must have positive dimensions")
        if layer.panel_id is not None and layer.panel_id not in known:
            raise ValueError("Lettering references an unknown panel")
        if layer.font_size is not None and not 1 <= layer.font_size <= 512:
            raise ValueError("Lettering font size is outside the supported range")
        if len(layer.text) > 10000:
            raise ValueError("Lettering text is too long")


def _nearest_box(proposal, panel, width, height, safe):
    left, top = panel[0], panel[1]
    right, bottom = panel[2] - width, panel[3] - height
    if right < left or bottom < top:
        return None
    candidates = [(proposal[0], proposal[1])]
    candidates.extend(
        (left + (right - left) * x / 16, top + (bottom - top) * y / 16)
        for y in range(17)
        for x in range(17)
    )
    candidates.sort(key=lambda p: (p[0] - proposal[0]) ** 2 + (p[1] - proposal[1]) ** 2)
    return next(
        (
            (x, y, x + width, y + height)
            for x, y in candidates
            if safe((x, y, x + width, y + height))
        ),
        None,
    )


def _move(layer: LetteringLayer, placed: tuple) -> None:
    dx, dy = placed[0] - layer.box[0], placed[1] - layer.box[1]
    layer.box = placed
    if layer.tail_to:
        layer.tail_to = layer.tail_to[0] + dx, layer.tail_to[1] + dy


def avoid_lettering(
    episode: Episode, strip: Strip, layer_ids: list[str], image_sizes: dict | None = None
) -> tuple[Strip, list[str]]:
    """Move only selected speech/thought layers; keep unresolved and unselected layers verbatim."""
    _validate(episode, strip, layer_ids)
    output = strip.model_copy(deep=True)
    by_panel, faces = detected_faces(episode, strip, image_sizes or {}, padding=4, strict=True)
    visible = visible_layers(strip.lettering, model_lettered_panels(episode))
    occupied = {layer.id: layer.box for layer in visible}
    selected = set(layer_ids)
    unresolved = []
    for layer in output.lettering:
        if layer.id not in selected:
            continue
        panel = strip.panel_boxes.get(layer.panel_id or "")
        if (
            layer.id not in occupied
            or panel is None
            or layer.bridge_to
            or layer.kind not in ("speech", "thought")
        ):
            unresolved.append(layer.id)
            continue
        obstacles = [box for key, box in occupied.items() if key != layer.id] + faces
        width, height = layer.box[2] - layer.box[0], layer.box[3] - layer.box[1]

        def safe(box):
            return (
                0 <= box[0] < box[2] <= strip.width
                and 0 <= box[1] < box[3] <= strip.height
                and panel[0] <= box[0]
                and box[2] <= panel[2]
                and panel[1] <= box[1]
                and box[3] <= panel[3]
                and not any(LY._overlap(box, other) > 0 for other in obstacles)
            )

        if safe(layer.box):
            continue
        style = LY.Style(width=strip.width, font_size=layer.font_size or 27)
        proposal = LY.place_bubbles(
            layer.panel_id,
            panel,
            [
                {
                    "kind": layer.kind.value,
                    "text": layer.text,
                    "speaker": layer.speaker_id,
                    "vertical": layer.vertical,
                }
            ],
            by_panel.get(layer.panel_id, []),
            None,
            style,
            SP._fonts(style),
            list(occupied.values()),
            0,
            strip.width,
            rtl=layer.vertical,
        )[0]
        placed = _nearest_box(proposal.box, panel, width, height, safe)
        if placed is None:
            unresolved.append(layer.id)
            continue
        _move(layer, placed)
        occupied[layer.id] = placed
    return output, unresolved


def _insert_at(strip: Strip, line: RD.MissingLine, panels: list) -> int:
    """Insert beside the closest dialogue without reordering unrelated or hidden layers."""
    for neighbour, offset in ((line.following, 0), (line.previous, 1)):
        if neighbour is not None:
            return next(i for i, layer in enumerate(strip.lettering) if layer is neighbour) + offset
    order = {p.id: i for i, p in enumerate(panels)}
    return next(
        (
            i
            for i, layer in enumerate(strip.lettering)
            if order.get(layer.panel_id, -1) > order[line.panel.id]
        ),
        len(strip.lettering),
    )


def restore_line(
    series: Series,
    episode: Episode,
    line: RD.MissingLine,
    image_sizes: dict,
    variant_id: str | None = None,
) -> tuple[LetteringLayer, int, bool]:
    """Propose exactly one layer on the saved geometry. Never replace the strip or the script."""
    strip = episode.strip
    panels = [p for p in episode.ordered_panels() if p.id in strip.panel_boxes]
    pid = line.panel.id
    box = strip.panel_boxes[pid]
    by_panel, faces = detected_faces(episode, strip, image_sizes, variant_id=variant_id, padding=4)
    visible = visible_layers(strip.lettering, model_lettered_panels(episode, variant_id))
    obstacles = [layer.box for layer in visible] + faces
    panel_faces = by_panel.get(pid) or LT.faces_for(line.panel, [])
    vertical = strip.text_direction == "vertical"
    spec = SP.dialogue_spec(line.dialogue, line.text, vertical)
    style = LY.Style(width=strip.width)
    fonts = SP._fonts(style)
    min_top = lettering_top(series, episode, strip, fonts, style)
    bridge_to = None
    if line.dialogue.bridge and line.dialogue.kind != "sfx":
        i = next(i for i, p in enumerate(panels) if p.id == pid)
        if i + 1 < len(panels):
            bridge_to = panels[i + 1].id
    if bridge_to:
        placement = LT.place_bridge(
            pid,
            spec,
            box,
            strip.panel_boxes[bridge_to],
            panel_faces,
            obstacles,
            style,
            fonts,
            strip.width,
            min_top=min_top,
        )
    else:
        placement = LY.place_bubbles(
            pid,
            box,
            [spec],
            panel_faces,
            None,
            style,
            fonts,
            obstacles,
            0,
            strip.width,
            rtl=vertical,
            min_top=min_top,
        )[0]
        if placement.kind == "sfx":
            SP._fit_sfx(placement, style, min_top=min_top)
    layer = SP._layer(placement, style, bridge_to)
    layer.locked = True
    left, top, right, bottom = layer.box
    bounds = (0, top, strip.width, bottom) if bridge_to else box

    def safe(candidate):
        x0, y0, x1, y1 = candidate
        return (
            max(0, bounds[0]) <= x0 < x1 <= min(strip.width, bounds[2])
            and max(0, bounds[1]) <= y0 < y1 <= min(strip.height, bounds[3])
            and not any(LY._overlap(candidate, other) > 0 for other in obstacles)
            and (not line.previous or (y0 + y1) / 2 >= line.previous.box[1] - 4)
            and (
                not line.following or y0 <= (line.following.box[1] + line.following.box[3]) / 2 + 4
            )
        )

    placed = _nearest_box(layer.box, bounds, right - left, bottom - top, safe)
    if placed is not None:
        _move(layer, placed)
    return layer, _insert_at(strip, line, panels), placed is None
