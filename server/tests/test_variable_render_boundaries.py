"""Variable edits and regional conditions must survive the real rendering boundaries."""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from mio_server.jobs import JobEngine
from mio_server.longform.common import head
from mio_server.longform.models import VariableApply, VariableOperation, VariableQuery
from mio_server.longform.variables import apply_variables, find_variables, transform
from mio_server.models import (
    Bible,
    Character,
    Dialogue,
    Episode,
    LetteringLayer,
    Panel,
    PanelCharacter,
    PanelOverrides,
    Series,
    Strip,
    VariantSet,
)
from mio_server.pipeline.compiler import compile_panel
from mio_server.pipeline.lettering_text import resolve_lettering
from mio_server.pipeline.regions import prepare_snapshot
from mio_server.pipeline.render_composition import KEY, CompositionMixin
from mio_server.storage import Conflict, SQLiteStore


def lettering_fixture(*, source_only=False, layer_locked=False, panel_locked=False):
    series = Series(id="series", title="Fixture", variables={"name": "Alice"})
    panel = Panel(
        id="panel",
        order=0,
        locked=panel_locked,
        dialogues=[Dialogue(text="Plain dialogue" if source_only else "Hello {name}")],
    )
    episode = Episode(
        id="episode",
        series_id=series.id,
        title="Fixture",
        order=0,
        panels=[panel],
        strip=Strip(
            width=320,
            height=640,
            manual=True,
            panel_boxes={panel.id: (0, 170, 320, 490)},
            lettering=[
                LetteringLayer(
                    id="bubble",
                    panel_id=panel.id,
                    locked=layer_locked,
                    text="Hello Alice; literal {name}",
                    source_text="Hello {name}; literal {{name}}",
                    box=(10, 190, 300, 280),
                )
            ],
        ),
    )
    return series, episode


class LetteringVariableBoundaryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="mio-variable-render-")
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.store = SQLiteStore(root / "works.sqlite")
        self.addCleanup(self.store.close)
        self.engine = JobEngine(root / "jobs.sqlite", autostart=False)
        self.addCleanup(self.engine.close)
        self.ctx = SimpleNamespace(store=self.store, engine=self.engine)

    def test_applied_rename_and_replace_render_the_saved_source_template(self):
        for action, value, source, rendered in (
            ("rename", "hero", "Hello {hero}; literal {{name}}", "Hello Alice; literal {name}"),
            ("replace", "Bob", "Hello Bob; literal {{name}}", "Hello Bob; literal {name}"),
        ):
            with self.subTest(action=action):
                series, episode = lettering_fixture()
                series.id += action
                episode.id += action
                episode.series_id = series.id
                self.store.create_series(series)
                self.store.create_episode(episode)
                operation = VariableApply(
                    key="name",
                    action=action,
                    value=value,
                    expected_head=head(series, [episode]),
                )
                result = apply_variables(self.ctx, series.id, operation)
                saved_series = self.store.get_series(series.id)
                saved = self.store.get_episode(episode.id)
                # Run the consumer first: checking only dialogue/cached text misses this bug.
                with prepare_snapshot(self.ctx, saved_series, saved) as snapshot:
                    with snapshot.render_region((0, 170, 320, 320)) as image:
                        self.assertEqual(image.size, (320, 150))
                        self.assertEqual(snapshot.strip.lettering[0].text, rendered)
                self.assertEqual(saved.strip.lettering[0].source_text, source)
                self.assertEqual(saved.revision, episode.revision + 1)
                self.assertFalse(result.conflicts)
                self.assertIn("/strip/lettering/0/source_text", {c.path for c in result.changes})
                self.assertEqual(
                    saved.panels[0].dialogues[0].text,
                    "Hello {hero}" if action == "rename" else "Hello Bob",
                )
                self.assertEqual(
                    saved_series.variables,
                    {"hero": "Alice"} if action == "rename" else {"name": "Alice"},
                )

    def test_search_includes_source_template_with_its_effective_lock(self):
        series, episode = lettering_fixture(source_only=True, panel_locked=True)
        # The cached display is deliberately plain: only source_text references the key.
        episode.strip.lettering[0].text = "Hello Alice"
        self.store.create_series(series)
        self.store.create_episode(episode)
        search = find_variables(self.ctx, series.id, VariableQuery(key="name"))
        hits = [hit for hit in search.occurrences if hit.path == "/strip/lettering/0/source_text"]
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0].count, 1)
        self.assertTrue(hits[0].locked)

    def test_source_only_replace_obeys_layer_and_panel_locks_atomically(self):
        for lock_owner in ("layer", "panel"):
            with self.subTest(lock_owner=lock_owner):
                series, episode = lettering_fixture(
                    source_only=True,
                    layer_locked=lock_owner == "layer",
                    panel_locked=lock_owner == "panel",
                )
                series.id += lock_owner
                episode.id += lock_owner
                episode.series_id = series.id
                episode.strip.lettering[0].text = "Hello Alice"
                self.store.create_series(series)
                self.store.create_episode(episode)
                command = VariableOperation(key="name", action="replace", value="Bob")
                before = episode.model_dump()
                preview, _, _ = transform(series, [episode], command)
                with self.assertRaises(Conflict):
                    apply_variables(
                        self.ctx,
                        series.id,
                        VariableApply(**command.model_dump(), expected_head=preview.head),
                    )
                self.assertEqual(self.store.get_episode(episode.id).model_dump(), before)
                changes = [c for c in preview.changes if c.path.endswith("/source_text")]
                self.assertEqual(len(changes), 1)
                self.assertTrue(changes[0].locked)

    def test_include_locked_refactors_source_once_without_unlocking_or_mutating_inputs(self):
        for action, value, expected in (
            ("rename", "hero", "Hello {hero}; literal {{name}}"),
            ("replace", r"New {name} \1", r"Hello New {name} \1; literal {{name}}"),
        ):
            with self.subTest(action=action):
                series, episode = lettering_fixture(layer_locked=True, panel_locked=True)
                before = (series.model_dump(), episode.model_dump())
                preview, updated_series, episodes = transform(
                    series,
                    [episode],
                    VariableOperation(key="name", action=action, value=value, include_locked=True),
                )
                self.assertFalse(preview.conflicts)
                self.assertEqual(episodes[0].strip.lettering[0].source_text, expected)
                self.assertTrue(episodes[0].strip.lettering[0].locked)
                self.assertTrue(episodes[0].panels[0].locked)
                self.assertEqual((series.model_dump(), episode.model_dump()), before)
                if action == "rename":
                    resolve_lettering(updated_series, episodes[0], episodes[0].strip)
                    self.assertEqual(
                        episodes[0].strip.lettering[0].text, "Hello Alice; literal {name}"
                    )


