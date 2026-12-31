import io
import json
import unittest
import zipfile
from contextlib import closing
from traceback import extract_tb
from unittest.mock import patch
from weakref import ref

from PIL import Image, ImageFont

from mio_server.models import Dialogue, Episode, LetteringLayer, Panel, PanelWidth, Series, Take
from mio_server.pipeline import export as X
from mio_server.pipeline import story as ST
from mio_server.pipeline import strip as SP
from mio_server.registry import Registry, RegistryError

from .api_harness import ApiCase
from .story_fixture import make_story


def project(n=6):
    series = Series(title="雨夜便利店")
    bible, episode = ST.from_story(make_story(n), series.id)
    series.bible = bible
    images = {
        p.id: Image.new("RGB", (832, 1216), (120 + i * 10, 140, 160))
        for i, p in enumerate(episode.panels)
    }
    return series, episode, images


class StripTests(unittest.TestCase):
    def test_layout_stacks_panels_with_gaps_and_modes(self):
        series, episode, images = project()
        episode.panels[0].gap_after = 300
        episode.panels[1].width_mode = PanelWidth.inset
        episode.panels[1].inset_align = "right"
        episode.panels[1].gap_after = 120
        episode.panels[2].width_mode = PanelWidth.bleed
        episode.panels[2].gap_after = 0
        episode.panels[2].aspect_ratio = "16:9"
        strip, scaled = SP.layout(series, episode, images)
        b = strip.panel_boxes
        p1, p2, p3, p4 = (b[p.id] for p in episode.ordered_panels()[:4])
        self.assertEqual(p1[0], 0)
        self.assertEqual(p2[1] - p1[3], 300)  # rhythm: custom gap
        self.assertEqual(p2[2], 800 - 24)  # inset aligned right inside the margin
        self.assertEqual(round(p2[2] - p2[0]), round(800 * 0.78))
        self.assertEqual(p3[1], p2[3])  # bleed butts the panel above …
        self.assertEqual(p4[1], p3[3])  # … and the one below
        self.assertEqual(round(p3[2] - p3[0]), 800)
        self.assertEqual(round((p3[2] - p3[0]) / (p3[3] - p3[1]), 2), round(16 / 9, 2))
        self.assertGreater(strip.height, p4[3])
        self.assertEqual(scaled[episode.panels[0].id].size, (800, 1200))

    def test_lettering_generated_and_locked_layers_kept(self):
        series, episode, images = project()
        strip, _ = SP.layout(series, episode, images)
        kinds = {l.kind.value for l in strip.lettering}
        self.assertIn("narration", kinds)
        self.assertIn("caption", kinds)  # location caption on scene change
        self.assertIn("speech", kinds)
        manual = LetteringLayer(panel_id="p02", text="手动", box=(10, 10, 200, 90), locked=True)
        episode.strip = strip.model_copy(update={"lettering": [manual]})
        strip2, _ = SP.layout(series, episode, images)
        self.assertIn(manual, strip2.lettering)
        self.assertFalse([l for l in strip2.lettering if l.panel_id == "p02" and not l.locked])

    def test_manual_boxes_survive_relayout(self):
        series, episode, images = project()
        strip, _ = SP.layout(series, episode, images)
        pid = episode.panels[0].id
        strip.manual = True
        strip.panel_boxes = {pid: (50.0, 200.0, 650.0, 1100.0)}
        episode.strip = strip
        strip2, scaled = SP.layout(series, episode, images, relayout_lettering=False)
        self.assertEqual(strip2.panel_boxes[pid], (50.0, 200.0, 650.0, 1100.0))
        self.assertEqual(scaled[pid].size, (600, 900))

    def test_automatic_margins_leave_room_for_the_picture(self):
        _, episode, _ = project(3)
        strip = episode.strip
        strip.width, strip.margin = 320, 400
        left, right, wide = episode.panels
        for panel, align in ((left, "left"), (right, "right")):
            panel.width_mode = PanelWidth.inset
            panel.inset_scale = 0.95
            panel.inset_align = align
        wide.width_mode = PanelWidth.frameless
        wide.aspect_ratio = "10:1"
        boxes, _ = SP.panel_geometry(episode, strip, {p.id for p in episode.panels})
        for panel in (left, right):
            self.assertEqual(boxes[panel.id][::2], (8, 312))
        x0, y0, x1, y1 = boxes[wide.id]
        self.assertEqual((x0, x1, y1 - y0), (96, 224, 13))
        self.assertEqual(strip.margin, 400)
        strip.width, strip.margin = 321, 24
        self.assertEqual(SP.panel_x(left, strip), (8, 313))
        self.assertEqual(SP.panel_x(wide, strip), (24, 297))

    def test_render_and_transition_background(self):
        series, episode, images = project(3)
        episode.panels[0].gap_after = 200
        episode.panels[0].transition_background = "#000000>#ffffff"
        episode.panels[0].dialogues = [Dialogue(speaker_id="lin", text="竖排测试")]
        strip, scaled = SP.layout(series, episode, images)
        strip.lettering.append(LetteringLayer(text="竖排", box=(700, 300, 760, 420), vertical=True))
        image = SP.render(series, episode, strip, scaled)
        self.assertEqual(image.size, (800, strip.height))
        p1 = strip.panel_boxes[episode.panels[0].id]
        top = image.getpixel((5, int(p1[3]) + 2))
        bottom = image.getpixel((5, int(p1[3]) + 197))
        self.assertLess(sum(top), 60)
        self.assertGreater(sum(bottom), 600)


