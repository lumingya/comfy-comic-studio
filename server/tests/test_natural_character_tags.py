import unittest
from unittest.mock import patch

from mio_server.models import AssetRef, VariantSet
from mio_server.pipeline import compiler as K
from mio_server.pipeline import variables as V

from .test_story_compiler import project


class NaturalCharacterTagsTests(unittest.TestCase):
    def test_outfit_variants_and_manual_tags_reach_natural_prompt(self):
        series, episode = project()
        panel = episode.panel("p02")
        pc = panel.characters[0]
        pc.tags = ["holding an umbrella"]
        for with_ref in (False, True):
            series.bible.character(pc.character_id).references = (
                [AssetRef(asset_id="front")] if with_ref else []
            )
            outputs = []
            for outfit in ("red coat", "blue uniform"):
                variant = VariantSet(name=outfit, outfits={pc.character_id: {pc.outfit: [outfit]}})
                out = K.compile_panel(
                    series, episode, panel, dialect="natural", variant=variant, seed=3
                )
                self.assertIn(outfit, out.positive)
                self.assertIn("holding an umbrella", out.positive)
                self.assertEqual(out.refs, [pc.character_id] if with_ref else [])
                if with_ref:
                    self.assertIn("reference image 1", out.positive)
                    self.assertIn("override", out.positive)
                outputs.append(out.positive)
            self.assertNotEqual(*outputs)

    def test_character_tags_obey_cumulative_text_budget(self):
        series, episode = project()
        panel = episode.panel("p02")
        panel.characters[0].tags = ["x" * 600, "y" * 600]
        with patch.object(V, "MAX_EXPANSION_CHARS", 1000):
            with self.assertRaises(ValueError):
                K.compile_panel(series, episode, panel, dialect="natural", seed=3)
