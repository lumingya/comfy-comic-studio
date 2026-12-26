"""Map source image detections through the same pixel crop used for composition."""

from __future__ import annotations

from ..imaging import crop_box
from ..models import Episode, Strip


def source_rect(size: tuple[int, int], ratio: float, crop: tuple | None) -> tuple[int, ...]:
    """Source pixels sampled by Pillow, including the automatic crop's vertical bias."""
    width, height = size
    if width <= 0 or height <= 0:
        raise ValueError("Invalid adopted image dimensions")
    if crop is None:
        left, top, right, bottom = crop_box(size, ratio)
    else:
        x0, y0, x1, y1 = crop
        if x1 <= x0 or y1 <= y0:
            raise ValueError("Image crop must have positive dimensions")
        left, top = round(x0 * width), round(y0 * height)
        right, bottom = round(x1 * width), round(y1 * height)
    left, top = min(width - 1, left), min(height - 1, top)
    return left, top, max(left + 1, right), max(top + 1, bottom)


def framed_faces(
    faces: list[dict],
    box: tuple,
    crop: tuple | None,
    size: tuple[int, int] | None,
    *,
    strict: bool = False,
) -> list[dict]:
    """Intersect first, then map to panel fractions. Never invent a square source image."""
    if not faces:
        return []
    if size is not None:
        width, height = size
        x0, y0, x1, y1 = map(round, box)
        left, top, right, bottom = source_rect(size, max(1, x1 - x0) / max(1, y1 - y0), crop)
        crop = left / width, top / height, right / width, bottom / height
    cx0, cy0, cx1, cy1 = crop or (0, 0, 1, 1)
    result = []
    for face in faces:
        x0, y0, x1, y1 = face["box"]
        if not (0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1):
            if strict:
                raise ValueError("Face boxes must be positive normalized rectangles")
            continue
        x0, x1 = max(x0, cx0), min(x1, cx1)
        y0, y1 = max(y0, cy0), min(y1, cy1)
        if x1 <= x0 or y1 <= y0:
            continue
        normalized = (
            (x0 - cx0) / (cx1 - cx0),
            (y0 - cy0) / (cy1 - cy0),
            (x1 - cx0) / (cx1 - cx0),
            (y1 - cy0) / (cy1 - cy0),
        )
        result.append({**face, "box": normalized})
    return result


def canvas_boxes(box: tuple, faces: list[dict], padding: float = 0) -> list[tuple]:
    x, y, x1, y1 = box
    width, height = x1 - x, y1 - y
    return [
        (
            x + face["box"][0] * width - padding,
            y + face["box"][1] * height - padding,
            x + face["box"][2] * width + padding,
            y + face["box"][3] * height + padding,
        )
        for face in faces
        if not face.get("estimated")
    ]


def detected_faces(
    episode: Episode,
    strip: Strip,
    image_sizes: dict,
    *,
    variant_id: str | None = None,
    detections: dict | None = None,
    padding: float = 0,
    strict: bool = False,
) -> tuple[dict, list]:
    """Both the interactive placer and the report see faces across panel boundaries."""
    by_panel, absolute = {}, []
    for panel_id, box in strip.panel_boxes.items():
        take = episode.adopted(panel_id, variant_id)
        if detections is not None:
            source = detections.get(panel_id, [])
        elif take is not None:
            source = [{"box": f.box, "character": f.character_id} for f in take.faces]
        else:
            continue
        if not source:
            continue
        size = image_sizes.get(panel_id)
        if size is None and take is not None and (take.width or 0) > 0 and (take.height or 0) > 0:
            size = take.width, take.height
        faces = framed_faces(source, box, strip.crops.get(panel_id), size, strict=strict)
        by_panel[panel_id] = faces
        absolute.extend(canvas_boxes(box, faces, padding))
    return by_panel, absolute
