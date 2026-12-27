"""P5: album template engine (port of the legacy 画册模板) and HTML album export."""

from __future__ import annotations

import json
import re
import unittest
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote

from PIL import Image

from mio_server.album.build import data_url, palette
from mio_server.album.readers import AlbumReader, builtin_reader
from mio_server.album.render import AlbumOptions, Book, Frame, render_album
from mio_server.album.templates import (
    AlbumTemplate,
    TemplateError,
    builtin_templates,
    parse_template,
)

from .api_harness import ApiCase

BUILTIN = Path(__file__).resolve().parents[1] / "mio_server" / "album" / "builtin"
MINIMAL = (
    "<!DOCTYPE html><html><head><title>{{title}}</title></head><body>"
    "{{#books}}<section data-cc-book><div data-cc-pages>{{#frames}}"
    '<figure data-cc-frame><img src="{{image}}"><figcaption data-cc-caption>{{caption}}'
    "</figcaption></figure>{{/frames}}</div></section>{{/books}}</body></html>"
)


def books() -> list[Book]:
    red = data_url(Image.new("RGB", (64, 96), "#c0392b"), 1400)
    blue = data_url(Image.new("RGB", (64, 96), "#2e86de"), 1400)
    first = [
        Frame(red, name="第 1 格", caption="<b>{{title}}</b> & 你好", prompt="1girl, rain"),
        Frame(blue, name="第 2 格", caption="林：走吧"),
        Frame(red, name="第 3 格"),  # same image → one shared asset
    ]
    return [Book("雨夜", first, synopsis="便利店"), Book("第二话", [Frame("", name="第 1 格")])]


def metadata(doc: str) -> dict:
    raw = re.search(r'<script id="mio-album-data" type="application/json">(.*?)</script>', doc)
    return json.loads(raw.group(1))


def adopt_two_frames(case: ApiCase, episode: dict) -> dict:
    # Export contracts need multiple pages, not all twelve frames from the script fixture.
    # Keep the real render/store/adopt path within drain's budget on slower CI disks.
    trimmed = case.ctx.store.update_episode(
        episode["id"], lambda ep: setattr(ep, "panels", ep.ordered_panels()[:2])
    )
    case.assertEqual(len(trimmed.panels), 2)
    return case.adopt_all(trimmed.model_dump(mode="json"))


