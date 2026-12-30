"""File-backed strip exporters. Encoded pages are consumed and released one at a time."""

from __future__ import annotations

import base64
import html
import json
import math
import struct
import tempfile
import zipfile
import zlib
from pathlib import Path

from PIL import Image, ImageChops, ImageOps

from . import export as X
from .strip import cut_points


def _noop(*args):
    pass


def plan_slices(strip, preset_id):
    p = X.preset(preset_id)
    width = p.width or strip.width
    scale = width / strip.width
    total = max(1, round(strip.height * scale))
    limit = p.max_height or 4096
    cuts = [round(y * scale) for y in cut_points(strip, max(1, int(limit / scale)))]
    ys = [0] + [y for y in cuts if 0 < y < total] + [total]
    ranges = []
    for a, b in zip(ys, ys[1:]):
        while b - a > limit:
            ranges.append((a, a + limit))
            a += limit
        if b > a:
            ranges.append((a, b))
    return width, total, ranges


def render_slice(snapshot, width, top, bottom):
    """Resize on the whole-image sampling grid, including the Lanczos support halo."""
    sw, sh = snapshot.strip.width, snapshot.strip.height
    total = max(1, round(sh * width / sw))
    if width == sw:
        return snapshot.render_region((0, top, sw, bottom))
    ratio = sh / total
    halo = math.ceil(3 * max(1, ratio)) + 1
    a, b = max(0, math.floor(top * ratio) - halo), min(sh, math.ceil(bottom * ratio) + halo)
    with snapshot.render_region((0, a, sw, b)) as source:
        return source.resize(
            (width, bottom - top),
            Image.Resampling.LANCZOS,
            box=(0, top * ratio - a, sw, bottom * ratio - a),
        )


def _png_rows(rgb, *, predict):
    """Use PNG None or Up. Each band starts with a plain row, independent of its neighbours."""
    stride = rgb.width * 3
    if predict:
        with ImageChops.offset(rgb, 0, 1) as previous:
            previous.paste((0, 0, 0), (0, 0, rgb.width, 1))
            with ImageChops.subtract_modulo(rgb, previous) as delta:
                pixels = delta.tobytes()
    else:
        pixels = rgb.tobytes()
    marker = b"\x02" if predict else b"\0"
    return b"".join(
        (marker if start else b"\0") + pixels[start : start + stride]
        for start in range(0, len(pixels), stride)
    )


def _use_prediction(image, *, png=False):
    # Plain deflate can win for flat colours, halftones and noisy monochrome art.
    # Sample short runs of whole rows in the top, middle and bottom thirds.
    if image.width * image.height < 65536:
        return False
    raw = filtered = 0
    for part in (1, 3, 5):
        mid = image.height * part // 6
        top, bottom = max(0, mid - 3), min(image.height, mid + 3)
        with image.crop((0, top, image.width, bottom)) as sample, sample.convert("RGB") as rgb:
            plain = _png_rows(rgb, predict=False) if png else rgb.tobytes()
            raw += len(zlib.compress(plain))
            filtered += len(zlib.compress(_png_rows(rgb, predict=True), 4))
    # PNG can switch filters on the next tile. PDF commits the entire page.
    return filtered < (0.97 if png else 0.9) * raw


def _pdf_rgb(image):
    """Flatten onto paper, keeping lossless exports bounded to one band."""
    if not image.has_transparency_data:
        return image.convert("RGB")
    if image.mode != "RGBA":
        image = image.convert("RGBA")
    paper = Image.new("RGB", image.size, "white")
    paper.paste(image, mask=image)
    return paper


def _write_pdf_rgb(image, encoded, checkpoint):
    predict = _use_prediction(image)
    encoder = zlib.compressobj(4 if predict else zlib.Z_DEFAULT_COMPRESSION)
    for top in range(0, image.height, 64):
        checkpoint()
        with image.crop((0, top, image.width, min(image.height, top + 64))) as band:
            with _pdf_rgb(band) as rgb:
                data = _png_rows(rgb, predict=True) if predict else rgb.tobytes()
                encoded.write(encoder.compress(data))
    encoded.write(encoder.flush())
    if not predict:
        return "/FlateDecode"
    return (
        "/FlateDecode /DecodeParms << /Predictor 15 /Colors 3 "
        f"/BitsPerComponent 8 /Columns {image.width} >>"
    )