class StripRenderLifetimeTests(unittest.TestCase):
    def setUp(self):
        self.series, self.episode, self.images = project(2)
        for image in self.images.values():
            self.addCleanup(image.close)
        inset, fade = self.episode.panels
        inset.width_mode, fade.width_mode = PanelWidth.inset, PanelWidth.frameless
        self.episode.strip.manual = True
        self.episode.strip.width = 320
        self.episode.strip.panel_boxes = {inset.id: (0, 170, 64, 234), fade.id: (32, 170, 96, 234)}
        self.strip, self.scaled = SP.layout(
            self.series, self.episode, self.images, relayout_lettering=False
        )
        self.addCleanup(self.release_scaled)
        self.mask = SP.BD.frameless_mask(self.scaled[fade.id].size)
        self.addCleanup(self.mask.close)
        self.enterContext(patch.object(SP.BD, "frameless_mask", return_value=self.mask))
        self.draws = []
        init_draw = SP.ImageDraw.ImageDraw.__init__

        def track_draw(draw, canvas, *args, **kwargs):
            init_draw(draw, canvas, *args, **kwargs)
            if canvas.mode == "RGB":
                self.canvas = canvas
                self.draws.append(ref(draw))

        self.enterContext(patch.object(SP.ImageDraw.ImageDraw, "__init__", new=track_draw))

    def release_scaled(self):
        for image in self.scaled.values():
            image.close()
        self.scaled = {}

    def test_success_closes_mask_and_paints_later_panel_over_inset_border(self):
        with closing(SP.render(self.series, self.episode, self.strip, self.scaled)) as result:
            with self.assertRaises(ValueError):
                self.mask.getpixel((0, 0))
            self.assertEqual(result.getpixel((1, 202)), (0, 0, 0))
            self.assertEqual(result.getpixel((64, 202)), self.scaled["p02"].getpixel((32, 32)))

    def failed_render(self, expected):
        # assertRaises would clear the traceback before the lifetime checks.
        try:
            SP.render(self.series, self.episode, self.strip, self.scaled)
        except expected as error:
            self.assertIsNotNone(error.__traceback__)
            for image in (self.canvas, self.mask):
                with self.assertRaises(ValueError):
                    image.getpixel((0, 0))
            self.assertTrue(all(draw() is None for draw in self.draws))
            self.assertEqual(self.scaled["p01"].getpixel((0, 0)), (120, 140, 160))
            self.assertEqual(self.images["p02"].getpixel((0, 0)), (130, 140, 160))
            return error
        self.fail("render unexpectedly succeeded")

    def test_native_paste_failure_closes_canvas_and_mask(self):
        self.scaled["p02"].close()
        self.failed_render(ValueError)

    def test_lettering_error_does_not_pin_draw_in_layer_traceback(self):
        self.strip.lettering = [LetteringLayer(text="Ink", box=(8, 170, 80, 220))]
        failure = OSError("font unavailable")
        with patch.object(SP.LT, "layer_font", side_effect=failure):
            self.assertIs(self.failed_render(OSError), failure)

    def test_retained_glyph_failure_releases_full_strip_draw(self):
        self.strip.lettering = [LetteringLayer(text="Ink", box=(8, 170, 80, 220))]
        failure = MemoryError("rasterize glyph")
        with patch.object(ImageFont.FreeTypeFont, "getmask2", side_effect=failure):
            self.assertIs(self.failed_render(MemoryError), failure)
        frames = [frame.name for frame in extract_tb(failure.__traceback__)]
        self.assertIn("draw_bubble", frames)
        self.assertIn("text", frames)

    def test_retained_title_cancellation_releases_draw_and_borrowed_images(self):
        cancelled = BaseException("cancelled")
        with patch.object(SP, "draw_titles", side_effect=cancelled):
            self.assertIs(self.failed_render(BaseException), cancelled)
        self.assertEqual(self.scaled["p02"].getpixel((0, 0)), (130, 140, 160))
        borrowed = [ref(image) for image in self.scaled.values()]
        self.release_scaled()
        self.assertTrue(all(image() is None for image in borrowed))