class TemplateTests(unittest.TestCase):
    def test_builtin_reader_starts_with_content_without_duplicate_cropped_cover(self):
        class Document(HTMLParser):
            def __init__(self):
                super().__init__()
                self.images = []
                self.classes = set()

            def handle_starttag(self, tag, attrs):
                attrs = dict(attrs)
                self.classes.update(attrs.get("class", "").split())
                if tag == "img":
                    self.images.append(attrs)

        for tpl in builtin_templates():
            if tpl.id in ("mio-fit", "export-seamless"):
                continue
            with self.subTest(tpl.id):
                doc = render_album(tpl, books(), AlbumOptions(signature="Author signature"))
                parsed = Document()
                parsed.feed(doc)
                # Each image is an actual frame; no extra first image is enlarged into a cover.
                self.assertEqual(len(parsed.images), 4)
                self.assertTrue(all("data-mio-asset" in image for image in parsed.images))
                self.assertTrue(
                    parsed.classes.isdisjoint(
                        {"edition-cover", "edition-opening", "edition-end", "ag-cover", "ag-mast"}
                    )
                )
                self.assertIn("Author signature", doc)
                self.assertIn("便利店", doc)
                self.assertIn("height:auto;max-width:100%;max-height:none;object-fit:contain", doc)

    def test_custom_template_keeps_its_explicit_cover_and_crop_style(self):
        custom = MINIMAL.replace(
            "<section data-cc-book>",
            '<section data-cc-book><img class="my-cover" src="{{coverImage}}" '
            'style="height:200px;object-fit:cover">',
        )
        tpl = parse_template({"id": "my-cover", "title": "Custom cover", "html": custom})
        doc = render_album(tpl, books())
        self.assertIn('class="my-cover"', doc)
        self.assertIn('style="height:200px;object-fit:cover"', doc)

    def test_every_builtin_renders_offline_and_safely(self):
        templates = builtin_templates()
        self.assertEqual(len(templates), 18)
        for tpl in templates:
            with self.subTest(tpl.id):
                doc = render_album(tpl, books(), AlbumOptions(show_prompts=True, signature="Mio"))
                self.assertNotIn("{{", doc.split('<script id="mio-album-data"')[0])
                if "{{caption}}" in tpl.html:  # captions are escaped, braces too
                    self.assertNotIn("<b>{{title}}", doc)
                    self.assertIn("&lt;b&gt;&#123;&#123;title&#125;&#125;", doc)
                nonce = re.search(r"script-src 'nonce-([0-9a-f]+)'", doc).group(1)
                self.assertIn(f'<script nonce="{nonce}">', doc)
                self.assertNotIn("http://", doc.split("</head>")[0].replace("http://www.w3", ""))
                self.assertIn(f'data-layout="{tpl.layout}"', doc)
                meta = metadata(doc)
                self.assertEqual(meta["schema"], "mio.album-html.v1")
                steps = meta["books"][0]["album"]["steps"]
                self.assertEqual(steps[0]["image"], steps[2]["image"])
                self.assertEqual(meta["books"][1]["album"]["steps"][0]["image"], "")
                key = steps[1]["image"]["$mioImage"]
                self.assertEqual(len(re.findall(f'data-mio-asset="{key}"', doc)), 1)

    def test_three_curated_builtin_styles_are_distinct_and_v1_compatible(self):
        expected = {
            "export-monograph": ("gallery", "双栏作品铭牌", "典藏画集 · Monograph"),
            "export-nocturne": ("cinema", "影展字幕", "暗房放映 · Nocturne"),
            "export-folio": ("folio", "中缝光影", "精装对页 · Folio"),
            "export-tideline": ("gallery", "一页一图", "海盐札记 · Tideline"),
            "export-color-issue": ("editorial", "独立漫画刊", "赤字刊 · Color Issue"),
            "export-blue-hour": ("cinema", "海玻璃色刻度", "蓝时 · Blue Hour"),
        }
        templates = {template.id: template for template in builtin_templates()}
        self.assertEqual(
            set(templates),
            {
                *expected,
                "mio-fit",
                "export-seamless",
                "export-zine",
                "export-contact-sheet",
                "export-midnight",
                "export-infinite",
                "export-diorama",
                "export-constellation",
                "export-cabinet",
                "export-kaleidoscope",
                "export-fleur",
                "export-proof",
            },
        )
        for template_id, (layout, marker, title) in expected.items():
            with self.subTest(template_id):
                template = templates[template_id]
                self.assertEqual(template.formatVersion, 1)
                self.assertEqual(template.layout, layout)
                self.assertIn(marker, template.description)
                self.assertIn("text-wrap:balance", template.html)
                self.assertIn("width:8px;height:8px", template.html)
                self.assertIn(
                    "height:auto;max-width:100%;max-height:none;object-fit:contain", template.html
                )
                self.assertNotIn("<script", template.html.lower())
                self.assertIn("{{#books}}", template.html)
                self.assertIn("{{#frames}}", template.html)
                self.assertIn("{{image}}", template.html)
                self.assertEqual(template.title, title)
                rendered = render_album(template, books())
                self.assertIn("mio-album-data", rendered)
                self.assertIn("mio.album-html.v1", rendered)

    def test_curated_template_controls_keep_defaults_and_render_safely(self):
        base = next(tpl for tpl in builtin_templates() if tpl.id == "export-monograph")
        legacy = AlbumTemplate.model_validate(
            {**base.model_dump(), "options": {"accent": base.options.accent}}
        )
        self.assertEqual(legacy.options.subtitle, "")
        self.assertFalse(legacy.options.cover_crop)
        self.assertEqual(legacy.options.cover_focal_x, 50)
        self.assertEqual(legacy.options.cover_focal_y, 50)
        self.assertTrue(legacy.options.chapter_header)
        original = render_album(legacy, books())
        self.assertNotIn('class="edition-cover"', original)
        self.assertIn('class="chapter-header">', original)

        tuned = legacy.model_copy(
            update={
                "options": legacy.options.model_copy(
                    update={
                        "subtitle": "<em>暮色与来信</em>",
                        "cover_crop": True,
                        "cover_focal_x": 24,
                        "cover_focal_y": 76,
                        "chapter_header": False,
                    }
                )
            }
        )
        rendered = render_album(tuned, books())
        self.assertIn("&lt;em&gt;暮色与来信&lt;/em&gt;", rendered)
        self.assertNotIn("<em>暮色与来信</em>", rendered)
        self.assertIn('class="edition-cover"', rendered)
        self.assertIn("object-position:24% 76%", rendered)
        self.assertIn(".chapter-header{display:none!important}", rendered)

    def test_captions_and_prompts_can_be_hidden(self):
        tpl = parse_template({"id": "mini", "title": "迷你", "html": MINIMAL})
        doc = render_album(tpl, books(), AlbumOptions(show_captions=False))
        self.assertNotIn("林：走吧", doc)
        self.assertNotIn("1girl", doc)

    def test_author_controls_apply_to_direct_exports_without_changing_inputs(self):
        probe = MINIMAL.replace(
            "<body>", "<body><p>{{signature}}|{{themeColor}}|{{frameBorder}}</p>"
        )
        base = {"id": "fixed", "title": "Fixed", "html": probe}
        opts = AlbumOptions(show_prompts=True, signature="private", theme_color="#123456", border=6)
        tpl = parse_template({**base, "controls": []})
        doc = render_album(tpl, books(), opts)
        self.assertIn(f"<p>|{tpl.options.accent}|0</p>", doc)
        self.assertNotIn("林：走吧", doc)
        self.assertNotIn("1girl", doc)
        self.assertIn("private|#123456|6", render_album(parse_template(base), books(), opts))
        for invalid in (
            {"controls": ["border", "border"]},
            {"controls": ["position"]},
            {"reader": "../unknown.js"},
        ):
            with self.assertRaises(TemplateError):
                parse_template({**base, **invalid})
        with self.assertRaises(ValueError):
            AlbumReader("hello</ScRiPt>")

    def test_validation(self):
        base = {"id": "t", "title": "T", "html": MINIMAL}
        parse_template(base)
        for broken in (
            MINIMAL.replace("</body>", "<script>alert(1)</script></body>"),
            MINIMAL.replace("{{image}}", "x"),
            MINIMAL.replace("{{#books}}", "").replace("{{/books}}", ""),
        ):
            with self.assertRaises(TemplateError):
                parse_template({**base, "html": broken})
        with self.assertRaises(TemplateError):
            parse_template({**base, "assets": {"bg": "https://example.com/x.png"}})

    def test_requires_actual_ordered_document_tags(self):
        base = {"id": "t", "title": "T", "html": MINIMAL}
        for broken in (
            MINIMAL.replace("<head>", "").replace("</head>", ""),
            MINIMAL.replace("<head>", "<!-- <head>").replace("</head>", "</head> -->"),
            MINIMAL.replace("<body>", "").replace("</body>", ""),
            MINIMAL.replace("<head>", "<p>before head</p><head>"),
        ):
            with self.subTest(html=broken):
                with self.assertRaises(TemplateError):
                    parse_template({**base, "html": broken})
                stored = AlbumTemplate.model_validate({**base, "html": broken})
                with self.assertRaises(ValueError):
                    render_album(stored, books())

    def test_injects_csp_and_reader_at_actual_document_tags(self):
        custom = (
            MINIMAL.replace("<head>", "<!-- <head></head> -->\n<HEAD data-note='>'>")
            .replace("{{title}}", "A title with a literal </head> marker")
            .replace("</head>", "</head >")
            .replace("</body>", "<!-- </body> -->\n</body >")
        )
        tpl = parse_template({"id": "case", "title": "T", "html": custom})
        doc = render_album(tpl, books())
        self.assertIn("<!-- <head></head > -->\n<HEAD data-note='>'><meta http-equiv=", doc)
        self.assertIn("<title>A title with a literal </head > marker</title>", doc)
        self.assertIn("</style></head ><body data-layout=", doc)
        self.assertIn("<!-- </body> -->\n<script nonce=", doc)
        self.assertIn("</script></body ></html>", doc)
        nonce = re.search(r"script-src 'nonce-([0-9a-f]+)'", doc).group(1)
        self.assertIn(f'<script nonce="{nonce}">', doc)
        self.assertEqual(metadata(doc)["schema"], "mio.album-html.v1")

    def test_palette_is_dominant_first(self):
        im = Image.new("RGB", (40, 40), "#ffffff")
        im.paste(Image.new("RGB", (40, 10), "#000000"), (0, 0))
        self.assertEqual(palette(im)[0], "#ffffff")


