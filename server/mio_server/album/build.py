"""Episodes → books: complete saved canvas bands, or original adopted images.

Saved geometry/lettering uses full-width bands in visual order. Without a saved composition,
or with ``lettered=False``, original adopted images are never automatically ratio-cropped.
The internal panel modes produce standalone artwork. Editions also retain manual
lettering in the gutters and typeset dialogue on artwork without a saved canvas.
"""

from __future__ import annotations

import base64
import io
import secrets
from collections import Counter
from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import Path

from PIL import Image

from ..album_interchange import MAX_IMAGE_PIXELS
from ..models import DialogueKind, Episode, Series
from ..pipeline import episode_strip as ES
from ..pipeline import variables as V
from ..pipeline.compiler import compile_panel
from ..pipeline.lettering_text import lettering_key, model_lettered
from ..pipeline.story import variant_series
from . import media as M
from .render import Book, Frame


def data_url(im: Image.Image, max_width: int, quality: int = 86) -> str:
    data = M.preview(im, max_width, quality)
    return f"data:{M.mime_of(data)};base64," + base64.b64encode(data).decode("ascii")


@dataclass
class Page:
    """One bounded canvas band or original image and its interchange metadata."""

    data: bytes
    mime: str
    name: str
    caption: str
    prompt: str
    width: int
    height: int
    palette: list[str]
    source_region: tuple[int, int, int, int] | None = None
    composition: dict | None = None
    source_caption: str | None = None
    embedded_lettering: bool = False
    caption_without_lettering: str | None = None
    caption_with_local_text: str | None = None


def palette(im: Image.Image, n: int = 3) -> list[str]:
    """Dominant colours (most frequent first) for the templates' palette swatches."""
    if im.has_transparency_data:
        rgba = im if im.mode == "RGBA" else im.convert("RGBA")
        sample = rgba.resize((48, 48))
        small = Image.new("RGB", sample.size, "white")
        small.paste(sample, mask=sample)
    else:
        small = im.resize((48, 48)).convert("RGB")
    quant = small.quantize(colors=n, method=Image.Quantize.MEDIANCUT)
    pal = quant.getpalette() or []
    counts = sorted(quant.getcolors() or [], reverse=True)
    return ["#%02x%02x%02x" % tuple(pal[i * 3 : i * 3 + 3]) for _, i in counts[:n]]


def display_name(series: Series, values: dict[str, str] | None = None) -> str:
    """主演 (the templates' ``{{characterName}}``, legacy ``resolveCharacterNames``): the preset's
    角色展示名, else the characters of the bible, else the character prompt name."""
    values = values if values is not None else V.series_table(series)
    shown = V.display(str(series.variables.get("character_display_name") or ""), values).strip()
    if shown:
        return shown
    cast = "、".join(c.name for c in series.bible.characters if c.name.strip())
    return cast or V.display(str(series.variables.get("character") or ""), values).strip()


def caption(series: Series, panel, embedded_strip=None, *, take=None) -> str:
    """Dialogue not already visible in this panel's image, when a composition is supplied.

    Match whole normalized lines only. SFX and another panel's text cannot consume a dialogue
    line. Standalone panel images preserve owned lettering beyond the artwork's edge.
    Omit both the take and strip to collect the full dialogue for editable source data.
    """
    if model_lettered(take):
        # Imported bands may include a separate local subtitle alongside model lettering.
        remaining = take.parameter_snapshot.get("album_caption")
        return remaining if isinstance(remaining, str) else ""
    names = {c.id: c.name for c in series.bible.characters}
    values = V.table(series, panel)

    embedded = Counter()
    box = (
        ES.panel_crop_box(embedded_strip, panel.id)
        if embedded_strip and panel.id in embedded_strip.panel_boxes
        else None
    )
    if box:
        for layer in embedded_strip.lettering:
            if layer.panel_id != panel.id or layer.kind == "sfx":
                continue
            if not (
                box[0] <= layer.box[0] < layer.box[2] <= box[2]
                and box[1] <= layer.box[1] < layer.box[3] <= box[3]
            ):
                continue
            # The compositor paints layer.text literally; do not expand variables it did not draw.
            embedded[lettering_key(layer.text)] += 1
    lines = []
    for d in panel.dialogues:
        if d.kind == DialogueKind.sfx:
            continue
        who = names.get(d.speaker_id or "", "")
        text = V.display(d.text, values)
        key = lettering_key(text)
        if key and embedded[key]:
            embedded[key] -= 1
            continue
        if d.kind in (DialogueKind.narration, DialogueKind.caption) or not who:
            lines.append(text)
        else:
            lines.append(f"{who}：{text}")
    return "　".join(lines)


