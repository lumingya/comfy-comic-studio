"""Region rendering matches the full compositor without allocating the full strip."""

import io
import json
import re
import zipfile
from asyncio import CancelledError
from pathlib import Path
from unittest import mock
from weakref import ref

from PIL import Image, ImageDraw, ImageFont

from mio_server.models import Dialogue, Episode, LetteringLayer, Panel, Series, Strip, Take
from mio_server.pipeline import episode_strip as ES
from mio_server.pipeline import export as X
from mio_server.pipeline import file_export as F
from mio_server.pipeline import lettering as LT
from mio_server.pipeline import regions as R
from mio_server.pipeline import strip as SP

from .api_harness import ApiCase


class RegionExportTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.series = Series(title="Region")
        with Image.new("RGB", (100, 120), "#8fa9cc") as image:
            image.paste("#b93922", (20, 10, 55, 90))
            buf = io.BytesIO()
            image.save(buf, "PNG")
        asset = self.ctx.assets.put(buf.getvalue(), source="test")
        self.ep = Episode(
            series_id=self.series.id,
            order=0,
            title="Slices",
            panels=[
                Panel(id="a", order=0, width_mode="frameless", transition_background="#346>#fda"),
                Panel(id="b", order=1, width_mode="inset", transition_background="#333"),
            ],
            takes=[Take(panel_id=p, asset_id=asset.id, status="adopted") for p in ("a", "b")],
            strip=Strip(
                width=320,
                height=1300,
                panel_boxes={"a": (20, 180, 300, 510), "b": (35, 650, 275, 930)},
                crops={"a": (0.1, 0.1, 0.95, 0.9)},
                lettering=[
                    LetteringLayer(
                        panel_id="a",
                        text="A bridge",
                        kind="speech",
                        box=(70, 470, 270, 570),
                        tail_to=(160, 660),
                    ),
                    LetteringLayer(
                        panel_id="b",
                        text="BOOM",
                        kind="sfx",
                        box=(65, 690, 250, 800),
                        style={"rotation": 20},
                    ),
                    LetteringLayer(
                        panel_id="b", text="End", kind="caption", box=(60, 890, 290, 1010)
                    ),
                ],
            ),
        )
        self.path = Path(self.tmp) / "region-test.out"

    def test_rows_are_measured_once_across_slices_and_panel_crops(self):
        layer = self.ep.strip.lettering[0]
        layer.source_text = layer.text = "风铃的声音，从小镇的另一头传了过来。"
        layer.font_size = 18
        self.ep.strip.lettering.append(
            LetteringLayer(text="明天\n到站！", vertical=True, box=(44, 395, 120, 530))
        )
        _, _, _, full = ES.render_snapshot(self.ctx, self.series, self.ep)
        with (
            full,
            mock.patch.object(LT, "layer_lines", wraps=LT.layer_lines) as wrap,
            R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot,
        ):
            # Speech, a caption and a vertical note. The SFX has no rows.
            self.assertEqual(wrap.call_count, 3)
            for y in (410, 474, 520, 563, 680, 911):
                rect = (0, y, 320, y + 73)
                with full.crop(rect) as expected, snapshot.render_region(rect) as actual:
                    self.assertEqual(actual.tobytes(), expected.tobytes())
            for panel in ("a", "b"):
                with snapshot.render_panel(panel), snapshot.render_panel_with_lettering(panel):
                    pass
            self.assertEqual(wrap.call_count, 3)
        # A new revision still measures against its own source.
        layer.source_text = layer.text = "改稿"
        with mock.patch.object(LT, "layer_lines", wraps=LT.layer_lines) as wrap:
            with R.prepare_snapshot(self.ctx, self.series, self.ep):
                self.assertIn("改稿", [call.args[0].text for call in wrap.call_args_list])

    def test_preflight_can_cancel_between_lettering_layers(self):
        def stop():
            raise InterruptedError

        with (
            mock.patch.object(LT, "layer_lines") as wrap,
            self.assertRaises(InterruptedError),
        ):
            R.RenderSnapshot(self.series, self.ep, self.ep.strip, {}, checkpoint=stop)
        wrap.assert_not_called()

    def _failed_render(self, render, expected, *, cancellation=None, before_panels=False):
        canvases, draws, masks = [], [], []
        init_draw = ImageDraw.ImageDraw.__init__
        frameless_mask = R.BD.frameless_mask

        def track_draw(draw, image, *args, **kwargs):
            init_draw(draw, image, *args, **kwargs)
            if image.mode == "RGB":
                canvases.append(image)
                draws.append(ref(draw))

        def track_mask(*args, **kwargs):
            mask = frameless_mask(*args, **kwargs)
            masks.append(mask)
            return mask

        def checkpoint():
            # Cancel after compositing without depending on the number of image loads.
            if masks and cancellation is not None:
                raise cancellation

        with R.prepare_snapshot(self.ctx, self.series, self.ep, checkpoint=checkpoint) as plan:
            source = plan.images["a"]
            pixel = source.getpixel((0, 0))
            with (
                mock.patch.object(ImageDraw.ImageDraw, "__init__", track_draw),
                mock.patch.object(R.BD, "frameless_mask", track_mask),
            ):
                # assertRaises would discard the traceback before the lifetime checks.
                try:
                    render(plan)
                except expected as error:
                    self.assertIsNotNone(error.__traceback__)
                    self.assertEqual(bool(masks), not before_panels)
                    self.assertTrue(draws)
                    self.assertTrue(all(draw() is None for draw in draws))
                    for image in canvases + masks:
                        with self.assertRaises(ValueError):
                            image.getpixel((0, 0))
                    self.assertEqual(source.getpixel((0, 0)), pixel)
                    return error
                self.fail("render unexpectedly succeeded")

    def _check_lettering_failures(self, render):
        stop = CancelledError()
        self.assertIs(self._failed_render(render, CancelledError, cancellation=stop), stop)
        # A single glyph passes line breaking but exceeds the rasterization budget.
        layer = self.ep.strip.lettering[0]
        layer.source_text = layer.text = "W"
        layer.font_size = 10000
        error = self._failed_render(render, ValueError)
        self.assertIn("文字渲染超过尺寸上限", str(error))

    def test_slice_releases_mask_and_draw_on_cancellation_and_text_limit(self):
        self._check_lettering_failures(lambda plan: F.render_slice(plan, 320, 0, 510))

    def test_panel_releases_artwork_and_draw_on_cancellation_and_text_limit(self):
        self._check_lettering_failures(lambda plan: plan.render_panel("a"))

    def test_retained_gradient_failure_releases_its_local_brush(self):
        stop = RuntimeError("gradient sample")
        with mock.patch.object(R.BD, "sample", side_effect=stop):
            error = self._failed_render(
                lambda plan: plan.render_region((0, 0, 320, 510)), RuntimeError, before_panels=True
            )
        self.assertIs(error, stop)

    def test_retained_glyph_failure_releases_pillow_draw_in_regions_and_panels(self):
        self.ep.strip.lettering = self.ep.strip.lettering[:1]
        for render in (
            lambda plan: plan.render_region((0, 0, 320, 510)),
            lambda plan: plan.render_panel("a"),
        ):
            stop = RuntimeError("rasterize glyph")
            with mock.patch.object(ImageFont.FreeTypeFont, "getmask2", side_effect=stop):
                error = self._failed_render(render, RuntimeError)
            self.assertIs(error, stop)

    def test_title_interruption_releases_region_and_sample_row(self):
        stop = InterruptedError("title colour")
        with mock.patch.object(R.BD, "ink_for", side_effect=stop):
            error = self._failed_render(
                lambda plan: plan.render_region((20, 0, 320, 510), lettering=False),
                InterruptedError,
            )
        self.assertIs(error, stop)

    def test_odd_panel_origin_does_not_reround_fractional_lettering(self):
        self.ep.strip.panel_boxes["a"] = (21, 181, 301, 511)
        self.ep.strip.lettering = [
            LetteringLayer(
                panel_id="a", text="Rain", box=(80.5, 224.5, 240.5, 322.5), tail_to=(196.5, 388.5)
            )
        ]
        _, _, strip, full = ES.render_snapshot(self.ctx, self.series, self.ep)
        _, _, _, bare = ES.render_snapshot(self.ctx, self.series, self.ep, panel_images=True)
        with (
            full,
            bare,
            full.crop(strip.panel_boxes["a"]) as expected,
            R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot,
            snapshot.render_panel("a") as actual,
        ):
            self.assertEqual(actual.tobytes(), expected.tobytes())
            for pid, panel in ES.panel_crops(self.ep, strip, bare):
                with panel:
                    if pid == "a":
                        self.assertEqual(panel.tobytes(), expected.tobytes())

    def test_sfx_at_half_pixels_align_across_odd_panel_and_slice_origins(self):
        box = self.ep.strip.panel_boxes["a"] = (21, 181, 301, 511)
        self.ep.strip.lettering = [
            LetteringLayer(kind="sfx", panel_id="a", text="BOOM", box=(80.5, 305.5, 240.5, 399.5))
        ]

        # An even sprite puts both coordinates exactly on a tie, independent of installed fonts.
        def sprite(*args):
            return Image.new("RGBA", (58, 40), "red")

        with mock.patch.object(LT, "render_sfx", side_effect=sprite):
            _, _, strip, full = ES.render_snapshot(self.ctx, self.series, self.ep)
            _, _, _, bare = ES.render_snapshot(self.ctx, self.series, self.ep, panel_images=True)
            with (
                full,
                bare,
                full.crop(box) as expected,
                R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot,
                snapshot.render_region(box) as region,
                snapshot.render_panel("a") as panel,
                snapshot.render_panel_with_lettering("a") as expanded,
            ):
                for image in (region, panel, expanded):
                    self.assertEqual(image.tobytes(), expected.tobytes())
                for pid, crop in ES.panel_crops(self.ep, strip, bare):
                    with crop:
                        if pid == "a":
                            self.assertEqual(crop.tobytes(), expected.tobytes())

    def test_regions_and_standalone_panels_match_full_composition(self):
        _, _, strip, full = ES.render_snapshot(self.ctx, self.series, self.ep)
        _, _, _, unlettered = ES.render_snapshot(self.ctx, self.series, self.ep, panel_images=True)
        with full, unlettered, R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot:
            self.assertTrue(snapshot.bounded)
            for top, bottom in ((0, 120), (120, 500), (500, 780), (780, strip.height)):
                with snapshot.render_region((0, top, strip.width, bottom)) as actual:
                    with full.crop((0, top, strip.width, bottom)) as expected:
                        self.assertEqual(actual.tobytes(), expected.tobytes())
            for pid, expected in ES.panel_crops(self.ep, strip, unlettered):
                with expected, snapshot.render_panel(pid) as actual:
                    self.assertEqual(actual.size, expected.size)
                    self.assertEqual(actual.tobytes(), expected.tobytes())

    def test_tiny_frameless_panels_keep_their_centres_in_strips_and_crops(self):
        self.ep.strip.lettering = []
        for saved, expected in (
            ((1.5, 181.5, 2.5, 182.5), (2, 182, 3, 183)),
            ((80, 180, 240, 196), (80, 180, 240, 196)),
            ((20, 180, 27, 220), (20, 180, 27, 220)),
        ):
            with self.subTest(saved=saved):
                self.ep.strip.panel_boxes["a"] = saved
                _, _, strip, full = ES.render_snapshot(self.ctx, self.series, self.ep)
                self.assertEqual(strip.panel_boxes["a"], expected)
                self.assertEqual(self.ep.strip.panel_boxes["a"], saved)
                with full, R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot:
                    with full.crop(expected) as crop, snapshot.render_panel("a") as actual:
                        self.assertEqual(actual.size, crop.size)
                        self.assertEqual(actual.tobytes(), crop.tobytes())
                        centre = actual.getpixel((actual.width // 2, actual.height // 2))
                        track = full.getpixel((0, expected[1] + actual.height // 2))
                        self.assertNotEqual(centre, track)

    def test_streamed_png_zip_pdf_and_html(self):
        with R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot:
            F.write_export(snapshot, "long", "long", self.path)
            with (
                Image.open(self.path) as png,
                snapshot.render_region((0, 0, 320, 1300)) as expected,
            ):
                self.assertEqual(png.tobytes(), expected.tobytes())
            for fmt in ("slices", "pdf", "html"):
                progress = []
                F.write_export(
                    snapshot,
                    fmt,
                    "webtoon",
                    self.path,
                    progress=lambda done, total: progress.append((done, total)),
                )
                self.assertEqual(progress[-1][0], progress[-1][1])
                if fmt == "slices":
                    with zipfile.ZipFile(self.path) as z:
                        manifest = json.loads(z.read("manifest.json"))
                        self.assertEqual(len(manifest["files"]), manifest["count"])
                        self.assertEqual(sum(f["height"] for f in manifest["files"]), 3250)
                elif fmt == "pdf":
                    data = self.path.read_bytes()
                    self.assertEqual(len(re.findall(rb"/Type /Page\s", data)), progress[-1][1])
                    start = int(re.search(rb"startxref\n(\d+)", data)[1])
                    self.assertEqual(data[start : start + 4], b"xref")
                else:
                    self.assertIn("data:image/jpeg;base64,", self.path.read_text(encoding="utf-8"))

    def test_download_keeps_episode_suffix_and_slice_manifest_keeps_original_names(self):
        series = "《雨停以后》 · " + "长街的老邮局" * 13
        title = series + "_第27话 · 📮完结"
        with (
            R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot,
            snapshot.render_region((0, 0, 320, 1300)) as image,
        ):
            for fmt, quality, suffix in (
                ("long", None, ".png"),
                ("long", 88, ".jpg"),
                ("slices", None, "_webtoon.zip"),
                ("pdf", None, ".pdf"),
                ("html", None, ".html"),
            ):
                with self.subTest(suffix=suffix):
                    data, mime, name = X.export(
                        image, snapshot.strip, fmt, title=title, quality=quality
                    )
                    self.assertEqual(
                        F.write_export(
                            snapshot, fmt, "webtoon", self.path, title=title, quality=quality
                        ),
                        (mime, name),
                    )
                    self.assertTrue(name.startswith("《雨停以后》 · "))
                    self.assertTrue(name.endswith("_第27话 · 📮完结" + suffix))
                    self.assertLessEqual(len(name.encode()), 220)
                    self.assertNotEqual(name, X.episode_filename(series + "_第26话 · 远行", suffix))
                    if fmt == "slices":
                        first = ("_雨停以后____" + "长街的老邮局" * 13)[:60] + "_001.jpg"
                        for source in (io.BytesIO(data), self.path):
                            with zipfile.ZipFile(source) as archive:
                                manifest = json.loads(archive.read("manifest.json"))
                                self.assertEqual(manifest["files"][0]["name"], first)
                                self.assertIn(first, archive.namelist())

    def test_noninteger_scaled_slices_match_global_sampling(self):
        _, _, strip, full = ES.render_snapshot(self.ctx, self.series, self.ep)
        with full, R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot:
            with full.resize(
                (437, round(full.height * 437 / full.width)), Image.Resampling.LANCZOS
            ) as expected:
                with F.render_slice(snapshot, 437, 413, 1007) as actual:
                    with expected.crop((0, 413, 437, 1007)) as region:
                        # Pillow's fractional box path can round a filter coefficient by one.
                        differences = [
                            abs(a - b) for a, b in zip(actual.tobytes(), region.tobytes())
                        ]
                        self.assertLessEqual(max(differences), 1)

    def test_long_strip_bounds_allocations_and_cancel_removes_partial(self):
        ep = self.ep.model_copy(deep=True)
        ep.strip.height = 100_000
        ep.strip.lettering = []
        sizes = []
        new = Image.new

        def allocated(mode, size, *args, **kwargs):
            sizes.append(size)
            return new(mode, size, *args, **kwargs)

        with R.prepare_snapshot(self.ctx, self.series, ep) as snapshot:
            with (
                mock.patch.object(Image, "new", side_effect=allocated),
                mock.patch.object(SP, "render", side_effect=AssertionError("full render")),
            ):
                F.write_export(snapshot, "long", "long", self.path)
            self.assertLessEqual(max(w * h for w, h in sizes), 320 * 512)

            def stop(done, total):
                raise RuntimeError("cancelled")

            with self.assertRaisesRegex(RuntimeError, "cancelled"):
                F.write_export(snapshot, "long", "long", self.path, progress=stop)
            self.assertFalse(self.path.exists())

    def test_custom_layout_is_called_and_marked_unbounded(self):
        calls = []

        def custom(*args, **kwargs):
            calls.append(1)
            return SP.layout(*args, **kwargs)

        self.ctx.registry.register(
            "layout", "strip.default", custom, replace=True, source="test:custom-layout"
        )
        with R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot:
            self.assertFalse(snapshot.bounded)
            with snapshot.render_panel("a") as image:
                self.assertGreater(image.width, 0)
        self.assertEqual(calls, [1])

    def test_stale_layout_matches_and_saved_geometry_loads_images_lazily(self):
        ep = self.ep.model_copy(deep=True)
        ep.strip = Strip(width=320)
        ep.panels[0].dialogues = [Dialogue(text="Hello there"), Dialogue(text="Next", bridge=True)]
        _, _, expected_strip, full = ES.render_snapshot(self.ctx, self.series, ep)
        with full, R.prepare_snapshot(self.ctx, self.series, ep) as snapshot:
            exclude = {"lettering": {"__all__": {"id"}}}
            self.assertEqual(
                snapshot.strip.model_dump(exclude=exclude),
                expected_strip.model_dump(exclude=exclude),
            )
            with snapshot.render_region((0, 0, 320, full.height)) as image:
                self.assertEqual(image.tobytes(), full.tobytes())
        with mock.patch.object(self.ctx.assets, "read", wraps=self.ctx.assets.read) as read:
            with R.prepare_snapshot(self.ctx, self.series, self.ep) as snapshot:
                self.assertEqual(read.call_count, 0)
                with snapshot.render_region((0, 180, 320, 300)):
                    pass
                self.assertEqual(read.call_count, 1)

    def test_many_panels_release_previous_image_and_pdf_closes_iterator_on_cancel(self):
        ep = self.ep.model_copy(deep=True)
        asset = ep.takes[0].asset_id
        ep.panels = [Panel(id=str(i), order=i) for i in range(120)]
        ep.takes = [Take(panel_id=p.id, asset_id=asset, status="adopted") for p in ep.panels]
        ep.strip = Strip(
            width=320,
            height=120_500,
            panel_boxes={
                p.id: (0, 200 + i * 1000, 320, 1000 + i * 1000) for i, p in enumerate(ep.panels)
            },
        )
        with R.prepare_snapshot(self.ctx, self.series, ep) as snapshot:
            previous = None
            for panel in ep.panels:
                current = snapshot.images[panel.id]
                if previous:
                    with self.assertRaises(ValueError):
                        previous.getpixel((0, 0))
                previous = current
        released = []

        def images():
            try:
                yield Image.new("RGB", (20, 30), "red")
                yield Image.new("RGB", (20, 30), "blue")
            finally:
                released.append(True)

        def cancel(done):
            raise RuntimeError("cancelled")

        with self.assertRaisesRegex(RuntimeError, "cancelled"):
            F.write_pdf(images(), self.path, progress=cancel)
        self.assertEqual(released, [True])

    def test_overlapping_panels_and_outside_canvas_match_crop(self):
        ep = self.ep.model_copy(deep=True)
        ep.strip.panel_boxes = {"a": (-20, -30, 210, 330), "b": (140, 210, 400, 470)}
        _, _, strip, full = ES.render_snapshot(self.ctx, self.series, ep, panel_images=True)
        with full, R.prepare_snapshot(self.ctx, self.series, ep) as snapshot:
            for pid, expected in ES.panel_crops(ep, strip, full):
                with expected, snapshot.render_panel(pid) as actual:
                    self.assertEqual(actual.tobytes(), expected.tobytes())