class AlbumApiTests(ApiCase):
    def test_scoped_reader_and_author_controls_survive_frozen_export(self):
        _, ep = self.make_episode()
        ep = adopt_two_frames(self, ep)
        body = {
            "episode_ids": [ep["id"]],
            "template_id": "export-midnight",
            "show_prompts": True,
            "signature": "海风",
            "include_source_data": True,
        }
        doc = self.ok(self.client.post("/api/export/album", json=body)).text
        self.assertIn(builtin_reader("midnight").script, doc)
        self.assertIn('id="author">海风', doc)
        self.assertNotIn("coach.webp", doc)
        self.assertNotIn("mio-spooled-", doc)
        payload = metadata(doc)
        self.assertNotIn("prompt", payload["books"][0]["album"]["steps"][0])
        self.assertIn("prompt", payload["sourceData"]["books"][0]["frames"][0])

        draft = {
            "id": "demo",
            "title": "Demo",
            "html": MINIMAL,
            "reader": "demo",
            "controls": [],
            "script": "never_from_a_draft()",
        }
        body["template"] = draft
        self.assertEqual(self.client.post("/api/export/album", json=body).status_code, 400)
        reader = AlbumReader("document.body.dataset.mode = 'travel'", "figure{margin:0}")
        self.ctx.registry.register(
            "album_reader", "demo", reader, source="ext:test", digest=reader.digest
        )
        custom = self.ok(self.client.post("/api/export/album", json=body)).text
        self.assertIn(reader.script, custom)
        self.assertIn(reader.style, custom)
        self.assertNotIn("never_from_a_draft", custom)
        self.assertNotIn("mountStation(", custom)
        self.assertNotIn(reader.script, doc)
        self.ctx.registry.register(
            "album_reader", "demo", reader, source="ext:test", replace=True, contract=2
        )
        for endpoint in ("/api/export/album", "/api/export/jobs/album"):
            self.assertEqual(self.client.post(endpoint, json=body).status_code, 400)

    def test_export_album_lettered_and_raw(self):
        _, ep = self.make_episode()
        ep = adopt_two_frames(self, ep)
        title = "雨夜合集" * 25 + " · 最后一卷"
        body = {"episode_ids": [ep["id"]], "template_id": "export-monograph", "title": title}
        res = self.ok(self.client.post("/api/export/album", json=body))
        self.assertIn("text/html", res.headers["content-type"])
        name = unquote(res.headers["content-disposition"].split("filename*=UTF-8''")[1])
        self.assertLessEqual(len(name.encode()), 220)
        self.assertTrue(name.startswith("雨夜合集"))
        self.assertTrue(name.endswith("最后一卷_export-monograph.html"))
        doc = res.text
        self.assertIn(title, doc)
        panels = len(ep["panels"])
        steps = metadata(doc)["books"][0]["album"]["steps"]
        self.assertEqual(len(steps), panels)
        self.assertTrue(all(s["image"] for s in steps))
        raw = self.ok(self.client.post("/api/export/album", json={**body, "lettered": False}))
        self.assertIn("data:image/jpeg;base64,", raw.text)
        missing = self.client.post("/api/export/album", json={**body, "template_id": "nope"})
        self.assertEqual(missing.status_code, 404)
        # 模板工作室: an unsaved draft previews without being stored; broken drafts are refused.
        draft = {
            "id": "draft",
            "title": "草稿",
            "html": MINIMAL.replace("<body>", "<body>草稿标记"),
        }
        inline = self.ok(self.client.post("/api/export/album", json={**body, "template": draft}))
        self.assertIn("草稿标记", inline.text)
        self.assertNotIn(
            "draft", {t["id"] for t in self.ok(self.client.get("/api/album-templates"))}
        )
        bad = {**draft, "html": MINIMAL.replace("{{image}}", "")}
        self.assertEqual(
            self.client.post("/api/export/album", json={**body, "template": bad}).status_code, 400
        )

    def test_book_text_uses_album_variables_like_legacy(self):
        """The cover resolves {变量} in the synopsis (unknown names are blanked for readers), 主演 is
        the preset's 展示名, and — like legacy books — the cover title is the album's own name
        while CHAPTER shows the story's."""
        series, ep = self.make_episode()
        self.ctx.store.update_series(
            series["id"],
            lambda s: setattr(s, "variables", {"character_display_name": "七海", "style": "水彩"}),
        )
        self.ctx.store.update_episode(
            ep["id"],
            lambda e: setattr(e, "synopsis", "{character_display_name}的夏天，{style}，{unknown}"),
        )
        probe = MINIMAL.replace(
            "<section data-cc-book>",
            "<section data-cc-book><p id=probe>{{title}}|{{storyTitle}}|{{synopsis}}|{{characterName}}</p>",
        )
        body = {
            "episode_ids": [ep["id"]],
            "template": {"id": "probe", "title": "探针", "html": probe},
        }
        doc = self.ok(self.client.post("/api/export/album", json=body)).text
        text = re.search(r"<p id=probe>(.*?)</p>", doc).group(1)
        title, story, synopsis, starring = text.split("|")
        self.assertEqual(title, "雨夜便利店")
        self.assertEqual(story, ep["title"])
        self.assertEqual(synopsis, "七海的夏天，水彩")
        self.assertEqual(starring, "七海")
        self.assertEqual(metadata(doc)["books"][0]["album"]["synopsis"], "七海的夏天，水彩")

    def test_shelf_card_carries_the_resolved_synopsis(self):
        """画册集 shows the album's 简介 (legacy ``book.synopsis``) with the album variables applied."""
        series, ep = self.make_episode()
        self.ctx.store.update_series(
            series["id"], lambda s: setattr(s, "variables", {"character_display_name": "七海"})
        )
        self.ctx.store.update_episode(
            ep["id"], lambda e: setattr(e, "synopsis", "{character_display_name}的夏天、{unknown}")
        )
        cards = {c["id"]: c for c in self.ok(self.client.get("/api/series"))}
        self.assertEqual(cards[series["id"]]["synopsis"], "七海的夏天")

    def test_template_import_list_delete(self):
        listed = {t["id"]: t for t in self.ok(self.client.get("/api/album-templates"))}
        self.assertEqual(listed["export-folio"]["layout"], "folio")
        legacy = json.loads((BUILTIN / "export-monograph.json").read_text(encoding="utf-8"))
        legacy_copy = {**legacy, "id": "my-paper", "title": "我的纸本"}
        created = self.ok(self.client.post("/api/album-templates", json=legacy_copy), 201)
        self.assertEqual(created["source"], "user")
        full = self.ok(self.client.get("/api/album-templates/my-paper"))
        self.assertEqual(full["html"], legacy["html"])
        clash = self.client.post("/api/album-templates", json=legacy)  # builtin id
        self.assertEqual(clash.status_code, 400)
        self.assertEqual(
            self.client.delete("/api/album-templates/export-monograph").status_code, 400
        )
        self.ok(self.client.delete("/api/album-templates/my-paper"), 204)
        self.assertNotIn(
            "my-paper", {t["id"] for t in self.ok(self.client.get("/api/album-templates"))}
        )