def _source_caption(series, panel, current):
    source = panel.album_source
    return source.caption if source and current == source.mapped_caption else current


@dataclass
class _Captions:
    """Keep displayable dialogue separate from the source, which can include model text.

    For unplaced, None means no dialogue was embedded and "" means every line was embedded.
    The current display choice must not change what a later import knows about the image.
    """

    available: str
    source: str
    unplaced: str | None = None

    def display(self, deduplicate: bool) -> str:
        return self.unplaced if deduplicate and self.unplaced is not None else self.available

    @property
    def with_local_text(self) -> str | None:
        if self.unplaced is not None and self.available and self.available != self.unplaced:
            return self.available
        return None

    @classmethod
    def band(cls, parts: list[_Captions]) -> _Captions:
        return cls(
            "　".join(p.available for p in parts if p.available),
            "　".join(p.source for p in parts if p.source),
            "　".join(filter(None, (p.display(True) for p in parts)))
            if any(p.unplaced is not None for p in parts)
            else None,
        )


def page_captions(series, panel, take, strip, *, include_source=True) -> _Captions:
    """Resolve both subtitle choices once per panel for reading and export."""
    model = model_lettered(take)
    # Reading need not expand hidden dialogue unless it can restore a local caption.
    full = caption(series, panel) if include_source or not model else None
    source = _source_caption(series, panel, full) if include_source else ""
    if model:
        remaining = caption(series, panel, take=take)
        # Imported artwork is marked as model-lettered to avoid typesetting it twice.
        # Only the original, unchanged frame may restore its explicit local caption.
        imported = panel.album_source
        local = take.parameter_snapshot.get("album_caption_with_local_text")
        if (
            imported
            and isinstance(local, str)
            and imported.mapped_asset_id == take.asset_id
            and imported.caption_without_model_text == remaining
        ):
            if full is None:
                full = caption(series, panel)
            if imported.mapped_caption == full:
                return _Captions(local, source, remaining)
        return _Captions(remaining, source, remaining)
    if strip and strip.lettering:
        remaining = caption(series, panel, strip)
        if remaining != full:
            return _Captions(full, source, remaining)
    return _Captions(full, source)


def _positive(series, episode, panel, take=None):
    """Keep the published artwork's own prompt, including an intentionally blank one."""
    if take is not None:
        prompt = take.parameter_snapshot.get("prompt")
        if isinstance(prompt, str):
            return prompt
        if take.cloud_request is not None:
            return take.cloud_request.requested.prompt
    source = panel.album_source
    if source and panel.overrides.raw_prompt == source.mapped_prompt:
        return source.prompt
    if model_lettered(take):
        # Never rebuild a missing model prompt from lines written after the image was made.
        return ""
    # Imported artwork and placeholders may have no generation record.
    return compile_panel(series, episode, panel, dialect="tags", seed=0).positive


def _frame_name(panel, fallback):
    source = panel.album_source
    if source:
        return source.name if panel.description == source.mapped_description else panel.description
    return fallback


def _edition_layout(ctx, ep, variant_id, checkpoint):
    """Prepare local typesetting on a copy at the adopted artwork's aspect ratio."""
    local = []
    for panel in ep.panels:
        take = ep.adopted(panel.id, variant_id)
        if take and not model_lettered(take) and (panel.dialogues or panel.location_id):
            local.append((panel.id, take))
    if not local:
        return None
    layout = ep.model_copy(deep=True)
    panels = {panel.id: panel for panel in layout.panels}
    sizes = {}
    for pid, take in local:
        checkpoint()
        if take.asset_id not in sizes:
            sizes[take.asset_id] = ES.display_size(ctx, take.asset_id)
        width, height = sizes[take.asset_id]
        if 0.1 <= width / height <= 10:
            panels[pid].aspect_ratio = f"{width}:{height}"
            layout.strip.crops[pid] = (0, 0, 1, 1)
    return layout


def _assign_edition_layers(snapshot):
    """Give each detached caption one owner on the temporary canvas, even in a gutter."""
    strip = snapshot.strip
    boxes = {p.id: strip.panel_boxes[p.id] for p in snapshot.panels}
    for layer in strip.lettering:
        if layer.panel_id in boxes or not boxes:
            continue
        x = (layer.box[0] + layer.box[2]) / 2
        y = (layer.box[1] + layer.box[3]) / 2

        def distance(pid):
            left, top, right, bottom = boxes[pid]
            return max(left - x, 0, x - right) ** 2 + max(top - y, 0, y - bottom) ** 2

        layer.panel_id = min(boxes, key=distance)


