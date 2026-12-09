from mio_server.longform.models import VariableOperation
from mio_server.longform.variables import transform
from mio_server.models import Character, Location, PanelCharacter, VariantSet
from mio_server.pipeline.compiler import compile_panel
from mio_server.pipeline.variables import expand, unknown

from .longform_fixture import LongformFixture


class VariantVariableRefactorTests(LongformFixture):
    def test_unknown_at_last_inserted_value(self):
        values = {"a": "{b}", "b": "{c}", "c": "{d}", "d": "{e}"}
        for tail, expected in (
            ("{missing}", ["missing"]),
            ("{{missing}}", []),
            ("{known}", []),
            ("{a}", []),
        ):
            with self.subTest(tail=tail):
                current = {**values, "e": tail, "known": "{deeper_missing}"}
                self.assertEqual(unknown("{a}", current), expected)
                self.assertEqual(expand("{a}", current), tail.replace("{{", "{").replace("}}", "}"))

    def test_compiler_reports_last_inserted_unknown(self):
        self.series.variables = {"a": "{b}", "b": "{c}", "c": "{d}", "d": "{e}", "e": "{missing}"}
        self.series.bible.characters = [Character(id="cast", name="Cast", age=24)]
        panel = self.source.panels[0]
        panel.characters = [PanelCharacter(character_id="cast")]
        variant = VariantSet(name="Alt", outfits={"cast": {"default": ["{a}"]}})
        for raw in (False, True):
            panel.overrides.raw_prompt = "{a}" if raw else None
            for dialect in ("tags", "natural"):
                with self.subTest(raw=raw, dialect=dialect):
                    result = compile_panel(
                        self.series, self.source, panel, dialect=dialect, variant=variant, seed=0
                    )
                    self.assertIn("{missing}", result.positive)
                    self.assertIn("missing", result.unresolved)

    def test_structured_indirect_unknown_and_authored_description_are_reported(self):
        self.series.bible.characters = [Character(id="cast", name="Cast", age=24)]
        panel = self.source.panels[0]
        panel.characters = [PanelCharacter(character_id="cast")]
        variant = VariantSet(
            name="Alt",
            variables={"alias": "{missing}"},
            outfits={"cast": {"default": ["coat {alias}", "{{escaped}}"]}},
        )
        for description in ("", "moment {missing_description}"):
            panel.description = description
            for dialect in ("tags", "natural"):
                with self.subTest(description=description, dialect=dialect):
                    result = compile_panel(
                        self.series, self.source, panel, dialect=dialect, variant=variant, seed=0
                    )
                    self.assertIn("missing", result.unresolved)
                    self.assertNotIn("escaped", result.unresolved)
                    if description:
                        self.assertIn("missing_description", result.unresolved)

    def test_structured_variant_text_resolves_before_and_after_rename(self):
        self.series.variables = {"hero": "BASE"}
        self.series.bible.characters = [Character(id="cast", name="Cast", age=24)]
        self.series.bible.locations = [Location(id="room", name="Room")]
        variant = VariantSet(
            name="Alt",
            variables={"hero": "VARIANT"},
            outfits={"cast": {"default": ["coat {hero}"]}},
            locations={"room": {"description": "room {hero}", "tags": ["room {hero}"]}},
        )
        self.series.variants = [variant]
        panel = self.source.panels[0]
        panel.location_id = "room"
        panel.characters = [PanelCharacter(character_id="cast")]
        for dialect in ("tags", "natural"):
            with self.subTest(dialect=dialect):
                before = compile_panel(
                    self.series, self.source, panel, variant=variant, dialect=dialect, seed=0
                )
                self.assertIn("coat VARIANT", before.positive)
                self.assertIn("room VARIANT", before.positive)
                preview, series, episodes = transform(
                    self.series,
                    [self.source],
                    VariableOperation(action="rename", key="hero", value="lead"),
                )
                self.assertFalse(preview.conflicts)
                after = compile_panel(
                    series,
                    episodes[0],
                    episodes[0].panels[0],
                    variant=series.variants[0],
                    dialect=dialect,
                    seed=0,
                )
                self.assertEqual(before.positive, after.positive)

    def test_rename_preserves_variant_compilation(self):
        self.series.variables = {"hero": "BASE"}
        self.series.variants = [VariantSet(name="Alt", variables={"hero": "VARIANT"})]
        panel = self.source.panels[0]
        panel.overrides.raw_prompt = "draw {hero}"
        before = compile_panel(self.series, self.source, panel, variant=self.series.variants[0])
        preview, series, episodes = transform(
            self.series, [self.source], VariableOperation(action="rename", key="hero", value="lead")
        )
        self.assertEqual(preview.conflicts, [])
        after = compile_panel(
            series, episodes[0], episodes[0].panels[0], variant=series.variants[0]
        )
        self.assertEqual(after.positive, before.positive)
        self.assertEqual(series.variants[0].variables, {"lead": "VARIANT"})

    def test_variant_definition_conflict(self):
        self.series.variants = [VariantSet(name="Alt", variables={"lead": "taken"})]
        preview, _, _ = transform(
            self.series, [], VariableOperation(action="rename", key="hero", value="lead")
        )
        self.assertIn("variable key already defined: lead", preview.conflicts)

    def test_variant_text_and_protected_extension_boundaries(self):
        variant = VariantSet(
            id="{hero}",
            name="{hero}",
            profile_id="{hero}",
            variables={"alias": "{hero}"},
            outfits={"{hero}": {"{hero}": ["coat {hero}"]}},
            locations={
                "{hero}": {
                    "description": "{hero}",
                    "tags": ["{hero}"],
                }
            },
            characters={
                "{hero}": {"appearance": {"hair": ["{hero}"]}, "extension": {"text": "{hero}"}}
            },
        )
        self.series.variants = [variant]
        _, series, _ = transform(
            self.series, [], VariableOperation(action="rename", key="hero", value="lead")
        )
        updated = series.variants[0]
        self.assertEqual(updated.variables["alias"], "{lead}")
        self.assertEqual(updated.outfits["{hero}"]["{hero}"], ["coat {lead}"])
        self.assertEqual(updated.locations["{hero}"]["description"], "{lead}")
        self.assertEqual(updated.locations["{hero}"]["tags"], ["{lead}"])
        self.assertEqual(updated.characters["{hero}"]["appearance"], {"hair": ["{lead}"]})
        self.assertEqual(updated.characters["{hero}"]["extension"], {"text": "{hero}"})
        self.assertEqual((updated.id, updated.name, updated.profile_id), ("{hero}",) * 3)
