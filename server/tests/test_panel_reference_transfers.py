"""Episode copies, moves and portable imports retain cross-panel image semantics."""

import base64
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from mio_server.context import AppContext
from mio_server.creation_kits import export_kit, import_kit
from mio_server.creation_kits.models import KitImport, KitSelection
from mio_server.longform import copy_episode, transfer_panels
from mio_server.longform.models import EpisodeCopy, PanelTransfer
from mio_server.models import AssetRef, Episode, Panel, PanelOverrides, Series, Take, VariantSet
from mio_server.pipeline.panel_refs import references_in
from mio_server.storage import Conflict


class PanelReferenceTransferTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.ctx = AppContext.create(
            Path(temporary.name) / "source", autostart=False, seed_instance=False
        )
        self.addCleanup(self.ctx.close)
        self.ctx.updater.preferences(False)
        self.store = self.ctx.store
        self.series = self.store.create_series(
            Series(title="Reference story", variables={"hero": "Alice"})
        )
        self.source = self.store.create_episode(
            Episode(
                id="source",
                series_id=self.series.id,
                title="Source",
                order=0,
                panels=[Panel(id=key, order=index) for index, key in enumerate("abcd")],
            )
        )
        self.target = self.store.create_episode(
            Episode(
                id="target",
                series_id=self.series.id,
                title="Target",
                order=1,
                panels=[Panel(id="target-first", order=0), Panel(id="target-second", order=1)],
            )
        )
        self.workspace = Path(temporary.name)

    def save_source(self):
        self.store.save_episode(self.source)
        self.source = self.store.get_episode(self.source.id)

    def command(self, panel_ids, **kwargs):
        return PanelTransfer(
            source_episode_id=self.source.id,
            target_episode_id=self.target.id,
            source_revision=self.source.revision,
            target_revision=self.target.revision,
            panel_ids=panel_ids,
            **kwargs,
        )

    def documents(self):
        return [episode.model_dump() for episode in self.store.list_episodes(self.series.id)]

    def test_episode_copy_remaps_structured_and_literal_references_without_rewriting_provenance(
        self,
    ):
        panel = self.source.panel("c")
        panel.reference_mode = "manual"
        panel.references = [AssetRef(panel_id="a")]
        panel.description = "{hero} continues from refer_image(1)"
        panel.overrides = PanelOverrides(
            raw_prompt="{hero} near refer_image('b')", append_prompt='light of refer_image("a")'
        )
        provenance = {
            "prompt": "refer_image(1) {hero}",
            "refs": [{"owner": "panel:a", "asset_id": "original-rendered-reference"}],
        }
        self.source.takes = [
            Take(
                id="old-take",
                panel_id="c",
                asset_id="existing-art",
                job_id="original-job",
                parameter_snapshot=provenance,
            )
        ]
        self.save_source()
        before = self.source.model_dump()
        copied = copy_episode(self.ctx, self.source.id, EpisodeCopy(revision=self.source.revision))
        clone = copied.episode.panel(copied.panel_ids["c"])
        self.assertEqual(clone.references[0].panel_id, copied.panel_ids["a"])
        self.assertEqual(references_in(clone.description, copied.episode), [copied.panel_ids["a"]])
        self.assertEqual(
            references_in(clone.overrides.raw_prompt, copied.episode), [copied.panel_ids["b"]]
        )
        self.assertEqual(
            references_in(clone.overrides.append_prompt, copied.episode), [copied.panel_ids["a"]]
        )
        for text, key in (
            (clone.description, "a"),
            (clone.overrides.raw_prompt, "b"),
            (clone.overrides.append_prompt, "a"),
        ):
            self.assertIn(copied.panel_ids[key], text)
        self.assertIn("{hero}", clone.description)
        self.assertIn("{hero}", clone.overrides.raw_prompt)
        take = copied.episode.take(copied.take_ids["old-take"])
        self.assertEqual(take.parameter_snapshot, provenance)
        self.assertIsNone(take.job_id)
        self.assertEqual(self.store.get_episode(self.source.id).model_dump(), before)

    def test_copied_subset_keeps_original_ordinal_target_after_appending_to_another_episode(self):
        self.source.panel("c").description = "{hero} sees refer_image(2)"
        self.source.panel("c").references = [AssetRef(panel_id="b")]
        self.save_source()
        before = self.source.model_dump()
        result = transfer_panels(self.ctx, self.series.id, self.command(["b", "c"]))
        clone = result.target.panel(result.panel_ids["c"])
        self.assertEqual(result.target.panel(result.panel_ids["b"]).order, 2)
        self.assertEqual(references_in(clone.description, result.target), [result.panel_ids["b"]])
        self.assertEqual(clone.references[0].panel_id, result.panel_ids["b"])
        self.assertIn(result.panel_ids["b"], clone.description)
        self.assertIn("{hero}", clone.description)
        self.assertEqual(self.store.get_episode(self.source.id).model_dump(), before)

    def test_moved_subset_keeps_original_ordinal_target_after_appending_to_another_episode(self):
        self.source.panel("c").overrides.append_prompt = "continue refer_image(2)"
        self.source.panel("c").references = [AssetRef(panel_id="b")]
        self.save_source()
        result = transfer_panels(self.ctx, self.series.id, self.command(["b", "c"], mode="move"))
        self.assertEqual(result.panel_ids, {"b": "b", "c": "c"})
        self.assertEqual(result.target.panel("b").order, 2)
        self.assertEqual(
            references_in(result.target.panel("c").overrides.append_prompt, result.target), ["b"]
        )
        self.assertEqual(result.target.panel("c").references[0].panel_id, "b")
        self.assertEqual([panel.id for panel in result.source.ordered_panels()], ["a", "d"])

    def test_subset_copy_rejects_outgoing_structured_or_prompt_references_atomically(self):
        for kind in ("structured", "description", "raw_prompt", "append_prompt"):
            with self.subTest(kind=kind):
                panel = self.source.panel("b")
                panel.references = []
                panel.description = ""
                panel.overrides = PanelOverrides()
                if kind == "structured":
                    panel.references = [AssetRef(panel_id="a")]
                elif kind == "description":
                    panel.description = "refer_image(1)"
                else:
                    setattr(panel.overrides, kind, "refer_image('a')")
                self.save_source()
                before = self.documents()
                with self.assertRaises(Conflict):
                    transfer_panels(self.ctx, self.series.id, self.command(["b"]))
                self.assertEqual(self.documents(), before)

    def test_subset_move_rejects_remaining_to_selected_references_atomically(self):
        for kind in ("structured", "description", "raw_prompt", "append_prompt"):
            with self.subTest(kind=kind):
                panel = self.source.panel("c")
                panel.references = []
                panel.description = ""
                panel.overrides = PanelOverrides()
                if kind == "structured":
                    panel.references = [AssetRef(panel_id="a")]
                elif kind == "description":
                    panel.description = "refer_image(1)"
                else:
                    setattr(panel.overrides, kind, "refer_image('a')")
                self.save_source()
                before = self.documents()
                with self.assertRaises(Conflict):
                    transfer_panels(self.ctx, self.series.id, self.command(["a"], mode="move"))
                self.assertEqual(self.documents(), before)

    def test_move_normalizes_remaining_ordinals_before_source_resequence_and_honors_locks(self):
        self.source.panel("c").description = "refer_image(2) {hero}"
        self.source.panel("c").locked = True
        self.source.panel("d").overrides.raw_prompt = "refer_image(3)"
        self.save_source()
        before = self.documents()
        with self.assertRaises(Conflict):
            transfer_panels(self.ctx, self.series.id, self.command(["a"], mode="move"))
        self.assertEqual(self.documents(), before)
        result = transfer_panels(
            self.ctx,
            self.series.id,
            self.command(["a"], mode="move", include_locked=True),
        )
        self.assertEqual([panel.id for panel in result.source.ordered_panels()], ["b", "c", "d"])
        self.assertEqual(references_in(result.source.panel("c").description, result.source), ["b"])
        self.assertEqual(
            references_in(result.source.panel("d").overrides.raw_prompt, result.source), ["c"]
        )
        self.assertIn("{hero}", result.source.panel("c").description)

    def test_move_does_not_touch_locked_remaining_prompt_if_ordinal_meaning_is_unchanged(self):
        self.source.panel("c").description = "refer_image(2) {hero}"
        self.source.panel("c").locked = True
        self.save_source()
        result = transfer_panels(self.ctx, self.series.id, self.command(["d"], mode="move"))
        self.assertEqual(result.source.panel("c").description, "refer_image(2) {hero}")
        self.assertEqual(references_in(result.source.panel("c").description, result.source), ["b"])

    def test_unresolved_reference_variables_are_rejected_on_copy_or_move_without_writes(self):
        self.source.panel("c").description = "{hero} refer_image({next_panel})"
        self.save_source()
        before = self.documents()
        with self.assertRaises(Conflict):
            copy_episode(self.ctx, self.source.id, EpisodeCopy(revision=self.source.revision))
        self.assertEqual(self.documents(), before)
        with self.assertRaises(Conflict):
            transfer_panels(self.ctx, self.series.id, self.command(["c"], mode="move"))
        self.assertEqual(self.documents(), before)

    def test_creation_kit_import_remaps_reference_ids_without_mutating_export_source(self):
        panel = self.source.panel("c")
        panel.references = [AssetRef(panel_id="a")]
        panel.description = "{hero} refer_image(1)"
        panel.overrides = PanelOverrides(
            raw_prompt="refer_image('b') {hero}", append_prompt='refer_image("a")'
        )
        self.save_source()
        before = self.source.model_dump()
        archive = export_kit(
            self.ctx, KitSelection(series_id=self.series.id, episode_ids=[self.source.id])
        )
        target = AppContext.create(
            self.workspace / "imported", autostart=False, seed_instance=False
        )
        try:
            imported = import_kit(
                target,
                KitImport(
                    archive_base64=base64.b64encode(archive).decode("ascii"),
                    profiles={"profile_default": {"unbound": True}},
                    idempotency_key="panel-reference-import",
                ),
            )
            episode = target.store.get_episode(imported.episode_ids[0])
            pmap = {old: imported.id_map["panels"][f"{self.source.id}/{old}"] for old in "abcd"}
            clone = episode.panel(pmap["c"])
            self.assertEqual(clone.references[0].panel_id, pmap["a"])
            self.assertEqual(references_in(clone.description, episode), [pmap["a"]])
            self.assertEqual(references_in(clone.overrides.raw_prompt, episode), [pmap["b"]])
            self.assertEqual(references_in(clone.overrides.append_prompt, episode), [pmap["a"]])
            self.assertIn("{hero}", clone.description)
            self.assertIn("{hero}", clone.overrides.raw_prompt)
            self.assertEqual(self.store.get_episode(self.source.id).model_dump(), before)
        finally:
            target.close()

    def test_creation_kit_import_rejects_unresolved_reference_variable_without_partial_writes(self):
        archive = export_kit(
            self.ctx, KitSelection(series_id=self.series.id, episode_ids=[self.source.id])
        )
        with zipfile.ZipFile(io.BytesIO(archive)) as source:
            files = {name: source.read(name) for name in source.namelist()}
        payload = json.loads(files["kit.json"])
        payload["episodes"][0]["panels"][2]["description"] = "{hero} refer_image({next_panel})"
        files["kit.json"] = json.dumps(payload).encode("utf-8")
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as destination:
            for name, content in files.items():
                destination.writestr(name, content)
        target = AppContext.create(
            self.workspace / "invalid-import", autostart=False, seed_instance=False
        )
        try:
            before = [series.model_dump() for series in target.store.list_series()]
            with self.assertRaises(Conflict):
                import_kit(
                    target,
                    KitImport(
                        archive_base64=base64.b64encode(buffer.getvalue()).decode("ascii"),
                        profiles={"profile_default": {"unbound": True}},
                        idempotency_key="invalid-reference-import",
                    ),
                )
            self.assertEqual([series.model_dump() for series in target.store.list_series()], before)
        finally:
            target.close()

    def test_series_variable_cannot_hide_a_reference_during_copy_or_transfer(self):
        self.series.variables["prior"] = "refer_image(1)"
        self.store.save_series(self.series)
        self.source.panel("c").overrides.raw_prompt = "{hero} continues from {prior}"
        self.save_source()
        before = self.documents()
        with self.assertRaises(Conflict):
            copy_episode(self.ctx, self.source.id, EpisodeCopy(revision=self.source.revision))
        self.assertEqual(self.documents(), before)
        for mode in ("copy", "move"):
            with self.subTest(mode=mode), self.assertRaises(Conflict):
                transfer_panels(self.ctx, self.series.id, self.command(["a", "c"], mode=mode))
            self.assertEqual(self.documents(), before)

    def test_variant_variable_cannot_hide_a_reference_during_copy_or_transfer(self):
        self.series.variables["prior"] = "an ordinary backdrop"
        self.series.variants = [
            VariantSet(
                id="continuity",
                name="Continuity",
                variables={"prior": "refer_image(1)"},
            )
        ]
        self.store.save_series(self.series)
        self.source.panel("c").overrides.raw_prompt = "{hero} continues from {prior}"
        self.save_source()
        before = self.documents()
        with self.assertRaises(Conflict):
            copy_episode(self.ctx, self.source.id, EpisodeCopy(revision=self.source.revision))
        self.assertEqual(self.documents(), before)
        for mode in ("copy", "move"):
            with self.subTest(mode=mode), self.assertRaises(Conflict):
                transfer_panels(self.ctx, self.series.id, self.command(["a", "c"], mode=mode))
            self.assertEqual(self.documents(), before)

    def test_creation_kit_import_rejects_hidden_series_or_variant_references_atomically(self):
        self.source.panel("c").overrides.raw_prompt = "{hero} continues from {prior}"
        self.save_source()
        target = AppContext.create(
            self.workspace / "hidden-reference-import", autostart=False, seed_instance=False
        )
        try:
            before = [series.model_dump() for series in target.store.list_series()]
            for kind in ("series", "variant"):
                with self.subTest(kind=kind):
                    self.series.variables["prior"] = (
                        "refer_image(1)" if kind == "series" else "an ordinary backdrop"
                    )
                    self.series.variants = (
                        []
                        if kind == "series"
                        else [
                            VariantSet(
                                id="continuity",
                                name="Continuity",
                                variables={"prior": "refer_image(1)"},
                            )
                        ]
                    )
                    self.store.save_series(self.series)
                    archive = export_kit(
                        self.ctx,
                        KitSelection(series_id=self.series.id, episode_ids=[self.source.id]),
                    )
                    with self.assertRaises(Conflict):
                        import_kit(
                            target,
                            KitImport(
                                archive_base64=base64.b64encode(archive).decode("ascii"),
                                profiles={"profile_default": {"unbound": True}},
                                idempotency_key=f"hidden-reference-{kind}",
                            ),
                        )
                    self.assertEqual(
                        [series.model_dump() for series in target.store.list_series()], before
                    )
        finally:
            target.close()

    def test_move_rejects_hidden_remaining_ordinal_instead_of_rebinding_it_after_resequence(self):
        self.series.variables["prior"] = "refer_image(2)"
        self.store.save_series(self.series)
        self.source.panel("c").overrides.raw_prompt = "{prior} {hero}"
        self.save_source()
        before = self.documents()
        with self.assertRaises(Conflict):
            transfer_panels(
                self.ctx,
                self.series.id,
                self.command(["a"], mode="move", include_locked=True),
            )
        self.assertEqual(self.documents(), before)


if __name__ == "__main__":
    unittest.main()