class RegionalVariableBoundaryTests(unittest.TestCase):
    def region_values(self, series, panel, *, dialect, variant=None):
        episode = Episode(series_id=series.id, title="Fixture", order=0, panels=[panel])
        before = (series.model_dump(), panel.model_dump())
        prompt = compile_panel(series, episode, panel, dialect=dialect, variant=variant, seed=0)
        renderer = CompositionMixin()
        prepared = renderer.prepare_composition(
            series, episode, panel, 512, 512, dialect=dialect, variant=variant
        )
        values, warnings = renderer.resolve_composition(
            {"image_inputs": [], "regions": ["1", "2"]},
            {"prompt": prompt.positive, KEY: prepared},
        )
        self.assertFalse(warnings)
        self.assertEqual((series.model_dump(), panel.model_dump()), before)
        return prompt.positive, values["region:1"]

    def fixture(self, outfit="{coat}"):
        series = Series(
            title="Regional fixture",
            variables={"coat": "{tone} coat", "tone": "red"},
            bible=Bible(
                characters=[
                    Character(
                        id="a",
                        name="A",
                        age=25,
                        tag_description=["black hair"],
                        description="black hair",
                        outfits={"default": [outfit]},
                    ),
                    Character(id="b", name="B", age=26, tag_description=["white hair"]),
                ]
            ),
        )
        panel = Panel(
            order=0,
            regional=True,
            characters=[PanelCharacter(character_id="a"), PanelCharacter(character_id="b")],
        )
        return series, panel

    def test_regions_use_the_same_recursive_series_variant_and_panel_values_as_global(self):
        for dialect in ("tags", "natural"):
            for scope, expected in (
                ("series", "red coat"),
                ("variant", "blue coat"),
                ("panel", "green coat"),
            ):
                with self.subTest(dialect=dialect, scope=scope):
                    series, panel = self.fixture()
                    variant = None
                    if scope in ("variant", "panel"):
                        variant = VariantSet(name="Blue", variables={"tone": "blue"})
                    if scope == "panel":
                        panel.overrides = PanelOverrides(values={"$tone": "green"})
                    global_prompt, region = self.region_values(
                        series, panel, dialect=dialect, variant=variant
                    )
                    self.assertIn(expected, global_prompt)
                    self.assertIn(expected, region)
                    self.assertNotIn("{coat}", region)
                    self.assertNotIn("{tone}", region)

    def test_escaped_author_templates_are_expanded_once_in_each_regional_dialect(self):
        for dialect in ("tags", "natural"):
            with self.subTest(dialect=dialect):
                series, panel = self.fixture("{{coat}} / {coat}")
                global_prompt, region = self.region_values(series, panel, dialect=dialect)
                self.assertIn("{coat} / red coat", global_prompt)
                self.assertIn("{coat} / red coat", region)
                self.assertNotIn("{{coat}}", region)


if __name__ == "__main__":
    unittest.main()