def episode_pages(
    ctx,
    episode_id: str,
    *,
    variant_id: str | None = None,
    lettered: bool = True,
    deduplicate_captions: bool = False,
    profile: str = "preview",
    max_width: int = 1400,
    stats: M.Stats | None = None,
    checkpoint=lambda: None,
    mode: str = "auto",
) -> tuple[Episode, Series, list[Page | None]]:
    """Encode a saved canvas partition, or original panels (None for missing originals)."""
    ep: Episode = ctx.store.get_episode(episode_id)
    series: Series = variant_series(ctx.store.get_series(ep.series_id), variant_id)
    pages = list(
        iter_episode_pages(
            ctx,
            series,
            ep,
            variant_id=variant_id,
            lettered=lettered,
            deduplicate_captions=deduplicate_captions,
            profile=profile,
            max_width=max_width,
            stats=stats,
            checkpoint=checkpoint,
            mode=mode,
        )
    )
    return ep, series, pages


def iter_episode_pages(
    ctx,
    series,
    ep,
    *,
    variant_id=None,
    lettered=True,
    deduplicate_captions=False,
    profile="preview",
    max_width=1400,
    stats=None,
    checkpoint=lambda: None,
    mode="auto",
):
    """Encode one band/original at a time; callers control encoded result retention."""
    from ..pipeline.export_composition import band_regions, has_composition, metadata
    from ..pipeline.regions import prepare_snapshot

    stats = stats if stats is not None else M.Stats(profile)
    series = variant_series(series, variant_id)
    present = any(ep.adopted(p.id, variant_id) for p in ep.panels)
    composed = has_composition(ep)
    saved = lettered and mode not in ("panels", "edition") and composed
    layout = ep if saved or (mode in ("panels", "edition") and lettered and present) else None
    if mode == "edition" and layout is not None and not composed:
        layout = _edition_layout(ctx, ep, variant_id, checkpoint)
    prepared = (
        prepare_snapshot(ctx, series, layout, variant_id, checkpoint=checkpoint)
        if layout is not None
        else nullcontext(None)
    )
    with prepared as snapshot:
        if saved:
            panels = ep.ordered_panels()
            remaining = {p.id for p in panels}
            for i, box in enumerate(band_regions(snapshot), start=1):
                checkpoint()
                parts, prompts, included = [], [], []
                for panel in panels:
                    if panel.id not in remaining:
                        continue
                    bounds = snapshot.strip.panel_boxes.get(panel.id)
                    anchor = (bounds[1] + bounds[3]) / 2 if bounds else 0
                    anchor = max(0, min(snapshot.strip.height - 1, anchor))
                    if box[1] <= anchor < box[3]:
                        remaining.remove(panel.id)
                        included.append(panel)
                        take = ep.adopted(panel.id, variant_id)
                        parts.append(page_captions(series, panel, take, snapshot.strip))
                        prompts.append(_positive(series, ep, panel, take))
                captions = _Captions.band(parts)
                with snapshot.render_region(box) as im:
                    data, mime = M.process(
                        profile, original=None, image=im, stats=stats, max_width=max_width
                    )
                    with Image.open(io.BytesIO(data)) as encoded:
                        width, height = encoded.size
                    name = f"画布第 {i} 段"
                    if len(included) == 1:
                        panel = included[0]
                        source = panel.album_source
                        if source and source.source_region == list(box):
                            name = _frame_name(panel, name)
                    yield Page(
                        data=data,
                        mime=mime,
                        name=name,
                        caption=captions.display(deduplicate_captions),
                        prompt="\n".join(prompts),
                        width=width,
                        height=height,
                        palette=palette(im),
                        source_region=box,
                        composition=metadata(snapshot),
                        source_caption=captions.source,
                        embedded_lettering=captions.unplaced is not None,
                        caption_without_lettering=captions.unplaced,
                        caption_with_local_text=captions.with_local_text,
                    )
            return
        lettered_panels = set()
        if mode == "edition" and snapshot:
            _assign_edition_layers(snapshot)
            # Imported editions have only the flattened artwork. Preserve its lettering
            # just as we do for dialogue that was drawn in the original model output.
            lettered_panels = {layer.panel_id for layer in snapshot.strip.lettering}
        for i, panel in enumerate(ep.ordered_panels(), start=1):
            checkpoint()
            take = ep.adopted(panel.id, variant_id)
            if take is None:
                yield None
                continue
            render = snapshot is not None and (
                mode != "edition" or composed or panel.id in lettered_panels
            )
            original = None if render else ctx.assets.read(take.asset_id)
            if render and mode == "edition":
                left, top, right, bottom = ES.panel_crop_box(
                    snapshot.strip, panel.id, include_rendered_bounds=True
                )
                if (right - left) * (bottom - top) > MAX_IMAGE_PIXELS:
                    raise ValueError("文字与画面之间的留白超出整页导出尺寸，请调整画布上的文字位置")
                image = snapshot.render_panel_with_lettering(panel.id)
            elif render:
                image = snapshot.render_panel(panel.id)
            else:
                image = Image.open(io.BytesIO(original))
            with image as im:
                data, mime = M.process(
                    profile, original=original, image=im, stats=stats, max_width=max_width
                )
                with Image.open(io.BytesIO(data)) as encoded:
                    width, height = encoded.size
                prompt = _positive(series, ep, panel, take)
                captions = page_captions(series, panel, take, snapshot.strip if snapshot else None)
                page = Page(
                    data=data,
                    mime=mime,
                    name=_frame_name(panel, f"第 {i} 格"),
                    caption=captions.display(deduplicate_captions),
                    prompt=prompt,
                    width=width,
                    height=height,
                    palette=palette(im),
                    source_caption=captions.source,
                    embedded_lettering=captions.unplaced is not None or panel.id in lettered_panels,
                    caption_without_lettering=captions.unplaced,
                    caption_with_local_text=captions.with_local_text,
                )
            yield page


