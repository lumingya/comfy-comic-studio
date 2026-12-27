"""Readability keeps canvas order while pruning pairs that cannot touch."""

import unittest
from unittest.mock import Mock, patch

from mio_server.models import Episode, LetteringLayer, Series, Strip
from mio_server.pipeline import layout as LY
from mio_server.pipeline import readability as R


def layer(name, top, bottom, left=0, right=100):
    return LetteringLayer(id=name, text="", box=(left, top, right, bottom))


class ReadabilityGeometryTests(unittest.TestCase):
    def test_text_measurements_are_scoped_to_the_font_size_face_and_one_report(self):
        fonts = []

        def load(layer, base, style):
            size = layer.font_size or style.font_size
            font = Mock(size=size)
            font.getlength.return_value = size * (3 if layer.kind == "caption" else 2)
            fonts.append(font)
            return font

        layers = [
            LetteringLayer(id=str(i), kind=kind, text="W", box=(0, 0, 70, 90), font_size=size)
            for i, (kind, size) in enumerate(
                [("narration", None), ("caption", 27), ("narration", 40), ("narration", 27)] * 5
            )
        ]
        with patch.object(R.LT, "layer_font", load):
            self.assertEqual(
                R._overflow(layers, 800),
                [str(i) for i in range(20) if i % 4 in (1, 2)],
            )
            self.assertEqual(R._overflow(layers[:1], 800), [])
        self.assertEqual(len(fonts), 4)
        for font in fonts:
            font.getlength.assert_called_once_with("W")

    def test_long_runs_do_not_fill_the_short_text_cache(self):
        font = Mock(size=27)
        font.getlength.return_value = 123
        metrics = R._TextMetrics(font)
        for _ in range(2):
            self.assertEqual(metrics.getlength("AV"), 123)
            self.assertEqual(metrics.getlength("AV" * 40), 123)
        self.assertEqual(font.getlength.call_count, 3)

    def test_overlaps_remain_in_editor_order_after_dragging_and_reordering(self):
        layers = [
            layer("late", 90, 200),
            layer("first", -18, 90),
            layer("bridge", 2, 110),
            layer("last", 180, 250),
            layer("middle", 12, 44),
        ]
        self.assertEqual(
            R._overlaps(layers),
            [
                ["late", "bridge"],
                ["late", "last"],
                ["first", "bridge"],
                ["first", "middle"],
                ["bridge", "middle"],
            ],
        )

    def test_overlap_limit_is_strict_and_relative_to_the_smaller_box(self):
        base = layer("base", 0, 200, 0, 200)
        for x, expected in [(198, []), (198.5, []), (197.99, [["base", "other"]])]:
            with self.subTest(x=x):
                other = layer("other", 10, 110, x, x + 100)
                self.assertEqual(R._overlaps([base, other]), expected)
        self.assertEqual(R._overlaps([base, layer("flat", 0, 0), layer("zero", 0, 10, 1, 1)]), [])

    def test_separated_layers_do_not_require_pairwise_intersection_checks(self):
        layers = [layer(str(i), i * 80, (i + 1) * 80) for i in reversed(range(800))]
        with patch.object(LY, "_overlap", wraps=LY._overlap) as compare:
            self.assertEqual(R._overlaps(layers), [])
        compare.assert_not_called()

    def test_cut_list_keeps_canvas_order_and_ignores_touching_boundaries(self):
        strip = Strip(
            height=340,
            lettering=[
                layer("late", 270, 310),
                layer("edges", 100, 200),
                layer("first", 99.9, 100.1),
                layer("spans", 94, 302),
                layer("beyond", 306, 340),
            ],
        )
        book = Series(title="Islands")
        episode = Episode(title="Islands", series_id=book.id, order=0, strip=strip)
        with patch.object(R.SP, "cut_points", return_value=[100, 200, 300]):
            report = R.report(book, episode, strip)
        self.assertEqual(report["cut"], ["late", "first", "spans"])
