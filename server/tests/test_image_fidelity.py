"""Check the exported pixels, including stored orientation and transparent colours."""

import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, ImageOps

from mio_server.album import build, edition_export, edition_html, media
from mio_server.album.edition import iter_edition_pages
from mio_server.album.render import Book, Frame
from mio_server.album.templates import parse_template
from mio_server.models import Episode, Panel, Series, Take
from mio_server.pipeline.file_export import write_pdf

from .pdf_images import pdf_rgb_pages

PROFILES = (*media.PROFILES, "preview")


def transparent_panel(width=96, height=130):
    with Image.new("RGBA", (width, height), (255, 0, 255, 0)) as panel:
        panel.paste((0, 0, 255, 128), (width // 3, 0, 2 * width // 3, height))
        panel.paste((20, 200, 40, 255), (2 * width // 3, 0, width, height))
        output = io.BytesIO()
        panel.save(output, "PNG")
        return output.getvalue()


def camera_jpeg(orientation):
    with Image.new("RGB", (96, 48), (240, 10, 30)) as panel:
        panel.paste((10, 220, 40), (48, 0, 96, 48))
        panel.paste((20, 30, 240), (0, 24, 48, 48))
        exif = Image.Exif()
        exif[274] = orientation
        exif[270] = "workflow-description"
        output = io.BytesIO()
        panel.save(output, "JPEG", quality=98, subsampling=0, exif=exif)
        return output.getvalue()


class ImageFidelityTests(unittest.TestCase):
    def test_original_adopted_image_reaches_the_encoder_without_flattening(self):
        series = Series(title="Test")
        episode = Episode(
            series_id=series.id,
            title="A",
            order=0,
            panels=[Panel(id="a", order=0)],
            takes=[
                Take(
                    panel_id="a",
                    asset_id="art",
                    status="adopted",
                    parameter_snapshot={"prompt": ""},
                )
            ],
        )
        raw = transparent_panel()
        ctx = SimpleNamespace(assets=SimpleNamespace(read=lambda _: raw))
        (page,) = build.iter_episode_pages(ctx, series, episode, profile="preview", lettered=False)
        self.assertEqual(page.mime, "image/png")
        self.assertNotIn("#ff00ff", page.palette)
        with Image.open(io.BytesIO(page.data)) as image:
            self.assertEqual(image.getpixel((5, 10))[3], 0)
            self.assertTrue(build.data_url(image, 50).startswith("data:image/png;base64,"))
        raw = camera_jpeg(6)
        (page,) = build.iter_episode_pages(ctx, series, episode, profile="clean", lettered=False)
        self.assertEqual((page.width, page.height, page.mime), (48, 96, "image/png"))

    def test_archived_edition_uses_display_orientation_without_changing_original_size(self):
        layout = {"frames": [{"x": 0, "y": 0, "width": 160, "height": 160}]}
        tpl = parse_template(
            {
                "id": "test",
                "title": "Camera",
                "edition": {
                    "width": 320,
                    "height": 480,
                    "pages": [layout],
                    "landscape_pages": [layout],
                },
            }
        )
        book = Book("Test", [Frame("camera", width=96, height=48)])
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "camera.jpg"
            path.write_bytes(camera_jpeg(6))
            source = edition_export._artworks(
                book, {"camera": ("image/jpeg", path)}, lambda: None, archive=True
            )
            sheet = next(iter_edition_pages(source, tpl))
            with sheet.image as image:
                self.assertEqual(image.size, (320, 480))
                self.assertEqual(sheet.frames[0].box, (40, 0, 120, 160))
                self.assert_color(image, (60, 40), (20, 30, 240), 5)
            frame = book.frames[0]
            self.assertEqual((frame.width, frame.height), (96, 48))

    def export(self, source, profile, max_width):
        stats = media.Stats(profile)
        with Image.open(io.BytesIO(source)) as image:
            data, mime = media.process(
                profile, original=source, image=image, stats=stats, max_width=max_width
            )
        self.assertEqual(mime, media.mime_of(data))
        self.assertEqual(stats.original_bytes, len(source))
        self.assertEqual(stats.output_bytes, len(data))
        if profile == "archive":
            self.assertEqual(data, source)
        return data

    def assert_color(self, image, point, expected, tolerance=0):
        actual = image.getpixel(point)
        self.assertLessEqual(
            max(abs(a - b) for a, b in zip(actual, expected, strict=True)),
            tolerance,
            (point, actual, expected),
        )

    def test_alpha_survives_each_profile_and_its_resize_limit(self):
        source = transparent_panel(3072, 96)
        sizes = {"preview": (384, 12), "publish": (2560, 80)}
        for profile in PROFILES:
            with self.subTest(profile=profile):
                data = self.export(source, profile, max_width=384)
                with Image.open(io.BytesIO(data)) as image:
                    self.assertEqual(image.size, sizes.get(profile, (3072, 96)))
                    self.assertEqual(image.format, "WEBP" if profile == "publish" else "PNG")
                    w, y = image.width, image.height // 2
                    with image.convert("RGBA") as rgba:
                        self.assertEqual(rgba.getpixel((w // 6, y))[3], 0)
                        self.assertEqual(rgba.getpixel((w // 2, y))[3], 128)
                        self.assert_color(rgba, (5 * w // 6, y), (20, 200, 40, 255), 5)

    def test_opaque_rgba_keeps_the_compact_jpeg_preview(self):
        with Image.new("RGBA", (128, 64), (20, 200, 40, 255)) as image:
            data = media.preview(image, max_width=64)
        self.assertEqual(media.mime_of(data), "image/jpeg")

    def test_palette_transparency_is_expanded_before_resizing(self):
        output = io.BytesIO()
        with Image.new("P", (96, 32)) as panel:
            panel.putpalette([255, 0, 255, 0, 0, 255])
            panel.paste(1, (48, 0, 96, 32))
            panel.save(output, "PNG", transparency=0)
        for profile in ("preview", "publish"):
            with self.subTest(profile=profile):
                data = self.export(output.getvalue(), profile, max_width=48)
                with Image.open(io.BytesIO(data)) as image:
                    self.assertEqual(image.getpixel((8, 8))[3], 0)
                    self.assertEqual(image.getpixel((image.width - 8, 8))[3], 255)

    def test_edition_preview_reports_the_actual_mime_of_transparent_artwork(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "original"
            path.write_bytes(transparent_panel())
            spooled = {"art": ("image/png", path)}
            stats = media.Stats("preview", output_bytes=path.stat().st_size)
            edition_html._compress(spooled, ["art"], stats, {"max_width": 48}, lambda: None)
            self.assertEqual(spooled["art"][0], media.mime_of(path.read_bytes()))
            self.assertEqual(stats.output_bytes, path.stat().st_size)
            with Image.open(path) as image:
                self.assertEqual(image.size, (48, 65))
                self.assertEqual(image.getpixel((8, 32))[3], 0)

    def test_each_profile_displays_the_same_clockwise_camera_rotation(self):
        source = camera_jpeg(6)
        with Image.open(io.BytesIO(source)) as raw:
            expected = raw.transpose(Image.Transpose.ROTATE_270).tobytes()
        for profile in PROFILES:
            with self.subTest(profile=profile):
                data = self.export(source, profile, max_width=24)
                with Image.open(io.BytesIO(data)) as image:
                    if profile == "archive":
                        self.assertEqual(image.size, (96, 48))
                        self.assertEqual(image.getexif()[274], 6)
                        ImageOps.exif_transpose(image, in_place=True)
                    else:
                        self.assertFalse(image.getexif())
                        self.assertNotIn(b"workflow-description", data)
                    size = (24, 48) if profile == "preview" else (48, 96)
                    self.assertEqual(image.size, size)
                    if profile in ("clean", "auto", "archive"):
                        self.assertEqual(image.tobytes(), expected)
                    w, h = size
                    self.assert_color(image, (w // 4, h // 4), (20, 30, 240), 15)
                    self.assert_color(image, (3 * w // 4, h // 4), (240, 10, 30), 15)
                    self.assert_color(image, (w // 4, 3 * h // 4), (10, 220, 40), 15)

    def test_ordinary_clean_stays_on_the_container_only_path(self):
        for source in (camera_jpeg(1), transparent_panel()):
            with (
                Image.open(io.BytesIO(source)) as image,
                patch.object(image, "load", side_effect=AssertionError("unexpected full decode")),
            ):
                data, mime = media.process(
                    "clean", original=source, image=image, stats=media.Stats("clean")
                )
            self.assertEqual(mime, media.mime_of(source))
            self.assertNotIn(b"workflow-description", data)
            if mime == "image/jpeg":
                self.assertEqual(
                    data[data.index(b"\xff\xda") :], source[source.index(b"\xff\xda") :]
                )
            else:
                self.assertEqual(data, source)

    def pdf_page(self, source, lossless):
        output = io.BytesIO()
        with Image.open(io.BytesIO(source)) as image:
            write_pdf([image], output, lossless=lossless, quality=95)
        pdf = output.getvalue()
        if lossless:
            [(size, pixels)] = pdf_rgb_pages(pdf)
            page = Image.frombytes("RGB", size, pixels)
        else:
            stream = pdf.split(b"/Filter /DCTDecode", 1)[1].split(b"stream\n", 1)[1]
            with Image.open(io.BytesIO(stream)) as jpg:
                page = jpg.copy()
        width, height = page.width * 72 / 96, page.height * 72 / 96
        self.assertIn(f"/MediaBox [0 0 {width:.6f} {height:.6f}]".encode(), pdf)
        return page

    def test_pdf_composites_alpha_over_white_across_band_boundaries(self):
        for lossless in (True, False):
            with (
                self.subTest(lossless=lossless),
                self.pdf_page(transparent_panel(), lossless) as page,
            ):
                tolerance = 0 if lossless else 5
                for y in (0, 63, 64, 127, 128, 129):
                    self.assert_color(page, (16, y), (255, 255, 255), tolerance)
                    self.assert_color(page, (48, y), (127, 127, 255), tolerance)
                    self.assert_color(page, (80, y), (20, 200, 40), tolerance)

    def test_pdf_orients_archive_before_calculating_page_dimensions(self):
        for lossless in (True, False):
            with self.subTest(lossless=lossless), self.pdf_page(camera_jpeg(6), lossless) as page:
                self.assertEqual(page.size, (48, 96))
                self.assert_color(page, (12, 24), (20, 30, 240), 8)
                self.assert_color(page, (36, 24), (240, 10, 30), 8)
