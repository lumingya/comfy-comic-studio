"""Readability report for a laid-out strip (ROADMAP §5: bubbles never cover faces, readable).

Checks, all geometric and cheap enough to run after every layout:

* ``missing``      – dialogue lines without a lettering layer;
* ``face_hits``    – bubbles covering more than 5 % of their area with a detected face;
* ``overlaps``     – pairs of lettering layers that overlap each other;
* ``order``        – consecutive bubbles of a panel that read backwards (next one clearly above);
* ``outside``      – layers leaving the strip;
* ``cut``          – layers a slice boundary would cut through.
"""

from __future__ import annotations

from ..models import DialogueKind, Episode, Series, Strip
from . import layout as LY
from . import strip as SP
from . import variables as V
from .face_geometry import detected_faces
from .lettering_text import model_lettered_panels, visible_layers

FACE_LIMIT = 0.05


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
    placed = {}
    for layer in layers:
        # Saved lettering is painted literally; only source dialogue uses variables.
        placed.setdefault((layer.panel_id, layer.text), 0)
        placed[(layer.panel_id, layer.text)] += 1
    missing = []
    for panel in episode.ordered_panels():
        if panel.id not in strip.panel_boxes or panel.id in embedded:
            continue
        values = V.table(series, panel)
        for d in panel.dialogues:
            text = V.display(d.text, values)
            if not text.strip():
                continue
            key = (panel.id, text)
            if placed.get(key, 0) > 0:
                placed[key] -= 1
            else:
                missing.append({"panel_id": panel.id, "text": text})
    face_hits, overlaps, order, outside = [], [], [], []
    for i, layer in enumerate(layers):
        box = layer.box
        area = LY._area(box) or 1
        if face_boxes and layer.kind != DialogueKind.sfx:
            hit = _face_coverage(box, face_boxes)
            if hit / area > FACE_LIMIT:
                face_hits.append({"layer_id": layer.id, "ratio": round(hit / area, 3)})
        for other in layers[i + 1 :]:
            if LY._overlap(box, other.box) > 0.02 * min(area, LY._area(other.box) or 1):
                overlaps.append([layer.id, other.id])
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
    cut = [l.id for l in layers if any(l.box[1] < y < l.box[3] for y in cuts)]
    problems = len(missing) + len(face_hits) + len(overlaps) + len(order) + len(outside) + len(cut)
    return {
        "panels": len(strip.panel_boxes),
        "layers": len(layers),
        "missing": missing,
        "face_hits": face_hits,
        "overlaps": overlaps,
        "order": order,
        "outside": outside,
        "cut": cut,
        "problems": problems,
        "readable": problems == 0,
    }