def write_pdf(
    images, path, *, title="", quality=90, dpi=96, lossless=True, checkpoint=_noop, progress=_noop
):
    """Consume pages, closing each after writing a file-backed image stream.

    Only PDF object offsets and page IDs accumulate; no decoded image list is retained.
    The caller owns failure cleanup if ``path`` is an already-open stream.
    """
    owned = not hasattr(path, "write")
    stream = open(path, "wb") if owned else path
    images = iter(images)
    offsets, pages = {1: 0, 2: 0}, []

    def obj(number, data):
        offsets[number] = stream.tell()
        stream.write(f"{number} 0 obj\n".encode() + data + b"\nendobj\n")

    try:
        stream.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        for index, image in enumerate(images):
            try:
                checkpoint()
                # Archive pages can still carry their original camera orientation.
                ImageOps.exif_transpose(image, in_place=True)
                page, content, picture = 3 + index * 3, 4 + index * 3, 5 + index * 3
                w, h = image.width * 72 / dpi, image.height * 72 / dpi
                with tempfile.TemporaryFile() as encoded:
                    if lossless:
                        filter_ = _write_pdf_rgb(image, encoded, checkpoint)
                    else:
                        filter_ = "/DCTDecode"
                        with _pdf_rgb(image) as rgb:
                            rgb.save(encoded, "JPEG", quality=quality)
                    size = encoded.tell()
                    encoded.seek(0)
                    offsets[picture] = stream.tell()
                    stream.write(
                        (
                            f"{picture} 0 obj\n<< /Type /XObject /Subtype /Image /Width {image.width} "
                            f"/Height {image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 "
                            f"/Filter {filter_} /Length {size} >>\nstream\n"
                        ).encode()
                    )
                    while chunk := encoded.read(65536):
                        checkpoint()
                        stream.write(chunk)
                    stream.write(b"\nendstream\nendobj\n")
                operators = f"q {w:.6f} 0 0 {h:.6f} 0 0 cm /Im0 Do Q\n".encode()
                obj(
                    content,
                    f"<< /Length {len(operators)} >>\nstream\n".encode() + operators + b"endstream",
                )
                obj(
                    page,
                    (
                        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w:.6f} {h:.6f}] "
                        f"/Resources << /XObject << /Im0 {picture} 0 R >> >> "
                        f"/Contents {content} 0 R >>"
                    ).encode(),
                )
                pages.append(page)
                checkpoint()
                progress(index + 1)
            finally:
                image.close()
        if not pages:
            raise ValueError("没有可导出的画面")
        obj(
            2,
            (
                f"<< /Type /Pages /Count {len(pages)} /Kids ["
                + " ".join(f"{n} 0 R" for n in pages)
                + "] >>"
            ).encode(),
        )
        obj(1, b"<< /Type /Catalog /Pages 2 0 R >>")
        info = ""
        if title.strip():
            # PDF 1.4 Unicode text strings use UTF-16BE with a byte order mark.
            number = len(offsets) + 1
            obj(number, f"<< /Title <FEFF{title.encode('utf-16-be').hex()}> >>".encode())
            info = f" /Info {number} 0 R"
        start = stream.tell()
        stream.write(f"xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n".encode())
        for n in range(1, len(offsets) + 1):
            stream.write(f"{offsets[n]:010d} 00000 n \n".encode())
        stream.write(
            (
                f"trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R{info} >>\n"
                f"startxref\n{start}\n%%EOF\n"
            ).encode()
        )
    finally:
        if owned:
            stream.close()
        if hasattr(images, "close"):
            images.close()


