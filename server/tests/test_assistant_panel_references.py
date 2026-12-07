"""Accepted script edits preserve image-reference identities as one atomic proposal."""

import copy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from mio_server.api import create_app
from mio_server.auth import issue
from mio_server.context import AppContext
from mio_server.models import (
    AssetRef,
    Bible,
    Character,
    Episode,
    Panel,
    Series,
    Take,
)
from mio_server.pipeline import assistant as A
from mio_server.pipeline.panel_refs import references_in


class AssistantPanelReferenceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.ctx = AppContext.create(
            Path(temporary.name) / "workspace", autostart=False, seed_instance=False
        )
        self.addCleanup(self.ctx.close)
        self.ctx.updater.preferences(False)
        self.store = self.ctx.store
        self.series = self.store.create_series(
            Series(
                title="Reference review",
                variables={"hero": "Alice"},
                bible=Bible(characters=[Character(id="actor", name="Original", age=26)]),
            )
        )
        self.episode = self.store.create_episode(
            Episode(
                id="assistant-references",
                series_id=self.series.id,
                title="One episode",
                order=0,
                panels=[Panel(id=key, order=index) for index, key in enumerate("abcd")],
                takes=[
                    Take(
                        id="history-take",
                        panel_id="d",
                        asset_id="existing-image",
                        parameter_snapshot={"prompt": "refer_image(2)"},
                    )
                ],
            )
        )
        self.episode.panel("d").overrides.raw_prompt = "{hero} refer_image(2)"
        self.store.save_episode(self.episode)
        token_doc, raw = issue("Script editor", ["read", "write"])
        self.store.put_doc(token_doc)
        client = TestClient(create_app(self.ctx, serve_web=False), base_url="http://127.0.0.1")
        self.client = client.__enter__()
        self.addCleanup(client.__exit__, None, None, None)
        self.client.headers.update({"Authorization": f"Bearer {raw}"})
        self.prefix = f"/api/v2/episodes/{self.episode.id}"
        render_guard = patch.object(
            self.ctx.render,
            "render",
            side_effect=AssertionError("accepting script edits must not render"),
        )
        render_guard.start()
        self.addCleanup(render_guard.stop)

    def tearDown(self):
        self.assertEqual(self.ctx.engine.list(), [])

    def current(self):
        return self.store.get_episode(self.episode.id)

    def proposal(self):
        episode = self.current()
        series = self.store.get_series(self.series.id)
        return series, episode, A.normalized_view(series, episode)

    def apply(self, ops, *, revision=None, expected_status=200):
        response = self.client.post(
            self.prefix + "/assistant/apply",
            json={
                "ops": ops,
                "accepted": [op["id"] for op in ops],
                "base_revision": self.current().revision if revision is None else revision,
            },
        )
        self.assertEqual(response.status_code, expected_status, response.text)
        return response.json()

    def remove(self, target):
        return {"id": "remove-" + target, "op": "remove_panel", "target": target}

    def assert_original_take_untouched(self, episode):
        self.assertEqual(
            episode.take("history-take").parameter_snapshot, {"prompt": "refer_image(2)"}
        )

    def test_accepted_remove_normalizes_surviving_raw_reference_to_original_target(self):
        self.apply([self.remove("a")])
        episode = self.current()
        self.assertEqual([panel.id for panel in episode.ordered_panels()], ["b", "c", "d"])
        prompt = episode.panel("d").overrides.raw_prompt
        self.assertEqual(references_in(prompt, episode), ["b"])
        self.assertIn("b", prompt)
        self.assertIn("{hero}", prompt)
        self.assert_original_take_untouched(episode)

    def test_accepted_reorder_and_addition_preserve_existing_reference_identity(self):
        series, episode, revised = self.proposal()
        by_id = {panel["id"]: panel for panel in revised["panels"]}
        addition = {**copy.deepcopy(by_id["a"]), "id": "new-panel", "description": "An interlude"}
        revised["panels"] = [by_id["c"], by_id["a"], addition, by_id["b"], by_id["d"]]
        ops = A.diff(series, episode, revised)
        self.apply(list(reversed(ops)))
        result = self.current()
        self.assertEqual(
            [panel.id for panel in result.ordered_panels()], ["c", "a", "new-panel", "b", "d"]
        )
        self.assertEqual(references_in(result.panel("d").overrides.raw_prompt, result), ["b"])
        self.assert_original_take_untouched(result)

    def test_removing_referenced_source_rejects_literal_and_structured_refs_atomically(self):
        for kind in ("literal", "structured"):
            with self.subTest(kind=kind):
                episode = self.current()
                panel = episode.panel("d")
                panel.overrides.raw_prompt = "refer_image(2)" if kind == "literal" else "{hero}"
                panel.references = [AssetRef(panel_id="b")] if kind == "structured" else []
                self.store.save_episode(episode)
                before = self.current().model_dump()
                snapshots = self.store.episode_snapshots(episode.id)
                self.apply([self.remove("b")], expected_status=409)
                self.assertEqual(self.current().model_dump(), before)
                self.assertEqual(self.store.episode_snapshots(episode.id), snapshots)

    def test_removing_source_and_dependent_together_does_not_leave_a_dangling_reference(self):
        self.apply([self.remove("b"), self.remove("d")])
        episode = self.current()
        self.assertEqual([panel.id for panel in episode.ordered_panels()], ["a", "c"])
        self.assert_original_take_untouched(episode)

    def test_description_reference_removed_in_same_proposal_allows_source_removal(self):
        episode = self.current()
        episode.panel("d").overrides.raw_prompt = None
        episode.panel("d").description = "refer_image(2)"
        self.store.save_episode(episode)
        series, episode, revised = self.proposal()
        revised["panels"] = [panel for panel in revised["panels"] if panel["id"] != "b"]
        next(panel for panel in revised["panels"] if panel["id"] == "d")["description"] = (
            "A new view"
        )
        self.apply(A.diff(series, episode, revised))
        result = self.current()
        self.assertIsNone(result.panel("b"))
        self.assertEqual(result.panel("d").description, "A new view")

    def test_removing_description_reference_still_checks_unreviewed_raw_override(self):
        episode = self.current()
        episode.panel("d").description = "refer_image(2)"
        self.store.save_episode(episode)
        series, episode, revised = self.proposal()
        revised["panels"] = [panel for panel in revised["panels"] if panel["id"] != "b"]
        next(panel for panel in revised["panels"] if panel["id"] == "d")["description"] = (
            "A new view"
        )
        before = self.current().model_dump()
        self.apply(A.diff(series, episode, revised), expected_status=409)
        self.assertEqual(self.current().model_dump(), before)

    def test_changed_description_reference_uses_preedit_identity_before_reorder(self):
        episode = self.current()
        episode.panel("d").overrides.raw_prompt = None
        episode.panel("d").description = "refer_image(2)"
        self.store.save_episode(episode)
        series, episode, revised = self.proposal()
        by_id = {panel["id"]: panel for panel in revised["panels"]}
        by_id["d"]["description"] = "A replacement using refer_image(3)"
        revised["panels"] = [by_id["c"], by_id["a"], by_id["d"]]
        self.apply(A.diff(series, episode, revised))
        result = self.current()
        self.assertEqual([panel.id for panel in result.ordered_panels()], ["c", "a", "d"])
        self.assertEqual(references_in(result.panel("d").description, result), ["c"])
        self.assertIn("c", result.panel("d").description)
        self.assertIsNone(result.panel("b"))

    def test_affected_hidden_reference_rejects_without_changing_episode(self):
        self.series.variables["prior"] = "refer_image(2)"
        self.store.save_series(self.series)
        episode = self.current()
        episode.panel("d").overrides.raw_prompt = "{prior}"
        self.store.save_episode(episode)
        before = self.current().model_dump()
        self.apply([self.remove("a")], expected_status=409)
        self.assertEqual(self.current().model_dump(), before)

    def test_noop_and_end_append_allow_unchanged_variable_reference_expression(self):
        self.series.variables["prior"] = "2"
        self.store.save_series(self.series)
        episode = self.current()
        episode.panel("d").overrides.raw_prompt = "refer_image({prior})"
        self.store.save_episode(episode)
        self.apply(
            [{"id": "same-order", "op": "reorder", "target": episode.id, "order": list("abcd")}]
        )
        self.assertEqual(self.current().panel("d").overrides.raw_prompt, "refer_image({prior})")
        series, episode, revised = self.proposal()
        revised["panels"].append(
            {**copy.deepcopy(revised["panels"][-1]), "id": "new-final", "description": "End"}
        )
        self.apply(A.diff(series, episode, revised))
        self.assertEqual(self.current().panel("d").overrides.raw_prompt, "refer_image({prior})")
        self.assertEqual(self.current().ordered_panels()[-1].id, "new-final")

    def test_locked_survivor_blocks_implicit_reference_rewrite(self):
        episode = self.current()
        episode.panel("d").locked = True
        self.store.save_episode(episode)
        before = self.current().model_dump()
        self.apply([self.remove("a")], expected_status=409)
        self.assertEqual(self.current().model_dump(), before)

    def test_stale_revision_rolls_back_other_valid_series_edits_and_reference_changes(self):
        series, episode, revised = self.proposal()
        revised["characters"][0]["name"] = "Proposed"
        ops = A.diff(series, episode, revised) + [self.remove("a")]
        base_revision = episode.revision
        episode.title = "Concurrent author title"
        self.store.save_episode(episode)
        before_episode = self.current().model_dump()
        before_series = self.store.get_series(self.series.id).model_dump()
        snapshots = self.store.episode_snapshots(episode.id)
        self.apply(ops, revision=base_revision, expected_status=409)
        self.assertEqual(self.current().model_dump(), before_episode)
        self.assertEqual(self.store.get_series(self.series.id).model_dump(), before_series)
        self.assertEqual(self.store.episode_snapshots(episode.id), snapshots)


if __name__ == "__main__":
    unittest.main()
