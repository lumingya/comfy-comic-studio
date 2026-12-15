"""Ordinary v2 panel editing preserves the meaning of existing image references."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from mio_server.api import create_app
from mio_server.auth import issue
from mio_server.models import AssetRef, Dialogue, Episode, Panel, PanelOverrides, Series, Take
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

    def test_undo_delete_restores_original_draft_and_keeps_new_take_and_survivor_edits(self):
        before = self.current()
        before.panel("a").overrides.raw_prompt = "refer_image(3)"
        self.store.save_episode(before)
        deleted = self.changed(
            self.client.post(
                self.prefix + "/panels/batch-delete",
                json={"panel_ids": ["a", "c"], "revision": before.revision},
            )
        )
        self.assert_d_still_references_b(deleted)
        deleted.panel("b").description = "later refer_image(2)"
        deleted.title = "Later"
        deleted.takes.append(Take(id="new", panel_id="b", asset_id="late", status="adopted"))
        command = {"deletion_revision": deleted.revision, "panel_ids": ["c", "a"]}
        self.store.save_episode(deleted)
        restored = self.changed(self.client.post(self.prefix + "/panels/undo-delete", json=command))
        self.assertEqual([p.id for p in restored.ordered_panels()], list("abcd"))
        self.assertEqual(restored.title, "Later")
        self.assertEqual(restored.takes, deleted.takes)
        self.assertEqual(restored.panel("b").description, "later refer_image(d)")
        for pid in "acd":
            self.assertEqual(restored.panel(pid), before.panel(pid))
        self.assert_d_still_references_b(restored)

    def test_undo_keeps_appended_panels_and_their_ordinal_references(self):
        deleted = self.changed(self.client.delete(self.prefix + "/panels/a"))
        self.changed(
            self.client.post(
                self.prefix + "/panels",
                json={"panel": {"id": "extra", "description": "refer_image(1)"}},
            ),
            201,
        )
        restored = self.changed(
            self.client.post(
                self.prefix + "/panels/undo-delete",
                json={"deletion_revision": deleted.revision, "panel_ids": ["a"]},
            )
        )
        self.assertEqual([p.id for p in restored.panels], [*list("abcd"), "extra"])
        self.assertEqual(restored.panel("extra").description, "refer_image(b)")

    def test_invalid_deletes_and_conflicting_undo_keep_all_changes_and_history(self):
        before = self.current()
        for ids, rev, status in [([], 1, 400), (["a", "unknown"], 1, 404), (["a"], 0, 409)]:
            response = self.client.post(
                self.prefix + "/panels/batch-delete", json={"panel_ids": ids, "revision": rev}
            )
            self.assertEqual(response.status_code, status)
            self.assertEqual(self.current(), before)
        deleted = self.changed(self.client.delete(self.prefix + "/panels/a"))
        revision = deleted.revision
        url = self.prefix + "/panels/undo-delete"

        def blocked(ids, rev=revision):
            current = self.current()
            history = self.store.episode_snapshots(current.id)
            response = self.client.post(url, json={"panel_ids": ids, "deletion_revision": rev})
            self.assertEqual(response.status_code, 409, response.text)
            self.assertEqual(self.current(), current)
            self.assertEqual(self.store.episode_snapshots(current.id), history)

        blocked(["a", "c"])
        blocked(["a"], rev=revision - 1)
        blocked(["a"], rev=revision + 1)
        deleted.strip.height = 1300
        self.store.save_episode(deleted)
        blocked(["a"])
        deleted.strip.height = 0
        deleted.panel("b").order, deleted.panel("c").order = 1, 0
        self.store.save_episode(deleted)
        blocked(["a"])

    def test_old_undo_cannot_replace_a_later_deletion_of_the_same_panel(self):
        url = self.prefix + "/panels/undo-delete"
        deleted = self.changed(self.client.delete(self.prefix + "/panels/a"))
        old = {"panel_ids": ["a"], "deletion_revision": deleted.revision}
        restored = self.changed(self.client.post(url, json=old))
        restored.panel("a").description = "Revised"
        self.store.save_episode(restored)
        latest = self.changed(self.client.delete(self.prefix + "/panels/a"))
        self.assertEqual(self.client.post(url, json=old).status_code, 409)
        self.assertEqual(self.current(), latest)
        restored = self.changed(
            self.client.post(url, json={**old, "deletion_revision": latest.revision})
        )
        self.assertEqual(restored.panel("a").description, "Revised")

    def test_recent_deletions_are_scoped_lazy_and_keep_text_available_after_a_conflict(self):
        url = self.prefix + "/panel-deletions"
        self.assertEqual(self.client.get(url).json(), [])
        original = self.current()
        original.panel("a").description = "First scene"
        original.panel("a").dialogues = [Dialogue(text="Hi"), Dialogue(text="Again")]
        original.panel("a").overrides.raw_negative = "minimal"
        original.panel("a").overrides.negative_prompt = "not in use"
        self.store.save_episode(original)
        first = self.changed(self.client.delete(self.prefix + "/panels/a"))
        second = self.changed(self.client.delete(self.prefix + "/panels/c"))
        with (
            patch.object(self.store, "episode_snapshot", side_effect=AssertionError),
            patch.object(self.store, "episode_snapshots", side_effect=AssertionError),
        ):
            listing = self.client.get(url).json()
        self.assertEqual(
            listing,
            [
                {"deleted_at": e.updated_at, "deletion_revision": e.revision, "count": 1}
                for e in [second, first]
            ],
        )
        preview = self.client.get(f"{url}/{first.revision}").json()
        self.assertIn("顺序", preview["conflict"])
        self.assertEqual(
            preview["panels"],
            [
                {
                    "id": "a",
                    "position": 1,
                    "description": "First scene",
                    "dialogues": ["Hi", "Again"],
                    "asset_id": None,
                    "lettering_count": 0,
                    "prompt": "{hero}",
                    "negative": "minimal",
                }
            ],
        )
        self.assertEqual(self.current(), second)
        self.assertEqual(self.client.get(f"{url}/1").status_code, 404)
        other = self.store.create_episode(Episode(series_id=self.series.id, title="Other", order=1))
        self.assertEqual(self.client.get(f"/api/v2/episodes/{other.id}/panel-deletions").json(), [])
        self.assertEqual(
            self.client.get(
                f"/api/v2/episodes/{other.id}/panel-deletions/{first.revision}"
            ).status_code,
            404,
        )
        self.ctx.trash.delete_episode(original.id)
        self.assertEqual(self.client.get(url).status_code, 404)
        self.assertEqual(self.client.get(f"{url}/{first.revision}").status_code, 404)

    def test_preview_accepts_only_the_reviewed_head_and_exposes_each_original_position(self):
        base = self.prefix + "/panel-deletions"
        ep = self.current()
        ep.take("history-take").status = "adopted"
        self.store.save_episode(ep)
        deleted = self.changed(
            self.client.post(self.prefix + "/panels/batch-delete", json={"panel_ids": ["d", "a"]})
        )
        url = f"{base}/{deleted.revision}"
        preview = self.client.get(url).json()
        self.assertIsNone(preview["conflict"])
        self.assertEqual([p["position"] for p in preview["panels"]], [1, 4])
        self.assertEqual(preview["panels"][1]["asset_id"], ep.take("history-take").asset_id)
        self.assertEqual(self.current(), deleted)
        self.store.update_episode(ep.id, lambda episode: setattr(episode, "title", "Revised"))
        command = {
            "panel_ids": ["d", "a"],
            "deletion_revision": deleted.revision,
            "expected_revision": preview["current_revision"],
        }
        restore = self.prefix + "/panels/undo-delete"
        self.assertEqual(self.client.post(restore, json=command).status_code, 409)
        self.assertEqual(len(self.client.get(base).json()), 1)
        command["expected_revision"] = self.client.get(url).json()["current_revision"]
        result = self.changed(self.client.post(restore, json=command))
        self.assertEqual(result.title, "Revised")
        self.assertEqual(result.panels, ep.panels)
        self.assertEqual(self.client.get(base).json(), [])
        self.assertEqual(self.client.get(url).status_code, 404)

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

    def test_batch_copy_is_one_ordered_group_with_stable_references_and_no_takes(self):
        before = self.current()
        before.panel("a").description = "refer_image(4)"
        before.panel("c").description = "Last selected"
        before.panel("c").locked = True
        before.panel("c").references = [AssetRef(panel_id="a")]
        self.store.save_episode(before)
        after = self.changed(
            self.client.post(
                self.prefix + "/panels/batch-duplicate",
                json={"panel_ids": ["c", "a"], "revision": before.revision},
            )
        )
        self.assertEqual(after.revision, before.revision + 1)
        ordered = after.ordered_panels()
        self.assertEqual([p.id for p in ordered[:3] + ordered[5:]], list("abcd"))
        self.assertEqual(len({p.id for p in ordered}), 6)
        first, second = ordered[3:5]
        self.assertEqual(references_in(first.description, after), ["d"])
        self.assertEqual(first.description, after.panel("a").description)
        self.assertEqual(second.description, "Last selected")
        self.assertEqual(second.references[0].panel_id, "a")
        self.assertTrue(after.panel("c").locked)
        self.assertFalse(second.locked)
        self.assertEqual(after.takes, before.takes)
        self.assert_d_still_references_b(after)

    def test_invalid_copies_missing_anchors_and_stale_structure_never_write_a_revision(self):
        before = self.current()
        snapshots = self.store.episode_snapshots(before.id)
        old = before.revision - 1
        for path, payload, status in [
            ("/batch-duplicate", {"panel_ids": []}, 400),
            ("/batch-duplicate", {"panel_ids": ["a", "a"]}, 400),
            ("/batch-duplicate", {"panel_ids": ["a", "gone"]}, 404),
            ("/batch-duplicate", {"panel_ids": ["a", "gone"], "revision": old}, 409),
            (f"/a/duplicate?revision={old}", None, 409),
            ("/reorder", {"order": list("dcba"), "revision": old}, 409),
            ("", {"panel": {}, "revision": old}, 409),
            ("/import", {"panels": [{}], "revision": old}, 409),
            ("", {"panel": {}, "after": "gone"}, 409),
            ("/import", {"panels": [{}], "after": "gone"}, 409),
        ]:
            with self.subTest(path=path, payload=payload):
                response = self.client.post(self.prefix + "/panels" + path, json=payload)
                self.assertEqual(response.status_code, status, response.text)
                self.assertEqual(self.current(), before)
                self.assertEqual(self.store.episode_snapshots(before.id), snapshots)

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
            ("POST", "/panels/batch-duplicate", {"panel_ids": ["a"]}),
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
