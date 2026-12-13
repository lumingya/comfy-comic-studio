"""Curated edition templates stay visually distinct, responsive, and self-contained."""

from __future__ import annotations

import unittest

from mio_server.album.render import AlbumOptions, Book, Frame, render_album
from mio_server.album.templates import builtin_templates


class CuratedEditionTests(unittest.TestCase):
    IDS = {"export-tideline", "export-color-issue", "export-blue-hour"}

    def test_new_editions_are_packaged_as_distinct_responsive_designs(self):
        templates = {template.id: template for template in builtin_templates()}
        self.assertTrue(self.IDS <= templates.keys())

        signatures = set()
        for template_id in sorted(self.IDS):
            template = templates[template_id]
            with self.subTest(template=template_id):
                signatures.add(
                    (
                        template.options.background,
                        template.options.paper,
                        template.options.text,
                        template.options.font,
                        template.html.partition("<style>")[2].partition("</style>")[0],
                    )
                )
                html = template.html.lower()
                self.assertIn("@media(max-width:", html)
                self.assertIn("@media print", html)
                self.assertIn("prefers-reduced-motion", html)
                self.assertIn("data-cc-pages", html)
                self.assertIn("data-cc-frame", html)
                self.assertNotRegex(html, r"<\s*script\b")
                self.assertNotRegex(html, r"@import\s|url\(\s*['\"]?https?://")
        self.assertEqual(len(signatures), 3)

    def test_new_editions_render_all_panels_and_keep_images_contained(self):
        templates = {template.id: template for template in builtin_templates()}
        book = Book(
            "潮汐之间",
            [
                Frame(
                    "data:image/png;base64,AA==",
                    name=f"第 {index + 1} 幕",
                    caption="海风把信纸吹向灯塔。",
                )
                for index in range(4)
            ],
            synopsis="一封迟来的信，终于找到了回家的路。",
        )
        for template_id in sorted(self.IDS):
            with self.subTest(template=template_id):
                document = render_album(
                    templates[template_id],
                    [book],
                    AlbumOptions(signature="Mio"),
                )
                self.assertEqual(document.count('data-mio-asset="asset_'), 4)
                self.assertEqual(document.count('<figure class="frame" data-cc-frame>'), 4)
                self.assertIn("第 4 幕", document)
                self.assertIn("海风把信纸吹向灯塔。", document)
                self.assertIn("object-fit:contain", document)
                self.assertNotRegex(document, r"\{\{\s*[a-zA-Z]")


if __name__ == "__main__":
    unittest.main()
