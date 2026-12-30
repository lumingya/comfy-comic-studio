"""Adopted images of an episode and its composited strip (shared by exports and the album)."""

from __future__ import annotations

import io
import math

from PIL import Image, ImageDraw

from .. import imaging
from ..models import Episode, Series
from . import layout as LY
from . import lettering as LT
from . import strip as SP


def display_size(ctx, asset_id: str) -> tuple[int, int]:
    """Probe the display dimensions without decoding pixels or changing stored dimensions."""
    path = getattr(ctx.assets, "path", None)
    source = path(asset_id) if path else io.BytesIO(ctx.assets.read(asset_id))
    with Image.open(source) as image:
        # On a PNG without an EXIF header, getexif() would load the entire image.
        if "exif" in image.info and image.getexif().get(274) in (5, 6, 7, 8):
            return image.height, image.width
        return image.size


def panel_image(ctx, asset_id: str, strip) -> Image.Image:
    with Image.open(io.BytesIO(ctx.assets.read(asset_id))) as source:
        return imaging.display_rgb(source, SP.background_color(strip))


def adopted_images(ctx, ep: Episode, variant_id: str | None) -> tuple[dict, dict]:
    images, faces = {}, {}
    try:
        for panel in ep.ordered_panels():
            take = ep.adopted(panel.id, variant_id)
            if take is None:
                continue
            images[panel.id] = panel_image(ctx, take.asset_id, ep.strip)
            faces[panel.id] = [
                {"box": list(f.box), "character": f.character_id} for f in take.faces
            ]
    except BaseException:
        for image in images.values():
            image.close()
        raise
    return images, faces


def render_episode_strip(ctx, episode_id: str, variant_id: str | None = None):
    with ctx.store.lock:
        ep = ctx.store.get_episode(episode_id)
        series = ctx.store.get_series(ep.series_id)
    return render_snapshot(ctx, series, ep, variant_id)


def render_snapshot(
    ctx, series: Series, ep: Episode, variant_id: str | None = None, *, panel_images: bool = False
):
    """Render one immutable pair of documents, shared by exports and cached reader previews."""
    from .lettering_text import resolve_lettering
    from .story import variant_series

    series = variant_series(series, variant_id)
    images, faces = adopted_images(ctx, ep, variant_id)
    if not images:
        raise ValueError("还没有采用任何一格的图片")
    scaled = {}
    try:
        stale = not ep.strip.panel_boxes or bool(set(images) - set(ep.strip.panel_boxes))
        # Rendering preserves saved geometry; explicit layout is responsible for reflow.
        rendering = SP.for_layout(ep, variant_id)
        rendering.strip.manual = bool(ep.strip.panel_boxes)
        strip, scaled = ctx.registry.invoke(
            "layout", "strip.default", series, rendering, images, faces, relayout_lettering=stale
        )
        strip.manual = ep.strip.manual
        resolve_lettering(series, ep, strip, variant_id)
        strip.height = max(strip.height, ep.strip.height) if stale else ep.strip.height
        strip.height = SP.content_height(strip)
        # Panel images add lettering after cropping the unchanged artwork.
        painted = strip.model_copy(update={"lettering": []}) if panel_images else strip
        return series, ep, strip, SP.render(series, rendering, painted, scaled)
    finally:
        # An extension layout may reuse its input images.
        owned = {id(image): image for image in (*images.values(), *scaled.values())}
        for image in owned.values():
            image.close()


def panel_lettering(strip, panel_id):
    """A bridge belongs to its originating panel; unassigned layers follow their centre."""
    box = strip.panel_boxes[panel_id]
    for layer in strip.lettering:
        if layer.panel_id == panel_id or (
            layer.panel_id is None
            and box[0] <= (layer.box[0] + layer.box[2]) / 2 < box[2]
            and box[1] <= (layer.box[1] + layer.box[3]) / 2 < box[3]
        ):
            yield layer


