"""Text rendering must reject oversized allocations before reaching Pillow."""

import unittest
from contextlib import closing
from unittest.mock import patch
from weakref import ref

from PIL import Image, ImageChops, ImageDraw, ImageFont

from mio_server.models import LetteringLayer, LetterStyle
from mio_server.pipeline import backdrop as BD
from mio_server.pipeline import layout as LY
from mio_server.pipeline import lettering as LT


class DrawingLifetimeTests(unittest.TestCase):
    def _check_failed_buffer(self, target, method, render):
        buffers = []
        failure = MemoryError(method)

        def fail(image, *args, **kwargs):
            buffers.append(image)
            raise failure

        with patch.object(target, method, fail):
            try:
                render()
            except MemoryError as error:
                self.assertIs(error, failure)
                self.assertIsNotNone(error.__traceback__)
                with self.assertRaises(ValueError):
                    buffers[0].getpixel((0, 0))
            else:
                self.fail(f"{method} failure was not propagated")

    def test_blur_failure_closes_unfiltered_mask(self):
        self._check_failed_buffer(Image.Image, "filter", lambda: BD.frameless_mask((64, 48)))

    def test_sfx_paste_failure_closes_sprite_and_keeps_canvas(self):
        layer = LetteringLayer(kind="sfx", text="BOOM", box=(0, 0, 96, 64))
        with closing(Image.new("RGB", (96, 64), "white")) as canvas:
            self._check_failed_buffer(
                canvas,
                "paste",
                lambda: LT.draw_layer(canvas, ImageDraw.Draw(canvas), layer, {}, LY.Style()),
            )
            self.assertEqual(canvas.getpixel((0, 0)), (255, 255, 255))

    def test_bubble_failure_releases_supersampled_pixels_with_traceback(self):
        placement = LY.Placement("p", "speech", "", [], (4, 4, 88, 60))
        make_draw = ImageDraw.Draw

        def track_draw(stamp):
            draw = make_draw(stamp)
            stamps.append((stamp, ref(draw)))
            return draw

        def fail(*args, **kwargs):
            # Keep the traceback alive without retaining the receiver in this stub.
            del args, kwargs
            raise failure

        for target, method in ((ImageDraw.ImageDraw, "ellipse"), (Image.Image, "resize")):
            stamps = []
            failure = MemoryError(method)
            with (
                self.subTest(method=method),
                closing(Image.new("RGB", (96, 64), "white")) as canvas,
                patch.object(ImageDraw, "Draw", track_draw),
                patch.object(target, method, fail),
            ):
                try:
                    LY._draw_bubble_shape(canvas, placement, 3)
                except MemoryError as error:
                    self.assertIs(error, failure)
                    self.assertIsNotNone(error.__traceback__)
                    self.assertTrue(stamps)
                    for stamp, draw in stamps:
                        self.assertIsNone(draw())
                        with self.assertRaises(ValueError):
                            stamp.getpixel((0, 0))
                    self.assertEqual(canvas.getpixel((0, 0)), (255, 255, 255))
                else:
                    self.fail(f"{method} failure was not propagated")