def write_png(snapshot, path, *, width=0, checkpoint=_noop, progress=_noop):
    width = width or snapshot.strip.width
    height = max(1, round(snapshot.strip.height * width / snapshot.strip.width))

    def chunk(stream, kind, data):
        stream.write(
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
        )

    with open(path, "wb") as stream:
        stream.write(b"\x89PNG\r\n\x1a\n")
        chunk(stream, b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        encoder = None
        for top in range(0, height, 512):
            checkpoint()
            with render_slice(snapshot, width, top, min(height, top + 512)) as image:
                predict = _use_prediction(image, png=True)
                if encoder is None:
                    # PNG uses one continuous deflate stream, even across IDAT chunks.
                    encoder = zlib.compressobj(4 if predict else zlib.Z_DEFAULT_COMPRESSION)
                for row in range(0, image.height, 128):
                    checkpoint()
                    with image.crop((0, row, width, min(row + 128, image.height))) as band:
                        data = encoder.compress(_png_rows(band, predict=predict))
                    if data:
                        chunk(stream, b"IDAT", data)
            progress(min(height, top + 512), height)
        checkpoint()
        chunk(stream, b"IDAT", encoder.flush())
        chunk(stream, b"IEND", b"")


def write_export(
    snapshot,
    fmt,
    preset_id,
    path,
    *,
    title="episode",
    subtitle="",
    quality=None,
    checkpoint=_noop,
    progress=_noop,
):
    """Write one completed artifact; remove partial output on cancellation or failure.

    ``long`` PNG is streamed. JPEG has a fixed 32 megapixel canvas limit and the JPEG
    dimension limit; choose PNG or slices above it. Extension exporters retain their own
    contract and are selected by the caller, never silently replaced here.
    """
    path = Path(path)
    try:
        checkpoint()
        if fmt == "long":
            if quality:
                if max(snapshot.strip.width, snapshot.strip.height) > 65500 or (
                    snapshot.strip.width * snapshot.strip.height > 32_000_000
                ):
                    raise ValueError("长图超过 JPEG 容量，请选择 PNG 或切片导出")
                with snapshot.render_region(
                    (0, 0, snapshot.strip.width, snapshot.strip.height)
                ) as im:
                    im.save(path, "JPEG", quality=quality)
                checkpoint()
                progress(1, 1)
                return "image/jpeg", X.episode_filename(title, ".jpg")
            write_png(snapshot, path, checkpoint=checkpoint, progress=progress)
            return "image/png", X.episode_filename(title, ".png")
        if fmt == "pdf":
            p = X.SlicePreset("pdf", "PDF", 0, 1280)
        elif fmt == "html":
            p = X.SlicePreset("html", "HTML", min(snapshot.strip.width, 1080), 1600, "JPEG", 88)
        elif fmt == "slices":
            p = X.with_quality(preset_id, quality)
        else:
            raise ValueError(f"unknown export format: {fmt}")
        width, _, ranges = plan_slices(snapshot.strip, p)

        def images():
            for a, b in ranges:
                checkpoint()
                yield render_slice(snapshot, width, a, b)

        if fmt == "pdf":
            write_pdf(
                images(),
                path,
                checkpoint=checkpoint,
                progress=lambda done: progress(done, len(ranges)),
            )
            return "application/pdf", X.episode_filename(title, ".pdf")
        if fmt == "slices":
            safe = X.slice_basename(title)
            manifest = {"preset": p.id, "width": width, "count": len(ranges), "files": []}
            with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as archive:
                for i, image in enumerate(images(), 1):
                    with image:
                        name = f"{safe}_{i:03d}.{X._ext(p.fmt)}"
                        archive.writestr(name, X.encode(image, p.fmt, p.quality))
                        manifest["files"].append({"name": name, "height": image.height})
                    checkpoint()
                    progress(i, len(ranges))
                archive.writestr(
                    "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2)
                )
            return "application/zip", X.episode_filename(title, f"_{p.id}.zip")
        with path.open("w", encoding="utf-8", newline="") as stream:
            t = html.escape(title)
            sub = f"<small>{html.escape(subtitle)}</small>" if subtitle else ""
            stream.write(
                f'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
                f'<meta name="viewport" content="width=device-width,initial-scale=1"><title>{t}</title>'
                f'<style>{X.READER_CSS}</style></head><body style="--w:{width}px">'
                f"<header><h1>{t}</h1>{sub}<progress max=1 value=0></progress></header><main>\n"
            )
            for i, image in enumerate(images(), 1):
                with image:
                    data = base64.b64encode(X.encode(image, p.fmt, p.quality)).decode("ascii")
                stream.write(f'<img alt="" loading="lazy" src="data:image/jpeg;base64,{data}">\n')
                checkpoint()
                progress(i, len(ranges))
            stream.write(
                f"</main><footer>— 完 —</footer><script>{X.READER_JS}</script></body></html>"
            )
        return "text/html", X.episode_filename(title, ".html")
    except BaseException:
        path.unlink(missing_ok=True)
        raise