def episode_book(
    ctx,
    episode_id: str,
    *,
    variant_id: str | None = None,
    lettered: bool = True,
    deduplicate_captions: bool = False,
    max_width: int = 1400,
    profile: str = "preview",
    stats: M.Stats | None = None,
    checkpoint=lambda: None,
    mode: str = "auto",
    spool_dir=None,
    spooled=None,
) -> Book:
    ep = ctx.store.get_episode(episode_id)
    series = variant_series(ctx.store.get_series(ep.series_id), variant_id)
    pages = iter_episode_pages(
        ctx,
        series,
        ep,
        variant_id=variant_id,
        lettered=lettered,
        deduplicate_captions=deduplicate_captions,
        profile=profile,
        max_width=max_width,
        stats=stats,
        checkpoint=checkpoint,
        mode=mode,
    )
    frames = []
    composition = None
    for i, page in enumerate(pages, start=1):
        if page is None:
            panel = ep.ordered_panels()[i - 1]
            prompt = _positive(series, ep, panel)
            full_caption = caption(series, panel)
            frames.append(
                Frame(
                    image="",
                    name=_frame_name(panel, f"第 {i} 格"),
                    caption=full_caption,
                    source_caption=_source_caption(series, panel, full_caption),
                    prompt=prompt,
                )
            )
            continue
        if spool_dir is not None:
            token = "mio-spooled-" + secrets.token_hex(20)
            file = Path(spool_dir) / token
            file.write_bytes(page.data)
            spooled[token] = (page.mime, file)
            image = token
        else:
            image = f"data:{page.mime};base64," + base64.b64encode(page.data).decode("ascii")
        composition = page.composition or composition
        frames.append(
            Frame(
                image=image,
                name=page.name,
                caption=page.caption,
                prompt=page.prompt,
                width=page.width,
                height=page.height,
                palette=page.palette,
                source_region=page.source_region,
                source_caption=page.source_caption,
                embedded_lettering=page.embedded_lettering,
                caption_without_lettering=page.caption_without_lettering,
                caption_with_local_text=page.caption_with_local_text,
            )
        )
    # Text outside the panels uses the album's variables too: a synopsis written in the workshop
    # says {style} / {character_display_name} just like the prompts do (unknown names stay).
    values = V.series_table(series)
    episode_title = V.display(ep.title, values).strip() or f"第 {ep.order + 1} 话"
    _, count = ctx.store.episode_summaries(series.id, 0, 1)
    # Legacy books: the cover shows the album's own name and 「CHAPTER 01 / …」 the story's; an
    # album of several episodes names each book after its episode.
    single = count <= 1 and bool(series.title.strip())
    book = Book(
        title=series.title if single else episode_title,
        frames=frames,
        synopsis=V.display(ep.synopsis, values),
        character_name=display_name(series, values),
        story_title=episode_title if single else series.title,
        composition=composition,
    )
    source = ep.album_source
    if source:
        if series.title == source.mapped_series_title:
            book.title = source.title
        if ep.title == source.mapped_episode_title:
            book.story_title = source.story_title
        if ep.synopsis == source.mapped_synopsis:
            book.synopsis = source.synopsis
        if not book.character_name:
            book.character_name = source.character_name
    return book
