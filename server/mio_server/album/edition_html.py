"""An offline page reader with independent, full-image lightbox targets."""

from __future__ import annotations

import secrets
from pathlib import Path

from PIL import Image

from . import media
from .edition import EditionPage
from .render import (
    AlbumOptions,
    Book,
    album_metadata,
    check_source_assets,
    escaped,
    reader_csp,
    runtime,
    runtime_css,
    write_spooled_document,
)

_STYLE = """
*{box-sizing:border-box}
body{margin:0;padding:0 0 96px;background:var(--desk);color:var(--ink)}
[data-cc-book]{margin:auto;max-width:var(--width)}
[data-cc-pages]{display:grid;gap:clamp(10px,2vw,28px)}
[data-cc-book]+[data-cc-book]{margin-top:clamp(18px,4vw,60px)}
/* Zoom targets use page percentages. A short page must not stretch to its taller neighbour. */
[data-cc-frame]{position:relative;align-self:start;margin:0;box-shadow:0 4px 20px #0001}
[data-mio-page]{display:block;width:100%;height:auto}
[data-mio-art]{position:absolute;display:block}
[data-mio-zoom]{position:absolute;inset:0;width:100%;height:100%;padding:0;border:0;
  background:transparent;cursor:zoom-in;appearance:none}
[data-mio-zoom]:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.cc-lightbox figcaption{white-space:pre-line;overflow-wrap:anywhere}
@media print{
  @page{margin:0}
  body{background:none;padding:0}
  [data-cc-book]{max-width:none;margin:0!important}
  body[data-mio-paged] [data-cc-pages],[data-cc-pages]{display:block!important}
  [data-cc-frame]{box-shadow:none;break-after:page;break-inside:avoid}
  [data-mio-art]{display:none}
}
"""


def _figure(
    sheet: EditionPage, token: str, book: Book, assets: dict, opts: AlbumOptions, *, zoom: bool
) -> str:
    width, height = sheet.image.size
    parts = [
        '<figure data-cc-frame tabindex="-1">',
        f'<img data-mio-page="{sheet.number}" alt="{escaped(book.title)} · 第 {sheet.number} 页" '
        f'width="{width}" height="{height}" loading="lazy" decoding="async" src="{token}">',
    ]
    for placement in sheet.frames:
        frame = book.frames[placement.index]
        key = assets.setdefault(frame.image, f"asset_{len(assets)}")
        left, top, right, bottom = placement.box
        box = (
            f"left:{100 * left / width:.6f}%;top:{100 * top / height:.6f}%;"
            f"width:{100 * (right - left) / width:.6f}%;height:{100 * (bottom - top) / height:.6f}%"
        )
        name = escaped(frame.name or f"第 {placement.index + 1} 幕")
        art = f'<img hidden loading="lazy" data-mio-asset="{key}" src="{frame.image}" alt="{name}">'
        if not zoom:
            # Individual files stay available for album interchange without invisible controls.
            parts.append(art)
            continue
        caption = "\n".join(
            filter(
                None,
                (
                    frame.caption if opts.show_captions else "",
                    frame.prompt if opts.show_prompts else "",
                ),
            )
        )
        parts.append(
            f'<span data-mio-art style="{box}">{art}'
            f'<button type="button" data-ag-view data-mio-zoom aria-label="放大 · {name}"></button>'
            f"<span hidden data-cc-caption>{escaped(caption)}</span></span>"
        )
    return "".join(parts) + "</figure>"


def _compress(spooled, tokens, stats, options, checkpoint):
    for token in tokens:
        checkpoint()
        _, file = spooled[token]
        with Image.open(file) as image:
            if stats.profile == "preview":
                data = media.preview(image, options.get("max_width", 1400))
                mime = "image/jpeg"
            else:
                data, mime = media.publish(image), "image/webp"
        stats.output_bytes += len(data) - file.stat().st_size
        stats.recompressed += 1
        file.write_bytes(data)
        spooled[token] = (mime, file)


def write_html(template, title, books, pages, path, folder, spooled, stats, options, checkpoint):
    """Spool printed pages and reuse the original frames for zoom and album interchange."""
    opts = AlbumOptions(
        show_captions=options.get("show_captions", True),
        show_prompts=options.get("show_prompts", False),
        include_source_data=options.get("include_source_data", False),
    ).for_template(template)
    nonce = secrets.token_hex(12)
    style = template.options
    zoom = "zoom" in template.edition.actions
    browse = "browse" in template.edition.actions
    assets, figures = {}, [[] for _ in books]
    for index, sheet in pages:
        token = "mio-spooled-" + secrets.token_hex(20)
        file = Path(folder) / token
        mime = "image/png"
        with sheet.image as image:
            figures[index].append(_figure(sheet, token, books[index], assets, opts, zoom=zoom))
            if stats.profile == "preview":
                file.write_bytes(media.preview(image, options.get("max_width", 1400)))
                mime = "image/jpeg"
            elif stats.profile == "publish":
                file.write_bytes(media.publish(image))
                mime = "image/webp"
                stats.recompressed += 1
            else:
                image.save(file, format="PNG")
        spooled[token] = mime, file
        stats.output_bytes += file.stat().st_size

    # Encode reader assets only after placement. A preview resize must never
    # change a near-square artwork's orientation, composition or hit targets.
    if options.get("image_profile") == "auto" and media.over_budget(stats):
        stats.profile = "publish"
        stats.auto_compressed = True
        _compress(spooled, spooled, stats, options, checkpoint)
    elif stats.profile in ("preview", "publish"):
        _compress(spooled, assets, stats, options, checkpoint)
    if stats.profile in ("preview", "publish"):
        for book in books:
            for frame in book.frames:
                checkpoint()
                with Image.open(spooled[frame.image][1]) as small:
                    frame.width, frame.height = small.size
    stats.over_budget = media.over_budget(stats)
    if opts.include_source_data:
        check_source_assets(books, spooled, checkpoint)
    body = "".join(
        f'<article data-cc-book aria-label="{escaped(book.title)}">'
        f"<div data-cc-pages>{''.join(group)}</div></article>"
        for book, group in zip(books, figures, strict=True)
    )
    document = (
        '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
        f'{reader_csp(nonce)}<meta name="viewport" content="width=device-width,initial-scale=1">'
        f"<title>{escaped(title)}</title><style>"
        f":root{{--desk:{style.background};--ink:{style.text};--accent:{style.accent};"
        f"--width:{style.width}px}}{runtime_css()}{_STYLE}</style></head>"
        f'<body data-layout="edition" data-mio-edition="{template.id}" '
        f'data-mio-zoom-enabled="{str(zoom).lower()}" '
        f'data-mio-browse-enabled="{str(browse).lower()}">{body}'
        f'<script nonce="{nonce}">{runtime()}</script>'
        f"{album_metadata(books, assets, set(assets.values()), opts)}</body></html>"
    )
    write_spooled_document(document, path, opts, spooled, checkpoint)