class SavedLetteringTests(ApiCase):
    def test_relayout_keeps_siblings_and_bridge_of_a_locked_bubble(self):
        series = self.ctx.store.create_series(Series(title="Paper boat"))
        buf = io.BytesIO()
        with Image.new("RGB", (96, 96), "white") as image:
            image.save(buf, "PNG")
        asset = self.ctx.assets.put(buf.getvalue(), source="test")
        panels = [
            Panel(
                id="p1",
                order=0,
                dialogues=[
                    Dialogue(text="Ready?"),
                    Dialogue(text="Yes!"),
                    Dialogue(text="Here we go", bridge=True),
                ],
            ),
            Panel(id="p2", order=1, dialogues=[Dialogue(text="Waiting")]),
        ]
        ep = self.ctx.store.create_episode(
            Episode(
                series_id=series.id,
                title="A voyage",
                order=0,
                panels=panels,
                takes=[Take(panel_id=p.id, asset_id=asset.id, status="adopted") for p in panels],
            )
        )
        path = f"/api/episodes/{ep.id}"
        strip = self.ok(self.client.post(path + "/strip/layout", json={}))
        edited = next(layer for layer in strip["lettering"] if layer["text"] == "Ready?")
        edited.update(locked=True, text="Set sail!")
        saved = self.ok(self.client.put(path + "/strip", json=strip))
        siblings = [layer for layer in saved["lettering"] if layer["panel_id"] == "p1"]
        self.assertEqual(len(siblings), 3)
        self.assertEqual([layer["bridge_to"] for layer in siblings if layer["bridge_to"]], ["p2"])
        self.ok(
            self.client.patch(
                path + "/panels/p2", json={"changes": {"dialogues": [{"text": "Afloat"}]}}
            )
        )

        for _ in range(2):
            relaid = self.ok(self.client.post(path + "/strip/layout", json={}))
            reopened = self.ok(self.client.get(path))["strip"]
            self.assertEqual(reopened, relaid)
            layers = reopened["lettering"]
            retained = [layer for layer in layers if layer["panel_id"] == "p1"]
            self.assertEqual(len(retained), len(siblings))
            for before, after in zip(siblings, retained, strict=True):
                for field in ("id", "locked", "text", "box", "tail_to", "bridge_to"):
                    self.assertEqual(after[field], before[field])
            other = [layer["text"] for layer in layers if layer["panel_id"] == "p2"]
            self.assertEqual(other, ["Afloat"])

        png = self.ok(self.client.get(path + "/export?fmt=long"))
        with Image.open(io.BytesIO(png.content)) as rendered:
            for layer in siblings:
                with self.subTest(text=layer["text"]):
                    area = rendered.crop(layer["box"]).convert("L")
                    self.assertLess(area.getextrema()[0], 100)


