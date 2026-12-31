"""Horizontal swipes belong to the shared reader in every reading mode."""

import re
import unittest

from mio_server.album.readers import AlbumReader
from mio_server.album.render import AlbumOptions, Book, Frame, render_album
from mio_server.album.templates import builtin_templates

BUILTINS = {template.id: template for template in builtin_templates()}


class AlbumSwipeTests(unittest.TestCase):
    def test_scroll_and_page_turns_keep_horizontal_swipes_in_the_book(self):
        books = [Book("上", [Frame(""), Frame("")]), Book("下", [Frame("", caption="雨停")])]
        for name, mode in (
            ("mio-fit", "double"),
            ("mio-fit", "single"),
            ("mio-fit", "template"),
            ("export-folio", "template"),
            ("export-zine", "template"),
        ):
            with self.subTest(template=name, mode=mode):
                document = render_album(BUILTINS[name], books, AlbumOptions(initial_view=mode))
                self.assertIn('element("nav", "mio-controls")', document)
                css = " ".join(re.findall(r"<style>(.*?)</style>", document, re.S))
                css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
                # No direction or pagination guard. Keep native panning in the zoomed lightbox.
                rules = {
                    selector.strip(): declarations.strip()
                    for selectors, declarations in re.findall(r"([^{}]+)\{([^{}]+)\}", css)
                    if "touch-action:" in declarations or "overscroll-behavior-x:" in declarations
                    for selector in selectors.split(",")
                }
                swipe = "touch-action: pan-y pinch-zoom;"
                normal = "body:not([data-mio-viewport-zoomed])"
                self.assertEqual(
                    rules,
                    {
                        ":where(html:has(body > .mio-controls))": "overscroll-behavior-x: contain;",
                        f":where({normal} [data-cc-book])": swipe,
                        f":where({normal} .cc-lightbox:not(:has([data-zoomed])))": swipe,
                        f":where({normal} .cc-lightbox-viewport:not([data-zoomed]))": swipe,
                    },
                )

    def test_custom_reader_keeps_its_own_gestures_on_the_same_markup(self):
        reader = AlbumReader(script="void 0", style="[data-cc-pages]{touch-action:pan-x}")
        document = render_album(BUILTINS["mio-fit"], [Book("书", [Frame("")])], reader=reader)
        self.assertIn(reader.style, document)
        self.assertNotIn("overscroll-behavior-x:", document)
        self.assertNotIn("touch-action: pan-y", document)
