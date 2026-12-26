"""Title space is stable across full, partial and re-imported strips."""

import unittest

from PIL import Image, ImageChops

from mio_server.models import Episode, Series, Strip
from mio_server.pipeline import regions, strip
from mio_server.pipeline.strip_titles import TITLE_SPACE, title_lines


class StripTitleTests(unittest.TestCase):
    def setUp(self):
        self.series = Series(title="Night train")
        self.episode = Episode(
            series_id=self.series.id,
            title="Across the river and back again, a letter for every season",
            order=0,
            strip=Strip(width=320, height=600, background="#0d1d2f"),
        )

    def test_long_title_stays_inside_the_header_and_all_bands_match(self):
        ep = self.episode
        for title in (
            ep.title,
            "第十二话　从山那边寄来的信，终于抵达了雨后小镇的最后一站",
            "Over the hills\nAcross the river\nBack home",
            "abcdefghijklmn123456789ABCDEFGHIJKLabcdefg123456789",
        ):
            ep.title = title
            with (
                self.subTest(title=title),
                strip.render(self.series, ep, ep.strip, {}) as full,
                regions.RenderSnapshot(self.series, ep, ep.strip, {}) as snap,
                Image.new("RGB", full.size, ep.strip.background) as blank,
            ):
                font = snap.fonts["title"]
                lines, _ = title_lines(title, ep.strip.width, font.getlength)
                self.assertEqual("".join("".join(lines).split()), "".join(title.split()))
                with (
                    ImageChops.difference(blank, full) as diff,
                    diff.crop((0, 0, 320, 230)) as head,
                ):
                    left, top, right, bottom = head.getbbox()
                    self.assertGreater(left, 0)
                    self.assertGreater(top, 0)
                    self.assertLess(right, 320)
                    self.assertLess(bottom, TITLE_SPACE)
                for box in (
                    (0, 0, 320, 49),
                    (0, 49, 320, 86),
                    (0, 86, 320, 121),
                    (0, 121, 320, 600),
                    (43, 64, 247, 152),
                    (97, 475, 263, 513),
                ):
                    with full.crop(box) as expected, snap.render_region(box) as actual:
                        self.assertEqual(actual.tobytes(), expected.tobytes(), box)

    def test_existing_artwork_keeps_title_space_and_imported_bands_untouched(self):
        ep = self.episode
        ep.strip.panel_boxes = {"a": (0, 169, 320, 350)}
        for rasterized in (False, True):
            ep.strip.rasterized = rasterized
            with (
                strip.render(self.series, ep, ep.strip, {}) as full,
                Image.new("RGB", full.size, ep.strip.background) as blank,
                ImageChops.difference(blank, full) as diff,
            ):
                with diff.crop((0, 0, 320, 170)) as top:
                    self.assertIsNone(top.getbbox())
                self.assertEqual(diff.getbbox() is None, rasterized)

    def test_single_line_and_oversize_input(self):
        def measure(s):
            return len(s) * 40

        self.assertEqual(
            title_lines("雨停以后，信会抵达", 800, measure), (["雨停以后，信会抵达"], 40)
        )
        lines, size = title_lines("雨" * 50_000, 320, measure)
        self.assertLessEqual(len(lines), 7)
        self.assertTrue(lines[-1].endswith("…"))
        self.assertTrue(all(len(line) * size <= 288 for line in lines))
