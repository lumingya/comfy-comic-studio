"""Reader metadata follows the rendered copy while opt-in sources keep the originals."""

import json
import unittest

from PIL import Image

from mio_server.album.build import data_url
from mio_server.album.render import AlbumOptions, Book, Frame, render_album
from mio_server.album.templates import builtin_templates, parse_template, summary


def template(subtitle="", *, controls=None):
    return parse_template(
        {
            "id": "synopsis-probe",
            "title": "简介",
            "options": {"subtitle": subtitle},
            "controls": controls,
            "html": (
                "<html><head><title>{{title}}</title></head><body>"
                "{{#books}}<p>{{synopsis}}|{{subtitle}}|{{signature}}</p>"
                '{{#frames}}<img src="{{image}}"><span>{{caption}}</span>{{/frames}}'
                "{{/books}}</body></html>"
            ),
        }
    )


def metadata(document):
    marker = '<script id="mio-album-data" type="application/json">'
    return json.loads(document.split(marker, 1)[1].split("</script>", 1)[0])


class AlbumHiddenTextTests(unittest.TestCase):
    def setUp(self):
        with Image.new("RGB", (8, 12)) as image:
            url = data_url(image, 1400)
        self.books = [
            Book("上篇", [Frame(url, caption="渡口见")], synopsis="上篇原简介"),
            Book("下篇", [Frame(url, caption="归来")], synopsis="下篇原简介"),
        ]

    def test_subtitle_replaces_each_synopsis_in_reading_html_and_metadata(self):
        tpl = template("风 & 雨", controls=["captions"])
        document = render_album(tpl, self.books, AlbumOptions(signature="未开放署名"))
        self.assertEqual(document.count("<p>风 &amp; 雨|风 &amp; 雨|</p>"), 2)
        self.assertIn("<span>渡口见</span>", document)
        self.assertNotIn("未开放署名", document)
        self.assertNotIn("原简介", document)
        payload = metadata(document)
        self.assertNotIn("sourceData", payload)
        self.assertEqual([b["album"]["synopsis"] for b in payload["books"]], ["风 & 雨"] * 2)

    def test_opt_in_keeps_original_synopses_only_in_source_data(self):
        tpl = template("旅途", controls=["signature"])
        opts = AlbumOptions(signature="绘页", include_source_data=True)
        document = render_album(tpl, self.books, opts)
        self.assertIn("<p>旅途|旅途|绘页</p>", document)
        payload = metadata(document)
        self.assertEqual([b["album"]["synopsis"] for b in payload["books"]], ["旅途"] * 2)
        self.assertEqual(
            [b["synopsis"] for b in payload["sourceData"]["books"]], ["上篇原简介", "下篇原简介"]
        )

    def test_empty_subtitle_keeps_each_visible_synopsis_with_all_controls_closed(self):
        document = render_album(template(controls=[]), self.books)
        payload = metadata(document)
        for book, entry in zip(self.books, payload["books"], strict=True):
            self.assertIn(f"<p>{book.synopsis}|{book.synopsis}|</p>", document)
            self.assertEqual(entry["album"]["synopsis"], book.synopsis)

    def test_seamless_keeps_text_out_of_sharing_and_preserves_opt_in_sources(self):
        tpl = next(t for t in builtin_templates() if t.id == "export-seamless")
        self.assertEqual(summary(tpl, "builtin")["controls"], [])
        book = self.books[0]
        frame = book.frames[0]
        frame.source_caption = "完整台词"
        frame.prompt = "水彩渡口"
        for include in (False, True):
            with self.subTest(include_source_data=include):
                opts = AlbumOptions(
                    show_prompts=True, signature="作者署名", include_source_data=include
                )
                document = render_album(tpl, [book], opts)
                self.assertIn(frame.image, document)
                self.assertNotIn(frame.caption, document)
                self.assertNotIn(opts.signature, document)
                payload = metadata(document)
                step = payload["books"][0]["album"]["steps"][0]
                self.assertEqual(step["caption"], "")
                self.assertNotIn("prompt", step)
                if include:
                    source = payload["sourceData"]["books"][0]["frames"][0]
                    self.assertEqual(source["caption"], frame.source_caption)
                    self.assertEqual(source["prompt"], frame.prompt)
                else:
                    self.assertNotIn("sourceData", payload)
                    self.assertNotIn(frame.source_caption, document)
                    self.assertNotIn(frame.prompt, document)
