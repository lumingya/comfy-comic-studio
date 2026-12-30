"""Render each frozen book with the same page plan in every publication format."""

from __future__ import annotations

import html
import io
import json
import tempfile
import zipfile
from pathlib import Path

from PIL import Image

from ..export_names import album_filename, download_filename
from ..pipeline.file_export import write_pdf
from . import media
from .build import Page, episode_book
from .edition import iter_edition_pages
from .edition_html import write_html
from .edition_orders import order_ids
from .templates import AlbumTemplate


def _artworks(book, spooled, checkpoint, *, archive=False):
    for frame in book.frames:
        checkpoint()
        mime, file = spooled[frame.image]
        data = file.read_bytes()
        width, height = frame.width, frame.height
        if archive:
            # The layout uses display dimensions. Source metadata keeps the stored size.
            with Image.open(io.BytesIO(data)) as image:
                if "exif" in image.info and image.getexif().get(274) in (5, 6, 7, 8):
                    width, height = height, width
        yield Page(
            data=data,
            mime=mime,
            name=frame.name,
            caption=frame.caption,
            prompt=frame.prompt,
            width=width,
            height=height,
            palette=frame.palette,
        )


def _write_zip(path, title, template, books, pages, stats):
    manifest = {
        "title": title,
        "template_id": template.id,
        "image_profile": stats.profile,
        "books": [{"title": book.title, "files": []} for book in books],
    }
    figures = []
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as archive:
        for index, sheet in pages:
            folder = f"images/{index + 1:02d}" if len(books) > 1 else "images"
            name = f"{folder}/{sheet.number:03d}.png"
            with sheet.image as image, archive.open(name, "w") as stream:
                image.save(stream, format="PNG")
            stats.output_bytes += archive.getinfo(name).file_size
            manifest["books"][index]["files"].append(
                {
                    "name": name,
                    "width": image.width,
                    "height": image.height,
                    "frames": [{"index": f.index, "box": list(f.box)} for f in sheet.frames],
                }
            )
            figures.append(
                f'<img loading="lazy" src="{name}" width="{image.width}" height="{image.height}" '
                f'alt="{html.escape(books[index].title)} · 第 {sheet.number} 页">'
            )
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        archive.writestr(
            "index.html",
            '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            f"<title>{html.escape(title)}</title><style>"
            f"body{{margin:0;background:{template.options.background}}}"
            f"img{{display:block;width:100%;max-width:{template.options.width}px;"
            "height:auto;margin:0 auto 1em}</style></head><body>"
            + "".join(figures)
            + "</body></html>",
        )


def write_edition(ctx, snapshot, path, checkpoint, progress):
    """The document, template, variant and per-episode orders belong to one job snapshot."""
    options = snapshot["options"]
    template = AlbumTemplate.model_validate(snapshot["template"])
    fmt = "html" if snapshot["kind"] == "album" else options.get("format", "zip")
    requested = options.get("image_profile", "auto")
    # Portable editions always preserve every page pixel. HTML compression
    # happens after placement to keep the geometry identical across profiles.
    profile = requested if fmt == "html" and requested != "auto" else "clean"
    stats = media.Stats(profile)
    with tempfile.TemporaryDirectory(prefix="mio-edition-") as folder:
        books, chapter_titles, spooled = [], [], {}
        for eid in options["episode_ids"]:
            checkpoint()
            ep = ctx.store.get_episode(eid)
            series = ctx.store.get_series(ep.series_id)
            book = episode_book(
                ctx,
                eid,
                variant_id=options.get("variant_id"),
                lettered=options.get("lettered", True),
                deduplicate_captions=options.get("deduplicate_captions", False),
                profile="archive" if profile == "archive" else "clean",
                stats=stats,
                checkpoint=checkpoint,
                mode="edition",
                spool_dir=folder,
                spooled=spooled,
            )
            # Keep the source composition untouched. Only the publication copy is reordered.
            frames = {p.id: f for p, f in zip(ep.ordered_panels(), book.frames, strict=True)}
            book.frames = [
                frames[pid] for pid in order_ids(ep, series, template) if frames[pid].image
            ]
            if not book.frames:
                continue
            books.append(book)
            single = ctx.store.episode_summaries(series.id, 0, 1)[1] <= 1 and series.title.strip()
            chapter_titles.append((series.title, book.story_title if single else book.title))
        if not books:
            raise ValueError("没有可导出的格，请先采用图片")
        title = options.get("title") or chapter_titles[0][0] or books[0].title
        total = sum(len(b.frames) for b in books)

        def pages():
            done = 0
            for i, book in enumerate(books):
                work, chapter = chapter_titles[i]
                for sheet in iter_edition_pages(
                    _artworks(book, spooled, checkpoint, archive=profile == "archive"),
                    template,
                    title=options.get("title") or work,
                    episode_title=chapter,
                    checkpoint=checkpoint,
                ):
                    yield i, sheet
                    done += len(sheet.frames)
                    progress(done, total)

        if fmt == "html":
            write_html(
                template, title, books, pages(), path, folder, spooled, stats, options, checkpoint
            )
            mime = "text/html"
        elif fmt == "pdf":
            write_pdf(
                (sheet.image for _, sheet in pages()),
                path,
                title=options.get("title", ""),
                checkpoint=checkpoint,
            )
            stats.output_bytes = Path(path).stat().st_size
            mime = "application/pdf"
        else:
            stats.output_bytes = 0
            _write_zip(path, title, template, books, pages(), stats)
            mime = "application/zip"
    filename = (
        album_filename(
            title, template.id, include_source_data=options.get("include_source_data", False)
        )
        if fmt == "html"
        else download_filename(title, f"_{template.id}.{fmt}")
    )
    return mime, filename, {"X-Mio-Export": stats.header()}