def panel_crop_box(strip, panel_id, *, include_rendered_bounds=False, bounds_for=None):
    """Return the saved panel crop, optionally expanded for standalone rendered lettering."""
    x0, y0, x1, y1 = (round(value) for value in strip.panel_boxes[panel_id])
    style = LY.Style(width=strip.width)
    if not include_rendered_bounds:
        for layer in panel_lettering(strip, panel_id):
            bounds = layer.box
            if layer.kind == "sfx":
                bounds = LT.sfx_box(
                    layer.text,
                    style.bold_path or style.font_path,
                    layer.font_size or style.font_size + 16,
                    layer.style or LT.preset_style(),
                    ((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2),
                    layer.vertical,
                )
            x0, y0 = min(x0, math.floor(bounds[0])), min(y0, math.floor(bounds[1]))
            x1, y1 = max(x1, math.ceil(bounds[2]) + 1), max(y1, math.ceil(bounds[3]) + 1)
            if layer.tail_to:
                x, y = layer.tail_to
                x0, y0 = min(x0, math.floor(x)), min(y0, math.floor(y))
                x1, y1 = max(x1, math.ceil(x) + 1), max(y1, math.ceil(y) + 1)
        return x0, y0, x1, y1
    fonts = None
    for layer in panel_lettering(strip, panel_id):
        if bounds_for:
            bounds = bounds_for(layer)
        else:
            fonts = fonts or SP._fonts(style)
            bounds, _ = LT.layer_bounds(layer, fonts, style)
        # Pillow text can overhang the nominal line box (especially large glyphs and
        # fractional origins). Keep the standalone crop conservative without rendering
        # a full-strip probe just to discover the actual ink bounds.
        margin = max(8.0, float(layer.font_size or style.font_size))
        bounds = (
            bounds[0] - margin,
            bounds[1] - margin,
            bounds[2] + margin,
            bounds[3] + margin,
        )
        x0, y0 = min(x0, math.floor(bounds[0])), min(y0, math.floor(bounds[1]))
        x1, y1 = max(x1, math.ceil(bounds[2]) + 1), max(y1, math.ceil(bounds[3]) + 1)
        if layer.tail_to:
            x, y = layer.tail_to
            x0, y0 = min(x0, math.floor(x)), min(y0, math.floor(y))
            x1, y1 = max(x1, math.ceil(x) + 1), max(y1, math.ceil(y) + 1)
    return x0, y0, x1, y1


def panel_crops(ep: Episode, strip, full, variant_id: str | None = None):
    """Render complete owned lettering over artwork from an unlettered strip snapshot.

    Extended areas use the strip background, never neighboring artwork, titles or fragments.
    Full-strip rendering keeps its original continuous composition.
    """
    style = LY.Style(width=strip.width)
    fonts = SP._fonts(style)
    background = SP.background_color(strip)
    for panel in ep.ordered_panels():
        box = strip.panel_boxes.get(panel.id)
        if box is not None and ep.adopted(panel.id, variant_id) is not None:
            box = tuple(round(value) for value in box)
            x0, y0, x1, y1 = panel_crop_box(strip, panel.id)
            image = Image.new("RGB", (x1 - x0, y1 - y0), background)
            with full.crop(box) as artwork:
                image.paste(artwork, (box[0] - x0, box[1] - y0))
            draw = ImageDraw.Draw(image)
            for layer in panel_lettering(strip, panel.id):
                shifted = layer.model_copy(
                    update={
                        "box": tuple(
                            value - offset
                            for value, offset in zip(layer.box, (x0, y0, x0, y0), strict=True)
                        ),
                        "tail_to": (layer.tail_to[0] - x0, layer.tail_to[1] - y0)
                        if layer.tail_to
                        else None,
                    }
                )
                LT.draw_layer(image, draw, shifted, fonts, style, origin=(x0, y0))
            yield panel.id, image