if __name__ == "__main__":
    unittest.main()


class MediaTests(unittest.TestCase):
    """The legacy「图片处理」profiles."""

    def png_with_workflow(self) -> bytes:
        import io

        from PIL import PngImagePlugin

        info = PngImagePlugin.PngInfo()
        info.add_text("workflow", '{"nodes": []}')
        info.add_text("prompt", "1girl")
        buf = io.BytesIO()
        Image.new("RGB", (32, 48), "#336699").save(buf, "PNG", pnginfo=info)
        return buf.getvalue()

    def test_clean_png_drops_metadata_and_keeps_pixels(self):
        import io

        from mio_server.album import media as M

        src = self.png_with_workflow()
        out = M.scrub(src)
        self.assertIn(b"workflow", src)
        self.assertNotIn(b"workflow", out)
        with Image.open(io.BytesIO(src)) as a, Image.open(io.BytesIO(out)) as b:
            self.assertEqual(a.convert("RGB").tobytes(), b.convert("RGB").tobytes())
            self.assertEqual(b.info.get("prompt"), None)

    def test_clean_jpeg_and_webp_drop_exif(self):
        import io

        from mio_server.album import media as M

        exif = Image.Exif()
        exif[0x010E] = "workflow-secret"  # ImageDescription
        for fmt in ("JPEG", "WEBP"):
            with self.subTest(fmt):
                buf = io.BytesIO()
                Image.new("RGB", (40, 40), "#aa3355").save(buf, fmt, exif=exif.tobytes())
                src = buf.getvalue()
                self.assertIn(b"workflow-secret", src)
                out = M.scrub(src)
                self.assertNotIn(b"workflow-secret", out)
                with Image.open(io.BytesIO(out)) as im:
                    im.load()
                    self.assertEqual(im.size, (40, 40))

    def test_profiles(self):
        from mio_server.album import media as M

        src = self.png_with_workflow()
        im = Image.new("RGB", (3000, 1000), "#ffffff")
        stats = M.Stats("clean")
        data, mime = M.process("clean", original=src, image=im, stats=stats)
        self.assertEqual((mime, stats.scrubbed), ("image/png", 1))
        self.assertNotIn(b"workflow", data)
        data, mime = M.process("archive", original=src, image=im, stats=stats)
        self.assertEqual(data, src)
        data, mime = M.process("publish", original=src, image=im, stats=stats)
        self.assertEqual(mime, "image/webp")
        import io

        with Image.open(io.BytesIO(data)) as out:
            self.assertEqual(max(out.size), M.PUBLISH_MAX_SIDE)
        data, mime = M.process("clean", original=None, image=im, stats=stats)  # lettered crop
        self.assertEqual(mime, "image/png")
        self.assertEqual(json.loads(stats.header())["count"], 4)


