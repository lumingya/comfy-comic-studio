"""Bound standalone lettering before allocating pixels and release decoded sources."""

import io
import unittest
from asyncio import CancelledError
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

from mio_server.models import Episode, LetteringLayer, Panel, Series, Strip, Take
from mio_server.motion.export import MotionOptions, episode_motion
from mio_server.pipeline import episode_strip as ES
from mio_server.pipeline import lettering as LT
from mio_server.pipeline import regions as R
from mio_server.pipeline import strip as SP


class PanelBoundsTests(unittest.TestCase):
    def setUp(self):
        self.series = Series(title="Test")
        self.episode = Episode(
            series_id=self.series.id,
            title="Test",
            order=0,
            panels=[Panel(id="a", order=0)],
            takes=[Take(panel_id="a", asset_id="blue", status="adopted")],
            strip=Strip(width=320, height=640, panel_boxes={"a": (32, 192, 128, 288)}),
        )
        stream = io.BytesIO()
        with closing(Image.new("RGB", (16, 12), "blue")) as image:
            image.save(stream, "PNG")
        self.ctx = SimpleNamespace(
            assets=SimpleNamespace(read=lambda _: stream.getvalue()),
            registry=SimpleNamespace(contribution=lambda *_: SimpleNamespace(value=SP.layout)),
            store=SimpleNamespace(
                get_episode=lambda _: self.episode, get_series=lambda _: self.series
            ),
        )

    def test_default_motion_rejects_large_glyph_before_allocating_expanded_panel(self):
        self.episode.strip.lettering = [
            LetteringLayer(panel_id="a", text="W", font_size=4900, box=(40, 204, 120, 264))
        ]
        with patch.object(Image, "new", side_effect=AssertionError("unexpected canvas")) as new:
            with self.assertRaisesRegex(ValueError, "文字渲染超过尺寸上限.*字号"):
                episode_motion(self.ctx, self.episode.id, None, MotionOptions())
            new.assert_not_called()

    def test_small_canvas_still_checks_unassigned_vertical_text_in_this_panel(self):
        self.episode.strip.lettering = [
            LetteringLayer(text="AB", vertical=True, box=(40, 204, 120, 264))
        ]
        with (
            R.prepare_snapshot(self.ctx, self.series, self.episode) as snapshot,
            patch.object(LT, "MAX_SFX_PIXELS", 1),
            patch.object(Image, "new", side_effect=AssertionError("unexpected canvas")) as new,
        ):
            with self.assertRaisesRegex(ValueError, "文字渲染超过尺寸上限"):
                snapshot.render_panel_with_lettering("a")
            new.assert_not_called()

    def test_distant_tail_exceeds_canvas_budget_even_with_small_text(self):
        self.episode.strip.lettering = [
            LetteringLayer(
                panel_id="a", text="A", box=(40, 204, 120, 264), tail_to=(12_000, 12_000)
            )
        ]
        with (
            R.prepare_snapshot(self.ctx, self.series, self.episode) as snapshot,
            patch.object(Image, "new", side_effect=AssertionError("unexpected canvas")) as new,
        ):
            with self.assertRaisesRegex(ValueError, "画格超过尺寸上限.*文字位置"):
                snapshot.render_panel_with_lettering("a")
            new.assert_not_called()

    def test_exact_budget_is_allowed_and_failed_expansion_preserves_normal_crop(self):
        self.episode.strip.lettering = [
            LetteringLayer(panel_id="a", text="A", box=(40, 204, 120, 264))
        ]
        with R.prepare_snapshot(self.ctx, self.series, self.episode) as snapshot:
            left, top, right, bottom = ES.panel_crop_box(
                snapshot.strip, "a", include_rendered_bounds=True
            )
            size = (right - left, bottom - top)
            pixels = size[0] * size[1]
            with patch.object(R, "MAX_IMAGE_PIXELS", pixels - 1):
                with self.assertRaisesRegex(ValueError, "画格超过尺寸上限"):
                    snapshot.render_panel_with_lettering("a")
                with closing(snapshot.render_panel("a")) as normal:
                    self.assertEqual(normal.size, (96, 96))
                    self.assertEqual(normal.getpixel((1, 1)), (0, 0, 255))
            with (
                patch.object(R, "MAX_IMAGE_PIXELS", pixels),
                closing(snapshot.render_panel_with_lettering("a")) as expanded,
            ):
                self.assertEqual(expanded.size, size)
                self.assertEqual(expanded.getpixel((33 - left, 193 - top)), (0, 0, 255))

    def test_resize_failure_closes_decoded_source_and_allows_cached_retry(self):
        with (
            R.prepare_snapshot(self.ctx, self.series, self.episode) as snapshot,
            closing(ES.panel_image(self.ctx, "blue", snapshot.strip)) as source,
            closing(ES.panel_image(self.ctx, "blue", snapshot.strip)) as retry,
            patch.object(ES, "panel_image", side_effect=[source, retry]),
        ):
            stop = CancelledError()
            with patch.object(Image.Image, "resize", side_effect=stop):
                # Keep the exception and its traceback alive during the lifetime check.
                try:
                    snapshot.images["a"]
                except CancelledError as error:
                    self.assertIs(error, stop)
                    with self.assertRaises(ValueError):
                        source.getpixel((0, 0))
                else:
                    self.fail("resize unexpectedly succeeded")
            scaled = snapshot.images["a"]
            with self.assertRaises(ValueError):
                retry.getpixel((0, 0))
            self.assertIs(snapshot.images["a"], scaled)
            self.assertEqual(scaled.getpixel((0, 0)), (0, 0, 255))
        with self.assertRaises(ValueError):
            scaled.getpixel((0, 0))
