"""Ordinary v2 panel editing preserves the meaning of existing image references."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from mio_server.api import create_app
from mio_server.auth import issue
from mio_server.models import AssetRef, Episode, Panel, PanelOverrides, Series, Take
from mio_server.pipeline.panel_refs import references_in


class PanelReferenceStructureTests(unittest.TestCase):
    def setUp(self):
        from mio_server.context import AppContext

        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.ctx = AppContext.create(
            Path(temporary.name) / "workspace", autostart=False, seed_instance=False
        )
        self.addCleanup(self.ctx.close)
        self.ctx.updater.preferences(False)
        self.store = self.ctx.store
        self.series = self.store.create_series(
            Series(title="Stable references", variables={"hero": "Alice"})
        )
        self.episode = self.store.create_episode(
            Episode(
                id="reference-structure",
                series_id=self.series.id,
                title="One episode",
                order=0,
                panels=[
                    Panel(id=key, order=index, overrides=PanelOverrides(raw_prompt="{hero}"))
                    for index, key in enumerate("abcd")
                ],
                takes=[
                    Take(
                        id="history-take",
                        panel_id="d",
                        asset_id=self.ctx.assets.put(b"previous-image").id,
                        parameter_snapshot={"prompt": "refer_image(2)", "panel_id": "b"},
                    )
                ],
            )
        )
        self.episode.panel("d").overrides.raw_prompt = "{hero} continues refer_image(2)"
        self.store.save_episode(self.episode)
        token_doc, raw = issue("Reference editor", ["read", "write"])
        self.store.put_doc(token_doc)
        client = TestClient(create_app(self.ctx, serve_web=False), base_url="http://127.0.0.1")
        self.client = client.__enter__()
        self.addCleanup(client.__exit__, None, None, None)
        self.client.headers.update({"Authorization": f"Bearer {raw}"})
        self.prefix = f"/api/v2/episodes/{self.episode.id}"
        self.render_guard = patch.object(
            self.ctx.render,
            "render",
            side_effect=AssertionError("structural edits must not render"),
        )
        self.render_guard.start()
        self.addCleanup(self.render_guard.stop)

    def tearDown(self):
        self.assertEqual(self.ctx.engine.list(), [])

    def current(self):
        response = self.client.get(self.prefix)
        self.assertEqual(response.status_code, 200, response.text)
        return Episode.model_validate(response.json())

    def changed(self, response, expected_status=200):
        self.assertEqual(response.status_code, expected_status, response.text)
        return Episode.model_validate(response.json())

    def assert_d_still_references_b(self, episode):
        prompt = episode.panel("d").overrides.raw_prompt
        self.assertEqual(references_in(prompt, episode), ["b"])
        self.assertIn("{hero}", prompt)
        self.assertEqual(
            episode.take("history-take").parameter_snapshot,
            {"prompt": "refer_image(2)", "panel_id": "b"},
        )

    def test_delete_unrelated_predecessor_normalizes_existing_ordinal_reference(self):
        episode = self.changed(self.client.delete(self.prefix + "/panels/a"))
        self.assertEqual([panel.id for panel in episode.ordered_panels()], ["b", "c", "d"])
        self.assert_d_still_references_b(episode)
        self.assertIn("b", episode.panel("d").overrides.raw_prompt)

    def test_delete_referenced_panel_rejects_literal_or_structured_reference_atomically(self):
        for kind in ("literal", "structured"):
            with self.subTest(kind=kind):
                episode = self.current()
                panel = episode.panel("d")
                panel.overrides.raw_prompt = "refer_image(2)" if kind == "literal" else "{hero}"
                panel.references = [AssetRef(panel_id="b")] if kind == "structured" else []
                self.store.save_episode(episode)
                before = self.current().model_dump()
                history_before = self.store.episode_snapshots(episode.id)
                denied = self.client.delete(self.prefix + "/panels/b")
                self.assertEqual(denied.status_code, 409, denied.text)
                self.assertEqual(self.current().model_dump(), before)
                self.assertEqual(self.store.episode_snapshots(episode.id), history_before)

    def test_reorder_normalizes_description_raw_and_append_references_to_original_ids(self):
        episode = self.current()
        panel = episode.panel("d")
        panel.description = "seen in refer_image(2)"
        panel.overrides.append_prompt = "light from refer_image(2)"
        panel.references = [AssetRef(panel_id="b")]
        self.store.save_episode(episode)
        reordered = self.changed(
            self.client.post(self.prefix + "/panels/reorder", json={"order": ["b", "a", "c", "d"]})
        )
        self.assert_d_still_references_b(reordered)
        self.assertEqual(references_in(reordered.panel("d").description, reordered), ["b"])
        self.assertEqual(
            references_in(reordered.panel("d").overrides.append_prompt, reordered), ["b"]
        )
        self.assertEqual(reordered.panel("d").references[0].panel_id, "b")

    def test_insert_before_reference_target_preserves_existing_reference(self):
        episode = self.changed(
            self.client.post(
                self.prefix + "/panels",
                json={"panel": {"id": "new-panel", "description": "An interlude"}, "after": "a"},
            ),
            201,
        )
        self.assertEqual(
            [panel.id for panel in episode.ordered_panels()], ["a", "new-panel", "b", "c", "d"]
        )
        self.assert_d_still_references_b(episode)

    def test_duplicate_before_reference_target_preserves_existing_reference(self):
        episode = self.changed(self.client.post(self.prefix + "/panels/a/duplicate"))
        self.assertEqual(len(episode.panels), 5)
        self.assertEqual(episode.panel("b").order, 2)
        self.assert_d_still_references_b(episode)

    def test_duplicated_panel_keeps_its_original_reference_targets(self):
        original = self.current()
        original.panel("c").description = "refer_image(2)"
        original.panel("c").references = [AssetRef(panel_id="b")]
        self.store.save_episode(original)
        episode = self.changed(self.client.post(self.prefix + "/panels/c/duplicate"))
        copy = next(panel for panel in episode.panels if panel.id not in {"a", "b", "c", "d"})
        self.assertEqual(references_in(copy.description, episode), ["b"])
        self.assertEqual(copy.references[0].panel_id, "b")
        self.assertEqual(references_in(episode.panel("c").description, episode), ["b"])
        self.assert_d_still_references_b(episode)

    def test_bulk_delete_preserves_existing_reference_and_rejects_deleting_target(self):
        before = self.current().model_dump()
        denied = self.client.post(
            self.prefix + "/panels/batch-delete", json={"panel_ids": ["a", "b"]}
        )
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertEqual(self.current().model_dump(), before)
        episode = self.changed(
            self.client.post(self.prefix + "/panels/batch-delete", json={"panel_ids": ["a", "c"]})
        )
        self.assertEqual([panel.id for panel in episode.ordered_panels()], ["b", "d"])
        self.assert_d_still_references_b(episode)

    def test_bulk_insert_preserves_existing_reference(self):
        episode = self.changed(
            self.client.post(
                self.prefix + "/panels/import",
                json={
                    "after": "a",
                    "panels": [
                        {"description": "An interlude"},
                        {"description": "Another interlude"},
                    ],
                },
            ),
            201,
        )
        ordered = episode.ordered_panels()
        self.assertEqual([panel.id for panel in ordered[3:]], ["b", "c", "d"])
        self.assert_d_still_references_b(episode)

    def test_appended_panel_can_reference_existing_first_panel_without_rewriting_new_prompt(self):
        episode = self.changed(
            self.client.post(
                self.prefix + "/panels",
                json={"panel": {"id": "diary-next", "description": "continuation refer_image(1)"}},
            ),
            201,
        )
        self.assertEqual(episode.ordered_panels()[-1].id, "diary-next")
        self.assertEqual(references_in(episode.panel("diary-next").description, episode), ["a"])
        self.assertEqual(episode.panel("diary-next").description, "continuation refer_image(1)")
        self.assert_d_still_references_b(episode)

    def test_noop_reorder_and_end_append_preserve_variable_reference_expressions(self):
        for expression, value in (("refer_image({prior})", "2"), ("{prior}", "refer_image(2)")):
            with self.subTest(expression=expression):
                self.series.variables["prior"] = value
                self.store.save_series(self.series)
                episode = self.current()
                episode.panel("d").overrides.raw_prompt = expression
                self.store.save_episode(episode)
                ids = [panel.id for panel in episode.ordered_panels()]
                same = self.changed(
                    self.client.post(self.prefix + "/panels/reorder", json={"order": ids})
                )
                self.assertEqual(same.panel("d").overrides.raw_prompt, expression)
                appended = self.changed(
                    self.client.post(
                        self.prefix + "/panels", json={"panel": {"description": "End"}}
                    ),
                    201,
                )
                self.assertEqual(appended.panel("d").overrides.raw_prompt, expression)

    def test_shifted_hidden_variable_reference_rejects_each_structural_operation_atomically(self):
        self.series.variables["prior"] = "refer_image(2)"
        self.store.save_series(self.series)
        episode = self.current()
        episode.panel("d").overrides.raw_prompt = "{prior}"
        self.store.save_episode(episode)
        before = self.current().model_dump()
        requests = [
            ("DELETE", "/panels/a", None),
            ("POST", "/panels/reorder", {"order": ["b", "a", "c", "d"]}),
            ("POST", "/panels", {"panel": {"description": "Inserted"}, "after": "a"}),
            ("POST", "/panels/a/duplicate", None),
            ("POST", "/panels/batch-delete", {"panel_ids": ["a", "c"]}),
            ("POST", "/panels/import", {"panels": [{"description": "Inserted"}], "after": "a"}),
        ]
        for method, suffix, body in requests:
            with self.subTest(suffix=suffix):
                denied = self.client.request(method, self.prefix + suffix, json=body)
                self.assertEqual(denied.status_code, 409, denied.text)
                self.assertEqual(self.current().model_dump(), before)

    def test_closed_import_remaps_internal_explicit_structured_and_ordinal_references(self):
        episode = self.changed(
            self.client.post(
                self.prefix + "/panels/import",
                json={
                    "after": "a",
                    "panels": [
                        {"id": "old-first", "order": 0, "description": "A starting frame"},
                        {
                            "id": "old-second",
                            "order": 1,
                            "description": "refer_image(1)",
                            "overrides": {"raw_prompt": "refer_image('old-first')"},
                            "references": [{"panel_id": "old-first"}],
                        },
                    ],
                },
            ),
            201,
        )
        first, second = episode.ordered_panels()[1:3]
        self.assertNotIn(first.id, {"old-first", "old-second", "a", "b", "c", "d"})
        self.assertNotIn(second.id, {"old-first", "old-second", "a", "b", "c", "d"})
        self.assertEqual(references_in(second.description, episode), [first.id])
        self.assertEqual(references_in(second.overrides.raw_prompt, episode), [first.id])
        self.assertEqual(second.references[0].panel_id, first.id)
        self.assert_d_still_references_b(episode)

    def test_partial_import_with_original_ordinal_positions_rejects_atomically(self):
        before = self.current().model_dump()
        denied = self.client.post(
            self.prefix + "/panels/import",
            json={
                "after": "a",
                "panels": [
                    {"id": "old-second", "order": 1, "description": "An incomplete selection"},
                    {"id": "old-third", "order": 2, "description": "refer_image(1)"},
                ],
            },
        )
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertEqual(self.current().model_dump(), before)

    def test_history_restore_keeps_original_reference_identity_and_rejects_missing_target(self):
        original_revision = self.current().revision
        self.changed(
            self.client.patch(
                self.prefix + "/panels/d", json={"changes": {"overrides": {"raw_prompt": "{hero}"}}}
            )
        )
        self.changed(self.client.delete(self.prefix + "/panels/a"))
        restored = self.changed(
            self.client.post(
                self.prefix + "/panels/d/restore", json={"revision": original_revision}
            )
        )
        self.assert_d_still_references_b(restored)
        self.assertIn("b", restored.panel("d").overrides.raw_prompt)
        self.changed(
            self.client.patch(
                self.prefix + "/panels/d", json={"changes": {"overrides": {"raw_prompt": "{hero}"}}}
            )
        )
        self.changed(self.client.delete(self.prefix + "/panels/b"))
        before = self.current().model_dump()
        denied = self.client.post(
            self.prefix + "/panels/d/restore", json={"revision": original_revision}
        )
        self.assertEqual(denied.status_code, 409, denied.text)
        self.assertEqual(self.current().model_dump(), before)


if __name__ == "__main__":
    unittest.main()
