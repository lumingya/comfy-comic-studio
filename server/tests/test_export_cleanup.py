"""Exporters release their pixels even while the caller holds a cancellation traceback."""

import io
import unittest
from asyncio import CancelledError
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, ImageChops

from mio_server.models import Strip
from mio_server.pipeline import file_export as F


class ExportCleanupTests(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(TemporaryDirectory())) / "export"
        self.art = self.enterContext(closing(Image.new("RGB", (320, 257), "navy")))
        self.snapshot = SimpleNamespace(
            strip=Strip(width=self.art.width, height=self.art.height), render_region=self.art.crop
        )
        self.owned = []
        self.track_images(self.snapshot, "render_region")

    def track_images(self, owner, name):
        operation = getattr(owner, name)

        def track(*args, **kwargs):
            image = operation(*args, **kwargs)
            self.owned.append(image)
            return image

        self.enterContext(patch.object(owner, name, track))

    def assert_released(self):
        self.assertTrue(self.owned)
        for image in self.owned:
            with self.assertRaises(ValueError, msg=f"still readable: {image.size} {image.mode}"):
                image.getpixel((0, 0))
        self.assertEqual(self.art.getpixel((0, 0)), (0, 0, 128))

    def test_write_cancellation_releases_pixels_and_removes_file_before_retry(self):
        self.track_images(Image.Image, "crop")
        self.track_images(F, "flatten_rgb")
        self.track_images(F, "render_slice")
        for fmt, quality, cancel_at, mime, suffix in (
            ("long", None, 4, "image/png", ".png"),
            ("long", 88, 2, "image/jpeg", ".jpg"),
            ("pdf", None, 5, "application/pdf", ".pdf"),
            ("slices", None, 3, "application/zip", "_kuaikan.zip"),
            ("html", None, 3, "text/html", ".html"),
        ):
            with self.subTest(fmt=fmt, quality=quality):
                self.owned.clear()
                calls = 0
                stop = CancelledError()

                def checkpoint():
                    nonlocal calls
                    calls += 1
                    if calls == cancel_at:
                        self.assertTrue(self.path.exists())
                        raise stop

                args = self.snapshot, fmt, "kuaikan", self.path
                # assertRaises clears the traceback before the pixel checks.
                try:
                    F.write_export(*args, quality=quality, checkpoint=checkpoint)
                except CancelledError as error:
                    self.assertIs(error, stop)
                    self.assertFalse(self.path.exists())
                    self.assert_released()
                else:
                    self.fail("export did not reach the cancellation checkpoint")

                self.owned.clear()
                result = F.write_export(*args, quality=quality)
                self.assertEqual(result, (mime, "episode" + suffix))
                self.assertGreater(self.path.stat().st_size, 0)
                self.assert_released()

    def test_resampling_failure_releases_source_and_success_transfers_result(self):
        with patch.object(Image.Image, "resize", side_effect=MemoryError("resize")):
            with self.assertRaisesRegex(MemoryError, "resize"):
                F.render_slice(self.snapshot, 300, 20, 90)
        self.assert_released()
        self.owned.clear()
        with self.assertRaises(ValueError):
            F.render_slice(self.snapshot, 300, 40, 40)
        self.assert_released()
        for width in (300, 320):
            with (
                self.subTest(width=width),
                closing(F.render_slice(self.snapshot, width, 20, 90)) as im,
            ):
                self.assertEqual(im.size, (width, 70))
                self.assertEqual(im.getpixel((0, 0)), self.art.getpixel((0, 0)))
        self.assert_released()

    def test_prediction_releases_samples_and_filters_but_borrows_input(self):
        self.track_images(Image.Image, "crop")
        self.track_images(Image.Image, "convert")
        self.track_images(ImageChops, "offset")
        self.track_images(ImageChops, "subtract_modulo")
        F._use_prediction(self.art, png=True)
        self.assert_released()

    def test_lossy_pdf_releases_rgb_and_leaves_output_stream_open(self):
        self.track_images(F, "flatten_rgb")
        output = io.BytesIO()
        F.write_pdf([self.art.copy()], output, lossless=False)
        self.assertIn(b"/DCTDecode", output.getvalue())
        self.assert_released()
