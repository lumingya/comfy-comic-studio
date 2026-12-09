"""Variable depth limits must also bound the amount of expanded text."""

import unittest
from unittest.mock import patch

from mio_server.models import Bible, Episode, Panel, PanelOverrides, Series, Style
from mio_server.pipeline import prompts as P
from mio_server.pipeline import variables as V
from mio_server.pipeline.compiler import compile_panel


class VariableExpansionBudgetTests(unittest.TestCase):
    def test_natural_builder_limits_its_own_output_before_returning_to_compiler(self):
        story = {"characters": [], "scenes": []}
        for panel in (
            {"description": "x" * V.MAX_EXPANSION_CHARS},
            {"scene": "room"},
        ):
            with self.subTest(panel=next(iter(panel))):
                current = story
                if "scene" in panel:
                    current = {
                        **story,
                        "scenes": [{"id": "room", "description": "x" * V.MAX_EXPANSION_CHARS}],
                    }
                with self.assertRaisesRegex(ValueError, "变量展开"):
                    P.natural(current, panel)

    def test_raw_empty_prompt_and_optional_negative_preserve_explicit_overrides(self):
        series = Series(
            id="series",
            title="Fixture",
            bible=Bible(styles=[Style(id="style", name="Style", negative=["style defect"])]),
        )
        panel = Panel(order=0)
        episode = Episode(series_id="series", title="Fixture", order=0, panels=[panel])
        for dialect in ("tags", "natural"):
            for raw in ("", "plain"):
                for negative, expected in (
                    (None, "profile defect, style defect"),
                    ("", ""),
                    ("avoid", "avoid"),
                ):
                    with self.subTest(dialect=dialect, raw=raw, negative=negative):
                        panel.overrides = PanelOverrides(
                            raw_prompt=raw,
                            raw_negative=negative,
                            append_prompt="unused append",
                            negative_prompt="unused negative",
                        )
                        result = compile_panel(
                            series,
                            episode,
                            panel,
                            dialect=dialect,
                            quality=["quality"],
                            negative=["profile defect"],
                            references=[],
                        )
                        self.assertTrue(result.raw)
                        self.assertEqual(result.positive, "plain, quality" if raw else "quality")
                        self.assertEqual(result.negative, expected)

    def test_small_recursive_input_cannot_expand_to_megabytes(self):
        values = {"x": "{x}" * 16}
        for expand in (V.expand, V.display, V.trace):
            with self.subTest(expand=expand.__name__):
                with self.assertRaisesRegex(ValueError, "变量展开"):
                    expand("{x}", values)

    def test_real_prompt_compilation_rejects_expansion_before_rendering(self):
        panel = Panel(order=0, overrides=PanelOverrides(raw_prompt="{x}"))
        episode = Episode(series_id="series", title="Fixture", order=0, panels=[panel])
        series = Series(id="series", title="Fixture", variables={"x": "{x}" * 16})
        with self.assertRaisesRegex(ValueError, "变量展开"):
            compile_panel(series, episode, panel)

    def test_aggregate_tokens_and_literals_share_the_output_limit(self):
        with patch.object(V, "MAX_EXPANSION_CHARS", 32, create=True):
            for expand in (V.expand, V.display):
                with self.subTest(expand=expand.__name__):
                    self.assertEqual(expand("x{a}", {"a": "y" * 31}), "x" + "y" * 31)
                    for text, values in (
                        ("x{a}", {"a": "y" * 32}),
                        ("{a}{a}", {"a": "y" * 17}),
                        ("z" * 33, {}),
                        ("{a}", {"a": "{b}" * 8, "b": "12345"}),
                    ):
                        with self.assertRaisesRegex(ValueError, "变量展开"):
                            expand(text, values)
                    self.assertEqual(expand("{{a}}", {"a": "unused"}), "{a}")
                    self.assertEqual(expand("{a}", {"a": "{a}"}), "{a}")

    def test_trace_has_one_budget_for_all_retained_diagnostic_values(self):
        values = {"x": "{z}" * 32, "y": "{z}" * 32, "z": "{w}" * 32, "w": "{t}" * 32, "t": "q" * 32}
        with self.assertRaisesRegex(ValueError, "变量展开"):
            V.trace("{x}{y}", values)

    def test_compiler_merges_individually_valid_fields_within_one_prompt_budget(self):
        values = {"x": "{y}" * 32, "y": "{z}" * 32, "z": "{w}" * 32, "w": "q" * 32}
        series = Series(id="series", title="Fixture", variables=values)
        panel = Panel(order=0, overrides=PanelOverrides(raw_prompt="{x}"))
        episode = Episode(series_id="series", title="Fixture", order=0, panels=[panel])
        self.assertEqual(len(compile_panel(series, episode, panel).positive), 1_048_576)
        with self.assertRaisesRegex(ValueError, "变量展开"):
            compile_panel(series, episode, panel, quality=["q"])
        panel.overrides = PanelOverrides(append_prompt="{x}")
        panel.description = "{x}"
        for dialect in ("tags", "natural"):
            with self.subTest(dialect=dialect):
                with self.assertRaisesRegex(ValueError, "变量展开"):
                    compile_panel(series, episode, panel, dialect=dialect)
        panel.overrides = PanelOverrides(raw_prompt="{x}", raw_negative="{x}")
        with self.assertRaisesRegex(ValueError, "变量展开"):
            compile_panel(series, episode, panel)