class ExportChannelTests(ApiCase):
    def test_album_image_profiles_report_what_they_did(self):
        _, ep = self.make_episode()
        ep = adopt_two_frames(self, ep)
        body = {"episode_ids": [ep["id"]], "template_id": "export-monograph", "lettered": False}
        for profile, mime in (("clean", None), ("publish", "image/webp"), ("archive", None)):
            with self.subTest(profile):
                res = self.ok(
                    self.client.post("/api/export/album", json={**body, "image_profile": profile})
                )
                report = json.loads(res.headers["x-mio-export"])
                self.assertEqual(report["profile"], profile)
                self.assertEqual(report["count"], len(ep["panels"]))
                if mime:
                    self.assertIn(f"data:{mime};base64,", res.text)
        auto = self.ok(
            self.client.post("/api/export/album", json={**body, "image_profile": "auto"})
        )
        self.assertEqual(json.loads(auto.headers["x-mio-export"])["profile"], "clean")
        self.assertFalse(json.loads(auto.headers["x-mio-export"])["auto_compressed"])

    def test_portable_zip_and_pdf(self):
        import io
        import zipfile

        _, ep = self.make_episode()
        ep = adopt_two_frames(self, ep)
        body = {"episode_ids": [ep["id"]], "title": "雨夜"}
        res = self.ok(self.client.post("/api/export/portable", json={**body, "format": "zip"}))
        self.assertIn(".zip", res.headers["content-disposition"])
        with zipfile.ZipFile(io.BytesIO(res.content)) as archive:
            names = archive.namelist()
            self.assertIn("index.html", names)
            self.assertIn("manifest.json", names)
            images = [n for n in names if n.startswith("images/")]
            self.assertEqual(len(images), len(ep["panels"]))
            files = json.loads(archive.read("manifest.json"))["books"][0]["files"]
            self.assertEqual([entry["name"] for entry in files], images)
            for name in images:
                with Image.open(io.BytesIO(archive.read(name))) as image:
                    image.load()
                    self.assertGreater(min(image.size), 0)
        pdf = self.ok(
            self.client.post(
                "/api/export/portable", json={**body, "format": "pdf", "image_profile": "publish"}
            )
        )
        self.assertTrue(pdf.content.startswith(b"%PDF"))
        self.assertEqual(len(re.findall(rb"/Type\s*/Page\b", pdf.content)), len(ep["panels"]))
        self.assertEqual(json.loads(pdf.headers["x-mio-export"])["profile"], "publish")

    def test_slice_plan_and_quality(self):
        _, ep = self.make_episode()
        ep = adopt_two_frames(self, ep)
        plan = self.ok(self.client.get(f"/api/episodes/{ep['id']}/slices?preset=kuaikan"))
        self.assertEqual((plan["preset"], plan["width"]), ("kuaikan", 750))
        self.assertEqual(sum(plan["heights"]), plan["height"])
        self.assertGreaterEqual(len(plan["heights"]), 2)
        self.assertTrue(all(h <= 1500 for h in plan["heights"]))
        url = f"/api/episodes/{ep['id']}/export?fmt=long"
        self.assertEqual(self.ok(self.client.get(url)).headers["content-type"], "image/png")
        lossy = self.ok(self.client.get(url + "&quality=80"))
        self.assertEqual(lossy.headers["content-type"], "image/jpeg")
        lossless = self.ok(self.client.get(f"/api/episodes/{ep['id']}/export?fmt=slices&quality=0"))
        import io
        import zipfile

        names = zipfile.ZipFile(io.BytesIO(lossless.content)).namelist()
        self.assertTrue(any(n.endswith(".png") for n in names))