class ExportTests(unittest.TestCase):
    def setUp(self):
        series, episode, images = project(8)
        self.strip, scaled = SP.layout(series, episode, images)
        self.image = SP.render(series, episode, self.strip, scaled)

    def test_webtoon_slices_respect_limit_and_bubbles(self):
        parts = X.slice_image(self.image, self.strip, X.preset("webtoon"))
        self.assertGreater(len(parts), 3)
        self.assertTrue(all(p.width == 800 and p.height <= 1280 for p in parts))
        self.assertEqual(sum(p.height for p in parts), self.image.height)
        cuts, y = [], 0
        for p in parts[:-1]:
            y += p.height
            cuts.append(y)
        for layer in self.strip.lettering:
            self.assertFalse(any(layer.box[1] < c < layer.box[3] for c in cuts), layer.text)

    def test_tapas_rescales(self):
        parts = X.slice_image(self.image, self.strip, X.preset("tapas"))
        self.assertTrue(all(p.width == 940 and p.height <= 1880 for p in parts))

    def test_zip_long_pdf_html(self):
        data, mime, name = X.export(
            self.image, self.strip, "slices", preset_id="webtoon", title="第1话"
        )
        self.assertEqual(mime, "application/zip")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            manifest = json.loads(z.read("manifest.json"))
            self.assertEqual(manifest["count"], len(z.namelist()) - 1)
            self.assertTrue(z.namelist()[0].endswith(".jpg"))
        long_png, mime, _ = X.export(self.image, self.strip, "long")
        self.assertEqual(Image.open(io.BytesIO(long_png)).size, self.image.size)
        pdf, mime, _ = X.export(self.image, self.strip, "pdf")
        self.assertTrue(pdf.startswith(b"%PDF"))
        page, mime, name = X.export(self.image, self.strip, "html", title="<雨夜>")
        text = page.decode()
        self.assertIn("&lt;雨夜&gt;", text)
        self.assertIn("data:image/jpeg;base64,", text)
        self.assertNotIn("http://", text.replace("http://www.w3.org", ""))
        with self.assertRaises(ValueError):
            X.export(self.image, self.strip, "gif")


class RegistryTests(unittest.TestCase):
    def test_register_get_and_events(self):
        reg = Registry()
        seen = []
        reg.on("registry.changed", seen.append)

        @reg.contribute("exporter", "long", title="长图")
        def long_exporter():
            return "ok"

        self.assertIs(reg.get("exporter", "long"), long_exporter)
        self.assertEqual(seen[0]["id"], "long")
        with self.assertRaises(RegistryError):
            reg.register("exporter", "long", object())
        with self.assertRaises(RegistryError):
            reg.register("nope", "x", object())
        reg.register("exporter", "long", "v2", replace=True, source="ext.demo")
        self.assertEqual(reg.describe()["exporter"][0]["source"], "ext.demo")
        reg.unregister("exporter", "long")
        self.assertIs(reg.get("exporter", "long"), long_exporter)
        reg.unregister("exporter", "long")
        with self.assertRaises(RegistryError):
            reg.get("exporter", "long")
