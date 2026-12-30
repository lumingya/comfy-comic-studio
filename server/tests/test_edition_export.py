"""Compare real edition pixels across preview, offline HTML, PDF and PNG archives."""

import base64
import hashlib
import io
import json
import zipfile
from html.parser import HTMLParser
from unittest.mock import patch
from urllib.parse import unquote

from PIL import Image

from mio_server.album import media
from mio_server.models import (
    Dialogue,
    Episode,
    LetteringLayer,
    Panel,
    PanelOverrides,
    Series,
    Strip,
    Take,
)

from .api_harness import ApiCase
from .pdf_images import pdf_rgb_pages


class Reader(HTMLParser):
    def __init__(self, document):
        super().__init__()
        self.pages, self.art, self.zoom, self.scripts = [], [], [], []
        self.csp = ""
        self.feed(document)

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "img":
            data = base64.b64decode(values["src"].split(",", 1)[1], validate=True)
            if "data-mio-page" in values:
                self.pages.append(data)
            elif "data-mio-asset" in values:
                self.art.append(data)
        if "data-mio-art" in values:
            self.zoom.append(values["style"])
        if tag == "script":
            self.scripts.append(values)
        if tag == "meta" and values.get("http-equiv") == "Content-Security-Policy":
            self.csp = values["content"]


def pdf_images(data):
    for size, pixels in pdf_rgb_pages(data):
        yield size, hashlib.sha256(pixels).digest()


def fingerprint(data):
    with Image.open(io.BytesIO(data)) as image:
        return image.size, hashlib.sha256(image.convert("RGB").tobytes()).digest()


