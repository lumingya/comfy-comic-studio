"""Readability report for a laid-out strip (ROADMAP §5: bubbles never cover faces, readable).

Checks, all geometric and cheap enough to run after every layout:

* ``missing``      – dialogue lines without a lettering layer;
* ``face_hits``    – bubbles covering more than 5 % of their area with a detected face;
* ``overlaps``     – pairs of lettering layers that overlap each other;
* ``order``        – consecutive bubbles of a panel that read backwards (next one clearly above);
* ``outside``      – layers leaving the strip;
* ``text_overflow`` – text reaching the edge of its own frame;
* ``cut``          – layers a slice boundary would cut through.
"""

from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict, deque
from dataclasses import dataclass
from functools import lru_cache
from unicodedata import east_asian_width

from ..models import Dialogue, DialogueKind, Episode, LetteringLayer, Panel, Series, Strip
from . import layout as LY
from . import lettering as LT
from . import strip as SP
from . import variables as V
from .face_geometry import detected_faces
from .lettering_text import model_lettered_panels, visible_layers

FACE_LIMIT = 0.05


@dataclass(frozen=True)
class MissingLine:
    panel: Panel
    dialogue: Dialogue
    text: str
    previous: LetteringLayer | None
    following: LetteringLayer | None


def _line_key(text: str) -> str:
    """Compare manual wraps without changing the displayed text or its source template."""
    parts = []
    for segment in text.splitlines():
        # Preserve word boundaries even when a tab or several spaces become a line break.
        line = " ".join(segment.split())
        if not line:
            continue
        # A wrap beside a full-width character adds no space. Preserve word breaks
        # in other scripts, including accented names and non-Latin alphabets.
        if parts:
            left, right = parts[-1][-1], line[0]
            if (
                east_asian_width(left) not in {"W", "F"}
                and east_asian_width(right) not in {"W", "F"}
                and left not in "([{"
                and right not in ",.!?;:)]}"
            ):
                parts.append(" ")
        parts.append(line)
    return "".join(parts)


def missing_lines(series: Series, episode: Episode, strip: Strip, variant_id: str | None = None):
    """Match each visible layer once. Prefer the original speaker when lines repeat."""
    embedded = model_lettered_panels(episode, variant_id)
    by_panel = defaultdict(list)
    for layer in visible_layers(strip.lettering, embedded):
        by_panel[layer.panel_id].append(layer)
    for panel in episode.ordered_panels():
        if panel.id not in strip.panel_boxes or panel.id in embedded or not panel.dialogues:
            continue
        values = V.table(series, panel)
        lines = [(d, V.display(d.text, values)) for d in panel.dialogues]
        # Saved previews already contain literal braces. Never expand the preview again.
        keys = [_line_key(text) for _, text in lines]
        layers = [(_line_key(layer.text), layer) for layer in by_panel[panel.id]]
        exact = defaultdict(deque)
        for key, layer in layers:
            exact[key, layer.kind, layer.speaker_id].append(layer)
        matches = {}
        for i, (dialogue, _) in enumerate(lines):
            speaker = None if dialogue.kind == DialogueKind.narration else dialogue.speaker_id
            if found := exact[keys[i], dialogue.kind, speaker]:
                matches[i] = found.popleft()
        # A change of balloon style or speaker should not make a visible line go missing.
        used = {id(layer) for layer in matches.values()}
        other = defaultdict(deque)
        for key, layer in layers:
            if id(layer) not in used:
                other[key].append(layer)
        for i, key in enumerate(keys):
            if i not in matches and other[key]:
                matches[i] = other[key].popleft()
        remaining = deque(matches[i] for i in sorted(matches))
        previous = None
        for i, (dialogue, text) in enumerate(lines):
            if i in matches:
                previous = remaining.popleft()
            elif text.strip():
                yield MissingLine(
                    panel, dialogue, text, previous, remaining[0] if remaining else None
                )


def _face_coverage(box: tuple, faces: list[tuple]) -> float:
    """Area of the union inside the lettering box, so duplicate detections count once."""
    x0, y0, x1, y1 = box
    clips = [
        (max(x0, a), max(y0, b), min(x1, c), min(y1, d))
        for a, b, c, d in faces
        if a < x1 and b < y1 and c > x0 and d > y0
    ]
    if len(clips) < 2:
        return LY._area(clips[0]) if clips else 0
    edges = sorted({x for a, _, c, _ in clips for x in (a, c)})
    area = 0.0
    for left, right in zip(edges, edges[1:]):
        bottom = y0
        for start, end in sorted((b, d) for a, b, c, d in clips if a < right and c > left):
            area += (right - left) * max(0, end - max(start, bottom))
            bottom = max(bottom, end)
    return area


