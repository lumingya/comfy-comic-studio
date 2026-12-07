"""Image thumbnails follow display orientation without rewriting source assets."""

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

    def test_transparent_png_keeps_existing_rgb_conversion(self):
        source = Image.new("RGBA", (40, 20), (240, 20, 20, 0))
        output = io.BytesIO()
        source.save(output, "PNG")
        with Image.open(io.BytesIO(imaging.thumbnail(output.getvalue(), max_side=20))) as thumb:
            self.assertEqual((thumb.mode, thumb.size), ("RGB", (20, 10)))
            self.assertLessEqual(
                max(abs(a - b) for a, b in zip(thumb.getpixel((10, 5)), COLORS[0])), 3
            )
