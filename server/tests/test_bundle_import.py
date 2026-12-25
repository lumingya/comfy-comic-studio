"""Portable imports preserve source recipes and commit as one visible operation."""

import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from mio_server.assets import AssetStore
from mio_server.bundle import BundleError, export_series, import_series
from mio_server.generation import profile_for
from mio_server.models import Episode, GenerationSnapshot, Panel, PanelOverrides, Series, VariantSet
from mio_server.render_models import RenderProfile, RenderStage, WorkflowDoc
from mio_server.storage import Conflict, SQLiteStore


class BundleImportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = SQLiteStore(":memory:")
        self.target = SQLiteStore(":memory:")
        self.addCleanup(self.source.close)
        self.addCleanup(self.target.close)
        self.source_assets = AssetStore(Path(tmp.name) / "source", self.source)
        self.target_assets = AssetStore(Path(tmp.name) / "target", self.target)
        self.workflow = self.source.put_doc(
            WorkflowDoc(
                id="shared-workflow",
                name="Source workflow",
                graph={"1": {"class_type": "Text", "inputs": {"text": "source"}}},
            )
        )
        self.profile = self.source.put_doc(
            RenderProfile(
                id="shared-profile",
                name="Source profile",
                candidates=2,
                draft=[RenderStage(workflow_id=self.workflow.id)],
                final=[RenderStage(workflow_id=self.workflow.id)],
                edits={"inpaint": RenderStage(workflow_id=self.workflow.id)},
            )
        )
        self.series = self.source.create_series(
            Series(
                title="Imported story",
                default_profile_id=self.profile.id,
                variants=[VariantSet(name="Alternate", profile_id=self.profile.id)],
            )
        )
        self.episode = self.source.create_episode(
            Episode(
                series_id=self.series.id,
                title="One",
                order=0,
                panels=[Panel(order=0, overrides=PanelOverrides(profile_id=self.profile.id))],
            )
        )

    def archive(self):
        return export_series(self.source, self.source_assets, self.series.id)

    def test_edition_orders_follow_imported_episode_ids_without_changing_the_original(self):
        self.episode.panels.append(Panel(order=1))
        self.source.save_episode(self.episode)
        second = self.source.create_episode(
            Episode(series_id=self.series.id, title="Two", order=1, panels=[Panel(order=0)])
        )
        first_ids = [p.id for p in self.episode.panels]
        second_ids = [p.id for p in second.panels]
        self.series.edition_orders = {
            "export-tideline": {self.episode.id: first_ids[::-1], second.id: second_ids},
            "export-color-issue": {self.episode.id: first_ids, "missing": ["gone"]},
        }
        self.source.save_series(self.series)
        archive = self.archive()
        # A collision on just one episode also needs remapping, even with a fresh series ID.
        local = self.target.create_series(Series(title="Local"))
        self.target.create_episode(
            Episode(id=self.episode.id, series_id=local.id, title="Local episode", order=0)
        )
        for store, assets, renamed in (
            (self.source, self.source_assets, True),
            (self.target, self.target_assets, False),
        ):
            with self.subTest(renamed=renamed):
                result = import_series(store, assets, archive)
                self.assertEqual(result["renamed"], renamed)
                imported = store.get_series(result["series_id"])
                one, two = store.list_episodes(imported.id)
                self.assertNotEqual(one.id, self.episode.id)
                self.assertEqual(two.id == second.id, not renamed)
                self.assertEqual([p.id for p in one.panels], first_ids)
                self.assertEqual(
                    imported.edition_orders,
                    {
                        "export-tideline": {one.id: first_ids[::-1], two.id: second_ids},
                        "export-color-issue": {one.id: first_ids},
                    },
                )
        self.assertEqual(
            self.source.get_series(self.series.id).edition_orders, self.series.edition_orders
        )

    def test_duplicate_episode_ids_have_no_unambiguous_edition_order(self):
        output = io.BytesIO()
        with (
            zipfile.ZipFile(io.BytesIO(self.archive())) as original,
            zipfile.ZipFile(output, "w") as duplicate,
        ):
            for name in original.namelist():
                duplicate.writestr(name, original.read(name))
            another = self.episode.model_copy(update={"order": 1})
            duplicate.writestr("episodes/repeated.json", another.model_dump_json())
        with self.assertRaisesRegex(BundleError, "ID 重复"):
            import_series(self.source, self.source_assets, output.getvalue())
        self.assertEqual([s.id for s in self.source.list_series()], [self.series.id])

    def test_missing_episode_rejects_the_whole_bundle_before_publishing_assets(self):
        second = self.source.create_episode(Episode(series_id=self.series.id, title="Two", order=1))
        asset = self.source_assets.put(b"cover image")
        self.series.cover_asset_id = asset.id
        self.source.save_series(self.series)
        archive = self.archive()
        output = io.BytesIO()
        with (
            zipfile.ZipFile(io.BytesIO(archive)) as original,
            zipfile.ZipFile(output, "w") as incomplete,
        ):
            for name in original.namelist():
                if name != f"episodes/{second.id}.json":
                    incomplete.writestr(name, original.read(name))

        with self.assertRaisesRegex(BundleError, "清单标明 2 话，实际找到 1 话"):
            import_series(self.target, self.target_assets, output)
        self.assertEqual(self.target.list_series(), [])
        self.assertEqual(self.target.list_docs("profile"), [])
        self.assertEqual(self.target.list_docs("workflow"), [])
        self.assertEqual(self.target.asset_ids(), set())
        self.assertFalse(self.target_assets.path(asset).exists())

        result = import_series(self.target, self.target_assets, archive)
        self.assertEqual(result["episodes"], 2)
        self.assertFalse(result["renamed"])
        self.assertEqual(self.target_assets.read(asset.id), b"cover image")

    def test_invalid_episode_counts_cannot_hide_a_mismatch(self):
        for counts in (
            [],
            {"episodes": True},
            {"episodes": "1"},
            {"episodes": -1},
            {"episodes": 0},
        ):
            with self.subTest(counts=counts):
                output = io.BytesIO()
                manifest = {"format": "mio.bundle", "version": 1, "counts": counts}
                with zipfile.ZipFile(output, "w") as broken:
                    broken.writestr("manifest.json", json.dumps(manifest))
                    broken.writestr("series.json", self.series.model_dump_json())
                    broken.writestr("episodes/one.json", self.episode.model_dump_json())
                with self.assertRaisesRegex(BundleError, "清单"):
                    import_series(self.target, self.target_assets, output.getvalue())
        self.assertEqual(self.target.list_series(), [])

    def test_failed_import_rolls_back_series_documents_and_asset_metadata(self):
        asset = self.source_assets.put(b"bundle image")
        self.series.cover_asset_id = asset.id
        self.source.save_series(self.series)
        self.source.create_episode(Episode(series_id=self.series.id, title="Two", order=1))
        output = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(self.archive())) as original:
            with zipfile.ZipFile(output, "w") as broken:
                for name in original.namelist():
                    data = original.read(name)
                    if name.startswith("episodes/"):
                        episode = json.loads(data)
                        episode["order"] = 0
                        data = json.dumps(episode).encode()
                    broken.writestr(name, data)
        with self.assertRaises(Conflict):
            import_series(self.target, self.target_assets, output.getvalue())
        self.assertEqual(self.target.list_series(), [])
        self.assertEqual(self.target.list_docs("profile"), [])
        self.assertEqual(self.target.list_docs("workflow"), [])
        self.assertEqual(self.target.asset_ids(), set())
        result = import_series(self.target, self.target_assets, self.archive())
        self.assertFalse(result["renamed"])
        self.assertEqual(len(self.target.list_episodes(result["series_id"])), 2)
        self.assertEqual(self.target_assets.read(asset.id), b"bundle image")

    def add_conflicting_documents(self):
        self.target.put_doc(self.profile.model_copy(update={"name": "Local", "candidates": 9}))
        self.target.put_doc(
            self.workflow.model_copy(
                update={
                    "name": "Local",
                    "graph": {"1": {"class_type": "Text", "inputs": {"text": "local"}}},
                }
            )
        )

    def test_conflicting_recipe_ids_preserve_imported_and_local_recipes(self):
        self.add_conflicting_documents()
        result = import_series(self.target, self.target_assets, self.archive())
        imported = self.target.get_series(result["series_id"])
        profile = profile_for(self.target, imported)
        self.assertEqual(profile.candidates, 2)
        self.assertNotEqual(profile.id, self.profile.id)
        self.assertEqual(imported.variants[0].profile_id, profile.id)
        panel = self.target.list_episodes(imported.id)[0].panels[0]
        self.assertEqual(panel.overrides.profile_id, profile.id)
        for stage in [*profile.draft, *profile.final, *profile.edits.values()]:
            workflow = self.target.get_doc("workflow", stage.workflow_id)
            self.assertNotEqual(workflow.id, self.workflow.id)
            self.assertEqual(workflow.graph["1"]["inputs"]["text"], "source")
        self.assertEqual(self.target.get_doc("profile", self.profile.id).candidates, 9)
        self.assertEqual(
            self.target.get_doc("workflow", self.workflow.id).graph["1"]["inputs"]["text"],
            "local",
        )

    def test_conflicting_workflow_id_remaps_even_without_a_profile_collision(self):
        self.target.put_doc(
            self.workflow.model_copy(
                update={"graph": {"1": {"class_type": "Text", "inputs": {"text": "local"}}}}
            )
        )
        result = import_series(self.target, self.target_assets, self.archive())
        profile = profile_for(self.target, self.target.get_series(result["series_id"]))
        workflow = self.target.get_doc("workflow", profile.draft[0].workflow_id)
        self.assertEqual(workflow.graph["1"]["inputs"]["text"], "source")

    def test_frozen_recipe_remains_independent_when_document_ids_are_remapped(self):
        self.series.generation = GenerationSnapshot(
            profile_id=self.profile.id,
            profile=self.profile.model_dump(),
            profiles={self.profile.id: self.profile.model_dump()},
            workflows={self.workflow.id: self.workflow.model_dump()},
        )
        self.source.save_series(self.series)
        self.source.put_doc(self.profile.model_copy(update={"candidates": 5}))
        self.add_conflicting_documents()
        result = import_series(self.target, self.target_assets, self.archive())
        imported = self.target.get_series(result["series_id"])
        self.assertNotEqual(imported.default_profile_id, self.profile.id)
        frozen = imported.generation
        self.assertEqual(frozen.profile_id, imported.default_profile_id)
        self.assertEqual(frozen.profile["id"], imported.default_profile_id)
        self.assertEqual(
            profile_for(self.target, imported, imported.default_profile_id).candidates, 2
        )
        self.assertEqual(self.target.get_doc("profile", imported.default_profile_id).candidates, 5)
        workflow_id = frozen.profile["draft"][0]["workflow_id"]
        self.assertNotEqual(workflow_id, self.workflow.id)
        self.assertEqual(frozen.workflows[workflow_id]["id"], workflow_id)
        self.assertEqual(frozen.workflows[workflow_id]["graph"]["1"]["inputs"]["text"], "source")