def _overlaps(layers: list[LetteringLayer]) -> list[list[str]]:
    """Compare only layers sharing rows, preserving the editor's original pair order."""
    boxes = [layer.box for layer in layers]
    areas = [LY._area(box) for box in boxes]
    active: list[int] = []
    partners: dict[int, list[int]] = defaultdict(list)
    for i in sorted(range(len(boxes)), key=lambda k: boxes[k][1]):
        box = boxes[i]
        if not areas[i]:
            continue
        active = [j for j in active if boxes[j][3] > box[1]]
        for j in active:
            if LY._overlap(box, boxes[j]) > 0.02 * min(areas[i], areas[j]):
                first, second = (j, i) if j < i else (i, j)
                partners[first].append(second)
        active.append(i)
    return [[layers[i].id, layers[j].id] for i in sorted(partners) for j in sorted(partners[i])]


class _TextMetrics:
    """Measure repeated glyphs and short lines once per font in this report."""

    def __init__(self, font):
        self.size = font.size
        self.getbbox = font.getbbox
        self._length = font.getlength
        self._short = lru_cache(maxsize=512)(font.getlength)

    def getlength(self, text: str) -> float:
        # Keep kerning and ligatures by measuring the entire string together.
        return self._short(text) if len(text) <= 64 else self._length(text)


def _overflow(layers: list[LetteringLayer], width: int) -> list[str]:
    """Use the export fonts and line breaks without drawing any masks or images."""
    style = LY.Style(width=width)
    fonts = {}
    metrics = {}
    overflow = []
    for layer in layers:
        if layer.kind == DialogueKind.sfx or not layer.text.strip():
            continue
        key = "caption" if layer.kind == DialogueKind.caption else "text"
        if key not in fonts:
            if key == "caption":
                fonts[key] = LY.load_font(style.bold_path or style.font_path, style.caption_size)
            else:
                fonts[key] = LY.load_font(style.font_path, style.font_size)
        size = layer.font_size or fonts[key].size
        if size < 1 or size > layer.box[3] - layer.box[1] - 6:
            overflow.append(layer.id)
            continue
        try:
            font = metrics.get((key, size))
            if font is None:
                font = LT.layer_font(layer, fonts, style)
                # Bound the number of live font variants even in a very long strip.
                if len(metrics) < 8:
                    font = metrics[key, size] = _TextMetrics(font)
            fits = LT.text_fits(layer, font, style)
        except (ValueError, OverflowError, OSError):
            # An oversized saved word or font must not hide problems on other layers.
            fits = False
        if not fits:
            overflow.append(layer.id)
    return overflow


def report(
    series: Series,
    episode: Episode,
    strip: Strip,
    faces: dict | None = None,
    slice_height: int = 1280,
    *,
    variant_id: str | None = None,
    image_sizes: dict | None = None,
) -> dict:
    _, face_boxes = detected_faces(
        episode, strip, image_sizes or {}, variant_id=variant_id, detections=faces
    )
    embedded = model_lettered_panels(episode, variant_id)
    layers = visible_layers(strip.lettering, embedded)
    missing = [
        {"panel_id": line.panel.id, "text": line.text}
        for line in missing_lines(series, episode, strip, variant_id)
    ]
    overlaps = _overlaps(layers)
    face_hits, order, outside = [], [], []
    for layer in layers:
        box = layer.box
        if face_boxes and layer.kind != DialogueKind.sfx:
            area = LY._area(box) or 1
            hit = _face_coverage(box, face_boxes)
            if hit / area > FACE_LIMIT:
                face_hits.append({"layer_id": layer.id, "ratio": round(hit / area, 3)})
        if box[0] < 0 or box[2] > strip.width or box[1] < 0 or box[3] > strip.height:
            outside.append(layer.id)
    by_panel: dict[str, list] = {}
    for layer in layers:
        if layer.kind in (DialogueKind.speech, DialogueKind.thought, DialogueKind.narration):
            by_panel.setdefault(layer.panel_id or "", []).append(layer)
    for group in by_panel.values():
        for a, b in zip(group, group[1:]):
            if (b.box[1] + b.box[3]) / 2 < a.box[1] - 4:  # next bubble entirely above the start
                order.append([a.id, b.id])
    cuts = SP.cut_points(strip.model_copy(update={"lettering": layers}), slice_height)
    cut = []
    for layer in layers:
        i = bisect_right(cuts, layer.box[1])
        if i < len(cuts) and cuts[i] < layer.box[3]:
            cut.append(layer.id)
    text_overflow = _overflow(layers, strip.width)
    problems = sum(map(len, (missing, face_hits, overlaps, order, outside, text_overflow, cut)))
    return {
        "panels": len(strip.panel_boxes),
        "layers": len(layers),
        "missing": missing,
        "face_hits": face_hits,
        "overlaps": overlaps,
        "order": order,
        "outside": outside,
        "text_overflow": text_overflow,
        "cut": cut,
        "problems": problems,
        "readable": problems == 0,
    }