class EditionExportTests(ApiCase):
    template_id = "test-edition"

    def setUp(self):
        super().setUp()
        self.template = {
            "id": self.template_id,
            "title": "测试图录",
            "edition": {
                "width": 800,
                "height": 600,
                "actions": ["reorder", "zoom", "browse"],
                "pages": [
                    {
                        "frames": [
                            {"x": 10, "y": 30, "width": 380, "height": 550},
                            {"x": 410, "y": 30, "width": 380, "height": 550},
                        ]
                    }
                ],
            },
        }
        self.ok(self.client.post("/api/album-templates", json=self.template), 201)
        self.series = self.ctx.store.create_series(Series(title="纸上黄昏"))
        self.ep = Episode(series_id=self.series.id, title="第一话", order=0)
        self.colors = [(190, 15, 23), (19, 160, 27), (5, 11, 193)]
        for i, color in enumerate(self.colors):
            panel = Panel(
                order=i,
                dialogues=[Dialogue(text=f"台词{i}")],
                overrides=PanelOverrides(raw_prompt=f"SECRET-PROMPT-{i}"),
            )
            data = io.BytesIO()
            with Image.new("RGB", (80, 120), color) as image:
                image.save(data, "PNG")
            asset = self.ctx.assets.put(data.getvalue(), source="test")
            self.ep.panels.append(panel)
            self.ep.takes.append(Take(panel_id=panel.id, asset_id=asset.id, status="adopted"))
        self.ctx.store.create_episode(self.ep)
        self.body = {"episode_ids": [self.ep.id], "template_id": self.template_id}
        self.order = [2, 0, 1]
        self.ctx.store.update_series(
            self.series.id,
            lambda series: series.edition_orders.update(
                {
                    self.template_id: {
                        self.ep.id: ["removed", self.ep.panels[2].id, self.ep.panels[2].id]
                    }
                }
            ),
        )

    def album(self, **kwargs):
        return self.ok(self.client.post("/api/export/album", json={**self.body, **kwargs}))

    def test_edition_backup_is_identifiable_even_when_the_title_is_truncated(self):
        for source in (False, True):
            with self.subTest(source=source):
                response = self.album(title="云" * 105, include_source_data=source)
                filename = unquote(response.headers["Content-Disposition"]).split("''")[-1]
                marker = "-可回导" if source else ""
                self.assertTrue(filename.endswith(f"_{self.template_id}{marker}.html"))
                self.assertLessEqual(len(filename.encode()), 220)
                self.assertEqual('"sourceData"' in response.text, source)

    def test_preview_uses_the_same_positions_and_pdf_zip_and_html_share_every_rgb_pixel(self):
        # This fixture compares unlettered, solid-colour originals, including the corners.
        self.body["lettered"] = False
        preview = Reader(self.album(max_width=320).text)
        document = self.album(image_profile="auto", title="纸上黄昏").text
        offline = Reader(document)
        self.assertEqual(len(preview.pages), 2)
        self.assertEqual(len(offline.pages), 2)
        self.assertEqual(len(offline.zoom), 3)
        self.assertEqual(preview.zoom, offline.zoom)
        self.assertEqual([fingerprint(im)[0] for im in preview.pages], [(320, 240)] * 2)
        self.assertEqual(len(offline.art), 3)
        for data, index in zip(offline.art, self.order, strict=True):
            with Image.open(io.BytesIO(data)) as image:
                self.assertEqual(image.getpixel((0, 0)), self.colors[index])
        expected = list(map(fingerprint, offline.pages))
        options = {**self.body, "format": "pdf", "title": "纸上黄昏 📮"}
        pdf = self.ok(self.client.post("/api/export/portable", json=options))
        self.assertIn(
            f"纸上黄昏 📮_{self.template_id}.pdf", unquote(pdf.headers["content-disposition"])
        )
        self.assertIn(options["title"].encode("utf-16-be").hex().encode(), pdf.content)
        self.assertEqual(list(pdf_images(pdf.content)), expected)
        package = self.ok(self.client.post("/api/export/portable", json=self.body))
        with zipfile.ZipFile(io.BytesIO(package.content)) as archive:
            meta = json.loads(archive.read("manifest.json"))
            self.assertEqual(meta["template_id"], self.template_id)
            pages = meta["books"][0]["files"]
            self.assertEqual([fingerprint(archive.read(p["name"])) for p in pages], expected)
            self.assertEqual([len(p["frames"]) for p in pages], [2, 1])
            for page in pages:
                with Image.open(io.BytesIO(archive.read(page["name"]))) as image:
                    for frame in page["frames"]:
                        x, y, right, bottom = frame["box"]
                        self.assertEqual(
                            image.getpixel(((x + right) // 2, (y + bottom) // 2)),
                            self.colors[self.order[frame["index"]]],
                        )

    def test_mixed_spread_keeps_zoom_targets_relative_to_each_printed_page(self):
        data = io.BytesIO()
        with Image.new("RGB", (120, 80), self.colors[1]) as image:
            image.save(data, "PNG")
        asset = self.ctx.assets.put(data.getvalue(), source="test")
        self.ctx.store.update_episode(
            self.ep.id, lambda ep: setattr(ep.takes[1], "asset_id", asset.id)
        )
        document = self.album(template_id="export-tideline", lettered=False, max_width=320).text
        reader = Reader(document)
        self.assertEqual(
            [fingerprint(page)[0] for page in reader.pages[:2]], [(320, 427), (320, 240)]
        )
        self.assertEqual(len(reader.zoom), 3)
        # A stretched grid cell scales the landscape page's percentage targets to portrait height.
        self.assertRegex(document, r"\[data-cc-frame\]\s*\{[^}]*align-self:\s*start\b")

    def test_offline_reader_csp_privacy_and_round_trip_of_individual_art(self):
        title = '"><script>offline()</script>'
        document = self.album(image_profile="clean", title=title, show_captions=False).text
        reader = Reader(document)
        self.assertNotIn("SECRET-PROMPT-", document)
        self.assertNotIn("台词0", document)
        self.assertNotIn(title, document)
        self.assertNotIn("mio-spooled-", document)
        self.assertNotIn("sourceData", document)
        self.assertEqual(len(reader.scripts), 2)
        self.assertIn(f"script-src 'nonce-{reader.scripts[0]['nonce']}'", reader.csp)
        self.assertIn("default-src 'none'", reader.csp)
        self.assertIn("img-src data:", reader.csp)
        self.assertEqual(document.count('<button type="button" data-ag-view data-mio-zoom'), 3)
        self.assertNotIn("SECRET-PROMPT-", self.album(show_prompts=False).text)
        response = self.album(
            image_profile="clean", include_source_data=True, show_captions=False, lettered=False
        )
        result = self.ok(
            self.client.post(
                "/api/imports/album-html",
                content=response.content,
                headers={"Content-Type": "application/octet-stream"},
            ),
            201,
        )
        self.assertTrue(result["source_data_used"])
        self.assertEqual(result["imported_frames"], 3)
        restored = self.ctx.store.get_episode(result["episode_ids"][0])
        for panel, index in zip(restored.ordered_panels(), self.order, strict=True):
            self.assertEqual(panel.overrides.raw_prompt, f"SECRET-PROMPT-{index}")
            self.assertEqual(panel.dialogues[0].text, f"台词{index}")
            with Image.open(self.ctx.assets.path(restored.adopted(panel.id).asset_id)) as image:
                self.assertEqual(image.size, (80, 120))
                self.assertEqual(image.getpixel((0, 0)), self.colors[index])

    def test_frozen_delivery_keeps_deleted_template_and_order_after_changes(self):
        job = self.ok(
            self.client.post(
                f"/api/episodes/{self.ep.id}/deliverables/export",
                json={"format": "zip", "template_id": self.template_id},
            ),
            202,
        )
        self.ok(self.client.delete(f"/api/album-templates/{self.template_id}"), 204)
        self.ctx.store.update_series(self.series.id, lambda s: s.edition_orders.clear())
        self.drain({"id": job["job_id"]})
        path, _ = self.ctx.exports.result(job["job_id"])
        with zipfile.ZipFile(path) as archive:
            with Image.open(io.BytesIO(archive.read("images/001.png"))) as image:
                self.assertEqual(image.size, (800, 600))
                self.assertEqual(image.getpixel((200, 300)), self.colors[2])
        self.assertEqual(self.ctx.store.get_episode(self.ep.id).panels, self.ep.panels)

    def test_disabled_reorder_and_missing_art_do_not_create_blank_pages(self):
        self.template["edition"]["actions"] = ["zoom"]
        self.ctx.store.update_episode(self.ep.id, lambda episode: episode.takes.pop(1))
        doc = self.album(template=self.template, image_profile="clean").text
        reader = Reader(doc)
        self.assertEqual(len(reader.pages), 1)
        self.assertEqual(len(reader.zoom), 2)
        with Image.open(io.BytesIO(reader.art[0])) as first:
            self.assertEqual(first.getpixel((0, 0)), self.colors[0])
        self.ctx.store.update_episode(self.ep.id, lambda episode: episode.takes.clear())
        self.assertEqual(self.client.post("/api/export/album", json=self.body).status_code, 400)

    def test_disabled_zoom_keeps_the_interchange_images_without_lightbox_targets(self):
        self.template["edition"]["actions"] = []
        public = self.album(
            template=self.template, show_prompts=True, show_captions=True, lettered=False
        ).text
        self.assertNotIn("SECRET-PROMPT-", public)
        self.assertNotIn('"prompt":', public)
        self.assertEqual(public.count('"caption":""'), 3)
        response = self.album(
            template=self.template, image_profile="clean", include_source_data=True, lettered=False
        )
        self.assertNotIn('<button type="button" data-ag-view', response.text)
        self.assertIn('data-mio-zoom-enabled="false"', response.text)
        self.assertIn('data-mio-browse-enabled="false"', response.text)
        self.assertEqual(len(Reader(response.text).art), 3)
        result = self.ok(
            self.client.post(
                "/api/imports/album-html",
                content=response.content,
                headers={"Content-Type": "application/octet-stream"},
            ),
            201,
        )
        self.assertTrue(result["source_data_used"])
        self.assertEqual(result["imported_assets"], 3)
        self.assertEqual(result["imported_frames"], 3)

    def _assert_portable_pixels(self, reader):
        pdf = self.ok(self.client.post("/api/export/portable", json={**self.body, "format": "pdf"}))
        self.assertNotIn(b"/Info", pdf.content.rsplit(b"trailer", 1)[1])
        self.assertEqual(
            list(pdf_images(pdf.content)), [fingerprint(page) for page in reader.pages]
        )
        package = self.ok(self.client.post("/api/export/portable", json=self.body))
        with zipfile.ZipFile(io.BytesIO(package.content)) as archive:
            files = json.loads(archive.read("manifest.json"))["books"][0]["files"]
            self.assertEqual(reader.pages, [archive.read(f["name"]) for f in files])

    def test_default_lettering_is_drawn_into_pages_and_preserves_mixed_model_art(self):
        def mixed(ep):
            ep.takes[2].parameter_snapshot = {"lettering_mode": "model"}
            ep.panels[1].dialogues.clear()

        self.ctx.store.update_episode(self.ep.id, mixed)
        raw = Reader(self.album(image_profile="clean", lettered=False).text)
        rendered = Reader(self.album(image_profile="clean").text)
        self.assertEqual(rendered.art[0], raw.art[0])  # Model lettering.
        self.assertEqual(rendered.art[2], raw.art[2])  # No dialogue.
        self.assertNotEqual(rendered.pages[0], raw.pages[0])
        self.assertEqual(rendered.pages[1], raw.pages[1])
        with Image.open(io.BytesIO(rendered.art[1])) as local:
            # A solid-colour source must now contain actual ink, not just a different encoding.
            self.assertGreater(len(local.getcolors(1 << 20)), 3)
        self._assert_portable_pixels(rendered)
        saved = self.ctx.store.get_episode(self.ep.id)
        self.assertEqual(saved.strip.panel_boxes, {})
        self.assertEqual(saved.strip.lettering, [])

    def test_unowned_gutter_caption_is_rendered_once_without_mutating_the_saved_canvas(self):
        def saved_layout(ep):
            ep.takes = ep.takes[:2]
            ep.panels = ep.panels[:2]
            ep.strip = Strip(
                width=800,
                height=900,
                manual=True,
                panel_boxes={
                    ep.panels[0].id: (0, 100, 800, 360),
                    ep.panels[1].id: (0, 500, 800, 760),
                },
                lettering=[
                    LetteringLayer(
                        text="The bridge", kind="narration", box=(180, 387, 600, 462), locked=True
                    )
                ],
            )

        self.ctx.store.update_episode(self.ep.id, saved_layout)
        rendered = Reader(self.album(image_profile="clean").text)
        self.assertEqual(len(rendered.art), 2)
        with Image.open(io.BytesIO(rendered.art[0])) as first:
            self.assertGreater(first.height, 362)
            with first.crop((180, 287, 600, 362)) as caption:
                self.assertGreater(len(caption.getcolors(1 << 16)), 2)
        with Image.open(io.BytesIO(rendered.art[1])) as second:
            self.assertEqual(second.size, (800, 260))
            self.assertEqual(second.getcolors(), [(800 * 260, self.colors[1])])
        self._assert_portable_pixels(rendered)
        self.assertIsNone(self.ctx.store.get_episode(self.ep.id).strip.lettering[0].panel_id)

    def test_html_round_trip_never_typesets_baked_local_dialogue_twice(self):
        for source, deduplicate in ((False, False), (True, False), (True, True)):
            with self.subTest(source=source, deduplicate=deduplicate):
                options = {
                    "image_profile": "clean",
                    "include_source_data": source,
                    "deduplicate_captions": deduplicate,
                }
                original = self.album(**options)
                imported = self.ok(
                    self.client.post(
                        "/api/imports/album-html",
                        content=original.content,
                        headers={"Content-Type": "application/octet-stream"},
                    ),
                    201,
                )
                episode = self.ctx.store.get_episode(imported["episode_ids"][0])
                self.assertEqual(
                    [p.dialogues[0].text for p in episode.ordered_panels()],
                    [f"台词{i}" for i in self.order],
                )
                repeated = self.album(episode_ids=[episode.id], **options)
                before, after = Reader(original.text), Reader(repeated.text)
                for a, b in ((before.art, after.art), (before.pages, after.pages)):
                    self.assertEqual(list(map(fingerprint, a)), list(map(fingerprint, b)))

    def test_collection_starts_each_episode_on_a_new_sheet(self):
        ep = Episode(series_id=self.series.id, title="第二话", order=1)
        ep.panels = [Panel(order=0)]
        ep.takes = [
            Take(panel_id=ep.panels[0].id, asset_id=self.ep.takes[1].asset_id, status="adopted")
        ]
        self.ctx.store.create_episode(ep)
        options = {**self.body, "episode_ids": [ep.id, self.ep.id]}
        reader = Reader(self.album(**options, image_profile="clean").text)
        package = self.ok(self.client.post("/api/export/portable", json=options))
        with zipfile.ZipFile(io.BytesIO(package.content)) as archive:
            books = json.loads(archive.read("manifest.json"))["books"]
            self.assertEqual([book["title"] for book in books], ["第二话", "第一话"])
            names = [f["name"] for book in books for f in book["files"]]
            self.assertEqual(names, ["images/01/001.png", "images/02/001.png", "images/02/002.png"])
            self.assertEqual(reader.pages, [archive.read(name) for name in names])

    def test_auto_compression_includes_pages_and_lightbox_images(self):
        with patch.object(media, "INLINE_BUDGET", 1):
            result = self.album(image_profile="auto", include_source_data=True)
        summary = json.loads(result.headers["X-Mio-Export"])
        self.assertTrue(summary["auto_compressed"])
        reader = Reader(result.text)
        self.assertTrue(all(media.mime_of(b) == "image/webp" for b in reader.pages + reader.art))

    def test_legacy_template_remains_html_only_and_without_template_exports_originals(self):
        legacy = {**self.body, "template_id": "export-monograph"}
        self.assertNotIn('data-layout="edition"', self.album(**legacy).text)
        for route in ("portable", "jobs/portable"):
            response = self.client.post(f"/api/export/{route}", json=legacy)
            self.assertEqual(response.status_code, 400)
        original = self.ok(
            self.client.post("/api/export/portable", json={"episode_ids": [self.ep.id]})
        )
        with zipfile.ZipFile(io.BytesIO(original.content)) as archive:
            with Image.open(io.BytesIO(archive.read("images/001.png"))) as image:
                self.assertEqual(image.size, (80, 120))

    def test_builtin_print_templates_use_the_declared_page_dimensions(self):
        for template_id, pages in (
            ("export-tideline", 3),
            ("export-color-issue", 1),
            ("export-blue-hour", 1),
        ):
            with self.subTest(template=template_id):
                tpl = self.ctx.registry.get("album_template", template_id)
                reader = Reader(self.album(template_id=template_id, image_profile="clean").text)
                self.assertEqual(len(reader.pages), pages)
                self.assertEqual(len(reader.zoom), len(self.ep.panels))
                expected = [fingerprint(page) for page in reader.pages]
                self.assertEqual(
                    [s for s, _ in expected], [(tpl.edition.width, tpl.edition.height)] * pages
                )
                options = {**self.body, "template_id": template_id}
                pdf = self.ok(
                    self.client.post("/api/export/portable", json={**options, "format": "pdf"})
                )
                self.assertEqual(list(pdf_images(pdf.content)), expected)
                package = self.ok(self.client.post("/api/export/portable", json=options))
                with zipfile.ZipFile(io.BytesIO(package.content)) as archive:
                    files = json.loads(archive.read("manifest.json"))["books"][0]["files"]
                    self.assertEqual(reader.pages, [archive.read(f["name"]) for f in files])
