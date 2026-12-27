"""Lossless strip exports can switch filters without keeping a full strip in memory."""

import random
import tempfile
import unittest
import zlib
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

from mio_server.pipeline.file_export import write_export, write_png


def strip_snapshot(source):
    return SimpleNamespace(strip=source, render_region=source.crop)


def watercolour():
    width = 513
    columns = random.Random(27).randbytes(width * 3)
    rows = b"".join(bytes((v + n) % 256 for v in columns) for n in range(512))
    return Image.frombytes("RGB", (width, 512), rows)


class PngCompressionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "strip.png"

    def test_artwork_blank_gutter_and_last_partial_band_round_trip(self):
        source = Image.new("RGB", (513, 1537), "#f0f0f0")
        with watercolour() as art:
            source.paste(art, (0, 0))
            source.paste(art, (0, 1024))
        source.paste("#3289af", (0, 1536, 513, 1537))
        updates = []
        write_png(strip_snapshot(source), self.path, progress=lambda *args: updates.append(args))
        self.assertEqual(updates, [(n, 1537) for n in (512, 1024, 1536, 1537)])
        with Image.open(self.path) as png:
            self.assertEqual(png.size, source.size)
            self.assertEqual(png.tobytes(), source.tobytes())
        self.assertLess(self.path.stat().st_size, len(zlib.compress(source.tobytes())) // 2)

    def test_one_row_and_noise_keep_rgb_and_plain_deflate_size(self):
        for height in (1, 512):
            with self.subTest(height=height):
                gray = random.Random(46).randbytes(512 * height)
                with Image.frombytes("L", (512, height), gray) as im:
                    source = im.convert("RGB")
                write_png(strip_snapshot(source), self.path)
                with Image.open(self.path) as png:
                    self.assertEqual(png.tobytes(), source.tobytes())
                # Keep a little room for the PNG header, chunk boundaries and filter bytes.
                self.assertLess(
                    self.path.stat().st_size, len(zlib.compress(source.tobytes())) + 4096
                )

    def test_cancel_during_first_tile_removes_partial_output(self):
        checkpoints = []
        updates = []

        def stop():
            checkpoints.append(1)
            if len(checkpoints) == 4:
                raise RuntimeError("cancelled")

        with watercolour() as art, self.assertRaisesRegex(RuntimeError, "cancelled"):
            write_export(
                strip_snapshot(art),
                "long",
                "long",
                self.path,
                checkpoint=stop,
                progress=lambda *args: updates.append(args),
            )
        self.assertFalse(self.path.exists())
        self.assertEqual(updates, [])
