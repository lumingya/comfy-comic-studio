"""Narrow strips should preserve words, explicit breaks and the placement's line lengths."""

import unittest

from PIL import Image

from mio_server.models import Dialogue, Episode, Panel, Series, Strip
from mio_server.pipeline import layout as LY
from mio_server.pipeline import lettering as LT
from mio_server.pipeline import regions, strip
from mio_server.pipeline import vertical as VT

LETTER = "如果能在大雨停下来之前把信寄出去，你就能在春天抵达以前听见那棵树上风铃的声音。"


class LetteringFitTests(unittest.TestCase):
    def setUp(self):
        self.style = LY.Style(width=320)
        self.fonts = strip._fonts(self.style)

    def test_long_lines_fit_the_strip_and_render_with_the_same_breaks(self):
        for kind, text, vertical in (
            ("speech", LETTER, False),
            ("thought", LETTER * 4, False),
            ("speech", "夏天" + "！" * 26, False),
            ("caption", "一封信，来自冬天的最后一场雨，第二十一话", False),
            ("narration", LETTER, False),
            ("speech", "海报上写着：FindingTheMoonlightThroughTheLeaves。", False),
            ("speech", "她的名字叫 Olivia，明天要搭 Midnight Express 去海边。", False),
            ("speech", LETTER * 2, True),
            ("speech", "\n".join("海岸灯火风雨雷电雪霜月光"), True),
            ("narration", LETTER, True),
        ):
            with self.subTest(kind=kind, text=text[:12], vertical=vertical):
                spec = strip.dialogue_spec(Dialogue(kind=kind, text=text), text, vertical)
                # The inset is narrower than the bubble and flush with the right margin.
                (placed,) = LY.place_bubbles(
                    "a", (219, 170, 314, 600), [spec], [], None, self.style, self.fonts, [], 0, 320
                )
                layer = strip._layer(placed, self.style)
                self.assertEqual((layer.text, layer.source_text), (text, text))
                left, top, right, bottom = layer.box
                self.assertGreaterEqual(left, 6)
                self.assertLessEqual(right, 314)
                font = LT.layer_font(layer, self.fonts, self.style)
                rows, upright = LT.layer_lines(layer, font, self.style)
                self.assertEqual((rows, upright), (placed.lines, vertical))
                if vertical:
                    self.assertEqual("".join(rows), "".join(VT.glyphs(text)).replace("\n", ""))
                    if "\n" in text:
                        self.assertEqual(rows, text.splitlines())
                    tw, th = VT.block_size(rows, font.size, self.style.line_gap)
                else:
                    self.assertEqual("".join("".join(rows).split()), "".join(text.split()))
                    tw, th, _ = LY.text_block(rows, font, self.style.line_gap)
                self.assertLess(tw, right - left)
                self.assertLess(th, bottom - top)

    def test_breaks_are_kept_and_only_an_oversize_word_is_split(self):
        font = self.fonts["text"]
        text = "hello world\r\n\nAfterRain"
        for wrap in (LY.wrap, LY.balanced_wrap):
            lines = wrap(text, font, 260)
            self.assertIn("", lines)
            self.assertEqual(lines[-1], "AfterRain")
            self.assertIn("hello", " ".join(lines))
            self.assertIn("world", " ".join(lines))
            word = "ThroughTheTreesAndBeyond"
            broken = wrap(word, font, 105)
            self.assertGreater(len(broken), 1)
            self.assertEqual("".join(broken), word)
            self.assertTrue(all(font.getlength(line) <= 105 for line in broken))

    def test_tall_bubble_has_room_for_the_first_and_last_line(self):
        font = self.fonts["text"].font_variant(size=18)
        lines = ["W" * 9] * 20
        width, height = LY.ellipse_size(lines, font, 7, limit=296)
        tw, th, _ = LY.text_block(lines, font, 7)
        self.assertLessEqual(width, 296)
        self.assertLessEqual((tw / (width - 44)) ** 2 + (th / height) ** 2, 1)

    def test_bridge_uses_fitted_font_in_both_compositors(self):
        series = Series(title="Summer")
        episode = Episode(
            series_id=series.id,
            order=0,
            title="One",
            strip=Strip(width=320),
            panels=[
                Panel(id="a", order=0, dialogues=[Dialogue(text=LETTER, bridge=True)]),
                Panel(id="b", order=1),
            ],
        )
        with Image.new("RGB", (96, 128), "#dfe5fb") as raw:
            saved, images = strip.layout(series, episode, {"a": raw, "b": raw})
        with (
            regions.RenderSnapshot(series, episode, saved, images) as snapshot,
            strip.render(series, episode, saved, images) as full,
        ):
            (layer,) = saved.lettering
            self.assertEqual(layer.bridge_to, "b")
            self.assertGreaterEqual(layer.box[0], 6)
            self.assertLessEqual(layer.box[2], 314)
            self.assertEqual(layer.text, LETTER)
            midpoint = round((layer.box[1] + layer.box[3]) / 2)
            for band in ((0, midpoint - 64, 320, midpoint), (0, midpoint, 320, midpoint + 80)):
                with full.crop(band) as expected, snapshot.render_region(band) as actual:
                    self.assertEqual(actual.tobytes(), expected.tobytes())
