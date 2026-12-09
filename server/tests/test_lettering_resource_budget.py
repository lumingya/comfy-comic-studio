"""Text rendering must reject oversized allocations before reaching Pillow."""

import unittest
from unittest.mock import patch

from PIL import Image

from mio_server.models import LetterStyle
from mio_server.pipeline import layout as LY
from mio_server.pipeline import lettering as LT


class LetteringResourceBudgetTests(unittest.TestCase):
    def test_failure_closes_buffers_even_while_traceback_is_retained(self):
        allocated = []
        original_new = Image.new

        def track(*args, **kwargs):
            image = original_new(*args, **kwargs)
            allocated.append(image)
            return image

        with patch.object(Image, "new", side_effect=track):
            with patch.object(LT.ImageDraw.ImageDraw, "text", side_effect=RuntimeError("fixture")):
                try:
                    LT.render_sfx("BOOM", None, 30, LetterStyle())
                except RuntimeError as exc:
                    retained = exc
                else:
                    self.fail("drawing failure was not propagated")
        try:
            self.assertIsNotNone(retained.__traceback__)
            self.assertGreaterEqual(len(allocated), 2)
            for image in allocated:
                with self.assertRaises(ValueError):
                    image.getpixel((0, 0))
        finally:
            for image in allocated:
                image.close()

    def test_oversized_font_and_rotated_area_are_rejected_before_allocation(self):
        for text, size, style in (
            ("雨", 10**9, LetterStyle()),
            ("雨" * 200, 43, LetterStyle(rotation=45)),
            ("雨" * 4097, 43, LetterStyle()),
        ):
            with self.subTest(size=size, rotation=style.rotation):
                with patch.object(Image, "new", side_effect=AssertionError("allocation reached")):
                    with self.assertRaisesRegex(ValueError, "上限"):
                        LT.render_sfx(text, None, size, style)

    def test_long_sfx_uses_a_compact_canvas(self):
        original_new = Image.new
        allocations = []

        def bounded_new(mode, size, *args, **kwargs):
            allocations.append(size)
            self.assertLessEqual(size[0] * size[1], 2_000_000)
            return original_new(mode, size, *args, **kwargs)

        for vertical in (False, True):
            with (
                self.subTest(vertical=vertical),
                patch.object(Image, "new", side_effect=bounded_new),
            ):
                with LT.render_sfx("雨" * 200, None, 43, LetterStyle(), vertical) as result:
                    self.assertIsNotNone(result.getbbox())
        self.assertTrue(allocations)

    def test_long_balanced_wrap_does_not_enter_unbounded_dynamic_programming(self):
        font = LY.load_font(None, 27)
        with patch.object(LY, "_even_lines", side_effect=AssertionError("unbounded DP")):
            lines = LY.balanced_wrap("雨" * 1600, font, 360)
        self.assertEqual("".join(lines), "雨" * 1600)
        self.assertTrue(all(font.getlength(line) <= 360 for line in lines))