class LetteringResourceBudgetTests(unittest.TestCase):
    def test_manual_text_rejects_oversized_masks_before_rasterization(self):
        style = LY.Style()
        fonts = {
            "text": LY.load_font(style.font_path, style.font_size),
            "caption": LY.load_font(style.bold_path, style.caption_size),
        }
        for vertical in (False, True):
            for kind in ("speech", "thought", "narration", "caption"):
                layer = LetteringLayer(
                    text="W",
                    kind=kind,
                    box=(0, 0, 800, 100),
                    font_size=10000,
                    vertical=vertical,
                )
                with self.subTest(kind=kind, vertical=vertical), Image.new("RGB", (800, 100)) as im:
                    with patch.object(
                        ImageFont.FreeTypeFont,
                        "getmask2",
                        side_effect=AssertionError("glyph allocation reached"),
                    ):
                        with self.assertRaisesRegex(ValueError, "上限"):
                            LT.draw_layer(im, ImageDraw.Draw(im), layer, fonts, style)

    def test_unbroken_horizontal_word_cannot_allocate_an_unbounded_line_mask(self):
        style = LY.Style()
        fonts = {"text": LY.load_font(style.font_path, style.font_size)}
        layer = LetteringLayer(text="W" * 2000, box=(0, 0, 800, 100))
        with Image.new("RGB", (800, 100)) as im:
            with patch.object(
                ImageFont.FreeTypeFont,
                "getmask2",
                side_effect=AssertionError("glyph allocation reached"),
            ):
                with self.assertRaisesRegex(ValueError, "上限"):
                    LT.draw_layer(im, ImageDraw.Draw(im), layer, fonts, style)

    def test_large_sparse_glyph_is_accepted_when_its_actual_mask_fits(self):
        style = LY.Style()
        fonts = {"text": LY.load_font(style.font_path, style.font_size)}
        layer = LetteringLayer(text=".", box=(0, 0, 800, 100), font_size=5000)
        with Image.new("RGB", (800, 100)) as im:
            with patch.object(
                ImageFont.FreeTypeFont, "getmask2", side_effect=RuntimeError("rasterizer reached")
            ):
                with self.assertRaisesRegex(RuntimeError, "rasterizer reached"):
                    LT.draw_layer(im, ImageDraw.Draw(im), layer, fonts, style)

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

    def test_huge_saved_bubble_only_supersamples_the_visible_region(self):
        background = (37, 83, 121)
        canvas = Image.new("RGB", (640, 512), background)
        placement = LY.Placement("p", "speech", "", [], (0, 0, 800, 20_000))
        original_new = Image.new
        allocations = []

        def bounded_new(mode, size, *args, **kwargs):
            allocations.append(size)
            self.assertLessEqual(size[0] * size[1], 8_000_000)
            return original_new(mode, size, *args, **kwargs)

        try:
            with patch.object(Image, "new", side_effect=bounded_new):
                LY._draw_bubble_shape(canvas, placement, 3)
            self.assertTrue(allocations)
            self.assertEqual(canvas.getpixel((400, 400)), (255, 255, 255))
            self.assertEqual(canvas.getpixel((0, 0)), background)
        finally:
            canvas.close()

    def test_edge_tail_pixels_match_a_full_geometry_reference(self):
        # A tail just beyond the right edge exercises the high-resolution clipping
        # boundary.  Rendering on a larger canvas gives a bounded, independent
        # reference that still contains the complete saved geometry.
        placement = LY.Placement("p", "speech", "", [], (22, -30, 94, 29), (105, 7))
        background = (37, 83, 121)
        target = Image.new("RGB", (96, 80), background)
        reference_canvas = Image.new("RGB", (160, 120), background)
        try:
            LY._draw_bubble_shape(target, placement, 3)
            LY._draw_bubble_shape(reference_canvas, placement, 3)
            reference = reference_canvas.crop((0, 0, 96, 80))
            try:
                self.assertIsNone(ImageChops.difference(target, reference).getbbox())
            finally:
                reference.close()
        finally:
            target.close()
            reference_canvas.close()

    def test_thin_bands_only_resample_visible_pixels_without_a_seam(self):
        background = (37, 83, 121)
        original = Image.Image.resize
        sizes = []

        def track(stamp, size, *args, **kwargs):
            sizes.append(size)
            return original(stamp, size, *args, **kwargs)

        for kind in ("speech", "thought"):
            full = LY.Placement("p", kind, "", [], (21, 17, 243, 167), (187, 251))
            with self.subTest(kind=kind), Image.new("RGB", (280, 270), background) as canvas:
                LY._draw_bubble_shape(canvas, full, 3)
                for y in (16, 94, 165, 191, 218, 245):
                    x, w, h = 111, 136, 9
                    band = LY.Placement(
                        "p", kind, "", [], (21 - x, 17 - y, 243 - x, 167 - y), (187 - x, 251 - y)
                    )
                    with (
                        Image.new("RGB", (w, h), background) as target,
                        canvas.crop((x, y, x + w, y + h)) as expected,
                        patch.object(Image.Image, "resize", track),
                    ):
                        LY._draw_bubble_shape(target, band, 3)
                        self.assertEqual(target.tobytes(), expected.tobytes(), (kind, y))
        self.assertTrue(sizes)
        self.assertTrue(all(width <= w and height <= h for width, height in sizes), sizes)

    def test_long_balanced_wrap_does_not_enter_unbounded_dynamic_programming(self):
        font = LY.load_font(None, 27)
        with patch.object(LY, "_even_lines", side_effect=AssertionError("unbounded DP")):
            lines = LY.balanced_wrap("雨" * 1600, font, 360)
        self.assertEqual("".join(lines), "雨" * 1600)
        self.assertTrue(all(font.getlength(line) <= 360 for line in lines))
