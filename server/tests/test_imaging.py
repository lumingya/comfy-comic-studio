"""JPEG thumbnails honor display orientation and transparency without rewriting assets."""

import io
import unittest

from PIL import Image

from mio_server import imaging
from mio_server.assets import AssetStore

COLORS = ((240, 20, 20), (20, 220, 20), (20, 20, 240), (230, 210, 20))


def oriented_jpeg(orientation=None):
    source = Image.new("RGB", (80, 40))
    for box, color in zip(
        ((0, 0, 40, 20), (40, 0, 80, 20), (0, 20, 40, 40), (40, 20, 80, 40)), COLORS
    ):
        source.paste(color, box)
    exif = Image.Exif()
    if orientation is not None:
        exif[274] = orientation
    output = io.BytesIO()
    source.save(output, "JPEG", quality=100, subsampling=0, exif=exif)
    return output.getvalue()


class ThumbnailTests(unittest.TestCase):
    def assert_orientation(self, orientation, order, size):
        result = imaging.thumbnail(oriented_jpeg(orientation), max_side=40)
        with Image.open(io.BytesIO(result)) as thumb:
            self.assertEqual(thumb.format, "JPEG")
            self.assertEqual(thumb.mode, "RGB")
            self.assertEqual(thumb.size, size)
            self.assertIsNone(thumb.getexif().get(274))
            width, height = thumb.size
            samples = (
                (width // 4, height // 4),
                (3 * width // 4, height // 4),
                (width // 4, 3 * height // 4),
                (3 * width // 4, 3 * height // 4),
            )
            for point, color in zip(samples, order):
                actual = thumb.getpixel(point)
                self.assertLessEqual(
                    max(abs(value - expected) for value, expected in zip(actual, COLORS[color])),
                    25,
                )

    def test_rotated_thumbnails_keep_displayed_quadrants(self):
        for orientation, order, size in (
            (3, (3, 2, 1, 0), (40, 20)),
            (6, (2, 0, 3, 1), (20, 40)),
            (8, (1, 3, 0, 2), (20, 40)),
        ):
            with self.subTest(orientation=orientation):
                self.assert_orientation(orientation, order, size)

    def test_mirrored_thumbnails_keep_displayed_quadrants(self):
        for orientation, order, size in (
            (2, (1, 0, 3, 2), (40, 20)),
            (4, (2, 3, 0, 1), (40, 20)),
            (5, (0, 2, 1, 3), (20, 40)),
            (7, (3, 1, 2, 0), (20, 40)),
        ):
            with self.subTest(orientation=orientation):
                self.assert_orientation(orientation, order, size)

    def test_plain_and_normal_orientation_thumbnails_keep_original_order(self):
        for orientation in (None, 1):
            with self.subTest(orientation=orientation):
                self.assert_orientation(orientation, (0, 1, 2, 3), (40, 20))

    def test_thumbnail_dimensions_are_oriented_but_asset_metadata_stays_raw(self):
        source = oriented_jpeg(6)
        asset = AssetStore.describe(source)
        with Image.open(io.BytesIO(imaging.thumbnail(source, max_side=20))) as thumb:
            self.assertEqual(thumb.size, (10, 20))
        self.assertEqual(AssetStore.describe(source), asset)
        self.assertEqual((asset.width, asset.height), (80, 40))
        self.assertEqual(imaging.size_of(source), (80, 40))
        with Image.open(io.BytesIO(source)) as original:
            self.assertEqual(original.getexif().get(274), 6)

    def test_alpha_and_palette_transparency_are_composited_on_white(self):
        rgba = Image.new("RGBA", (96, 32), (255, 0, 255, 0))
        rgba.paste((255, 0, 0, 128), (32, 0, 64, 32))
        rgba.paste((0, 0, 255, 255), (64, 0, 96, 32))
        indexed = Image.new("P", rgba.size)
        indexed.putpalette([255, 0, 255, 255, 0, 0, 0, 0, 255])
        indexed.info["transparency"] = bytes((0, 128, 255))
        indexed.paste(1, (32, 0, 64, 32))
        indexed.paste(2, (64, 0, 96, 32))

        samples = ((8, (255, 255, 255)), (24, (255, 127, 127)), (40, (0, 0, 255)))
        for source in (rgba, indexed):
            with self.subTest(mode=source.mode):
                result = imaging.thumbnail(imaging.to_bytes(source), max_side=48)
                with Image.open(io.BytesIO(result)) as thumb:
                    self.assertEqual(thumb.format, "JPEG")
                    self.assertEqual((thumb.mode, thumb.size), ("RGB", (48, 16)))
                    for x, color in samples:
                        for actual, expected in zip(thumb.getpixel((x, 8)), color):
                            self.assertAlmostEqual(actual, expected, delta=4)

    def test_downsampling_rgb_with_a_transparent_color_key_keeps_edges_neutral(self):
        source = Image.new("RGB", (128, 64))
        magenta = (255, 0, 255)
        source.info["transparency"] = magenta
        source.putdata([magenta, (0, 0, 0)] * (source.width * source.height // 2))
        result = imaging.thumbnail(imaging.to_bytes(source), max_side=16)
        with Image.open(io.BytesIO(result)) as thumb:
            self.assertEqual(thumb.size, (16, 8))
            for low, high in thumb.getextrema():
                self.assertAlmostEqual(low, 128, delta=4)
                self.assertAlmostEqual(high, 128, delta=4)

    def test_upright_artwork_uses_the_canvas_color_without_mutating_the_source(self):
        source = Image.new("RGBA", (2, 1), (255, 0, 255, 0))
        source.putpixel((1, 0), (255, 0, 0, 128))
        source.getexif()[274] = 6
        with imaging.display_rgb(source, "#006644") as result:
            self.assertEqual(result.size, (1, 2))
            self.assertEqual(result.getpixel((0, 0)), (0, 102, 68))
            self.assertEqual(result.getpixel((0, 1)), (128, 51, 34))
        self.assertEqual(source.size, (2, 1))
        self.assertEqual(source.getexif()[274], 6)
        self.assertEqual(source.getpixel((0, 0)), (255, 0, 255, 0))
