"""Standalone shots must retain owned lettering and clean failed snapshots."""

import io
import threading
import unittest
from types import SimpleNamespace
from unittest import mock

from PIL import Image, ImageChops, ImageDraw

from mio_server.models import Episode, LetteringLayer, Panel, Series, Take
from mio_server.pipeline import episode_strip as ES
from mio_server.pipeline import lettering as LT
from mio_server.pipeline import regions as R
from mio_server.pipeline import strip as SP


class MotionRegionBoundaries(unittest.TestCase):
    def fixture(self):
        series = Series(title="Fixture", variables={"hero": "VARIANT"})
        panel = Panel(id="a", order=0)
        ep = Episode(series_id=series.id, title="Fixture", order=0, panels=[panel])
        ep.takes = [Take(panel_id="a", asset_id="fixture", status="adopted")]
        ep.strip.width, ep.strip.height = 640, 1000
        ep.strip.manual = True
        ep.strip.panel_boxes = {"a": (80, 180, 240, 340)}
        image = Image.new("RGB", (32, 32), "blue")
        try:
            stream = io.BytesIO()
            image.save(stream, "PNG")
        finally:
            image.close()
        contribution = SimpleNamespace(value=SP.layout, invoke=lambda fn, *a, **kw: fn(*a, **kw))
        ctx = SimpleNamespace(
            assets=SimpleNamespace(read=lambda _: stream.getvalue()),
            registry=SimpleNamespace(contribution=lambda *args: contribution),
        )
        return ctx, series, ep, contribution

    def test_complete_owned_text_fits_the_standalone_canvas(self):
        ctx, series, ep, _ = self.fixture()
        layer = LetteringLayer(
            panel_id="a", text="LONG OWNED TEXT", font_size=80, box=(30, 350, 290, 370)
        )
        ep.strip.lettering = [layer]
        with R.prepare_snapshot(ctx, series, ep) as snapshot:
            crop = ES.panel_crop_box(snapshot.strip, "a", include_rendered_bounds=True)
            full, blank = (
                Image.new("RGB", (640, 1000), "white"),
                Image.new("RGB", (640, 1000), "white"),
            )
            try:
                LT.draw_layer(full, ImageDraw.Draw(full), layer, snapshot.fonts, snapshot.style)
                difference = ImageChops.difference(full, blank)
                try:
                    bounds = difference.getbbox()
                finally:
                    difference.close()
                self.assertLessEqual(crop[0], bounds[0])
                self.assertLessEqual(crop[1], bounds[1])
                self.assertGreaterEqual(crop[2], bounds[2])
                self.assertGreaterEqual(crop[3], bounds[3])
            finally:
                full.close()
                blank.close()

    def test_large_saved_lettering_keeps_actual_ink_inside_crop(self):
        ctx, series, ep, _ = self.fixture()
        layer = LetteringLayer(
            panel_id="a",
            text="LONG OWNED TEXT gyj",
            font_size=80,
            box=(130.5, 400.5, 390.5, 420.5),
        )
        ep.strip.lettering = [layer]
        with R.prepare_snapshot(ctx, series, ep) as snapshot:
            crop = ES.panel_crop_box(snapshot.strip, "a", include_rendered_bounds=True)
            full = Image.new("RGB", (640, 1000), "white")
            blank = Image.new("RGB", (640, 1000), "white")
            try:
                LT.draw_layer(full, ImageDraw.Draw(full), layer, snapshot.fonts, snapshot.style)
                bounds = ImageChops.difference(full, blank).getbbox()
                self.assertIsNotNone(bounds)
                self.assertLessEqual(crop[0], bounds[0])
                self.assertLessEqual(crop[1], bounds[1])
                self.assertGreaterEqual(crop[2], bounds[2])
                self.assertGreaterEqual(crop[3], bounds[3])
            finally:
                full.close()
                blank.close()

    def test_opt_in_panel_render_matches_padded_lettering_and_tail_pixels(self):
        ctx, series, ep, _ = self.fixture()
        ep.strip.lettering = [
            LetteringLayer(
                panel_id="a",
                text="LONG OWNED TEXT gyj",
                font_size=80,
                box=(130.5, 400.5, 390.5, 420.5),
                tail_to=(520.5, 510.5),
            )
        ]
        with R.prepare_snapshot(ctx, series, ep) as snapshot:
            crop = ES.panel_crop_box(snapshot.strip, "a", include_rendered_bounds=True)
            saved_crop = ES.panel_crop_box(snapshot.strip, "a")
            actual = snapshot.render_panel_with_lettering("a")
            padding = 320
            padded = Image.new(
                "RGB",
                (snapshot.strip.width + padding * 2, snapshot.strip.height + padding * 2),
                snapshot.strip.background,
            )
            reference = None
            artwork = None
            try:
                self.assertEqual(actual.size, (crop[2] - crop[0], crop[3] - crop[1]))
                box = tuple(map(round, snapshot.strip.panel_boxes["a"]))
                artwork = snapshot.render_region(box, lettering=False)
                padded.paste(artwork, (box[0] + padding, box[1] + padding))
                for layer in ES.panel_lettering(snapshot.strip, "a"):
                    LT.draw_layer(
                        padded,
                        ImageDraw.Draw(padded),
                        R._shift(layer, -padding, -padding),
                        snapshot.fonts,
                        snapshot.style,
                    )
                reference = padded.crop(
                    (
                        crop[0] + padding,
                        crop[1] + padding,
                        crop[2] + padding,
                        crop[3] + padding,
                    )
                )
                self.assertEqual(actual.tobytes(), reference.tobytes())
                outside_saved_crop = sum(
                    actual.getpixel((x - crop[0], y - crop[1])) != (255, 255, 255)
                    for y in range(crop[1], crop[3])
                    for x in range(crop[0], crop[2])
                    if not (
                        saved_crop[0] <= x < saved_crop[2] and saved_crop[1] <= y < saved_crop[3]
                    )
                )
                self.assertGreater(outside_saved_crop, 0)
            finally:
                actual.close()
                padded.close()
                if reference is not None:
                    reference.close()
                if artwork is not None:
                    artwork.close()

    def test_lettering_crop_context_is_scoped_to_its_snapshot(self):
        ctx, series, ep, _ = self.fixture()
        ep.strip.lettering = [
            LetteringLayer(
                panel_id="a",
                text="LONG OWNED TEXT gyj",
                font_size=80,
                box=(130.5, 400.5, 390.5, 420.5),
                tail_to=(520.5, 510.5),
            )
        ]
        with (
            R.prepare_snapshot(ctx, series, ep) as outer,
            R.prepare_snapshot(ctx, series, ep) as other,
        ):
            normal_size = other.render_panel("a").size
            crop = ES.panel_crop_box(outer.strip, "a", include_rendered_bounds=True)
            expanded_size = (crop[2] - crop[0], crop[3] - crop[1])
            nested_sizes = []
            inside = [False]

            def checkpoint():
                if inside[0]:
                    return
                inside[0] = True
                nested_sizes.append(other.render_panel("a").size)
                nested_sizes.append(outer.render_panel("a").size)

            outer.checkpoint = checkpoint
            image = outer.render_panel_with_lettering("a")
            try:
                self.assertEqual(nested_sizes[0], normal_size)
                self.assertEqual(nested_sizes[1], expanded_size)
                self.assertEqual(image.size, expanded_size)
                self.assertEqual(other.render_panel("a").size, normal_size)
            finally:
                image.close()

    def test_saved_lettering_resolves_variables_without_changing_source(self):
        ctx, series, ep, _ = self.fixture()
        ep.strip.lettering = [
            LetteringLayer(panel_id="a", text="Hello {hero}", box=(30, 200, 290, 300))
        ]
        with R.prepare_snapshot(ctx, series, ep) as snapshot:
            self.assertEqual(snapshot.strip.lettering[0].text, "Hello VARIANT")
        self.assertEqual(ep.strip.lettering[0].text, "Hello {hero}")

    def test_lettering_crop_mode_isolated_between_concurrent_renders(self):
        ctx, series, ep, _ = self.fixture()
        with R.prepare_snapshot(ctx, series, ep) as snapshot:
            entered = threading.Event()
            release = threading.Event()
            modes = []
            errors = []

            def probe(_panel_id, *, expand_lettering):
                modes.append(expand_lettering)
                if expand_lettering:
                    entered.set()
                    self.assertTrue(release.wait(2))
                return object()

            def render_lettered():
                try:
                    snapshot.render_panel_with_lettering("a")
                except BaseException as error:  # surface worker failures in the test thread
                    errors.append(error)

            with mock.patch.object(snapshot, "_render_panel", side_effect=probe):
                thread = threading.Thread(target=render_lettered)
                thread.start()
                self.assertTrue(entered.wait(2))
                snapshot.render_panel("a")
                release.set()
                thread.join(2)
            self.assertFalse(thread.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(modes, [True, False])

    def test_failed_snapshot_constructor_closes_plugin_images(self):
        ctx, series, ep, contribution = self.fixture()
        retained = []

        def plugin(*args, **kwargs):
            strip, images = SP.layout(*args, **kwargs)
            strip.lettering = [
                LetteringLayer(panel_id="a", text="Fixture", box=(30, 200, 290, 300))
            ]
            retained.extend(images.values())
            return strip, images

        contribution.value = plugin
        with mock.patch.object(LT, "layer_bounds", side_effect=RuntimeError("fixture failure")):
            with self.assertRaisesRegex(RuntimeError, "fixture failure"):
                R.prepare_snapshot(ctx, series, ep)
        try:
            self.assertTrue(retained)
            for image in retained:
                with self.assertRaises(ValueError):
                    image.getpixel((0, 0))
        finally:
            for image in retained:
                image.close()
