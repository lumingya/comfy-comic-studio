"""Submitting a draft freezes inputs, never a right to replace a later author choice."""

from mio_server.models import AssetRef, PanelWidth, TakeStatus
from mio_server.pipeline.draft_guard import previous_draft

from .test_render_qa import Harness


class DeliveryTests(Harness):
    def change(self, func):
        self.store.update_episode(self.episode.id, lambda ep: func(ep.panel("p02")))

    def submit(self, **kw):
        return self.render.render(self.episode.id, ["p02"], candidates=1, adopt_first=True, **kw)

    def test_edit_during_render_keeps_old_result_even_after_qa_and_doesnt_redraw(self):
        job = self.render.render(self.episode.id, ["p02", "p03"], candidates=1, adopt_first=True)
        self.change(lambda p: setattr(p, "description", "深夜的海边"))
        ep = self.run_job(job)
        old = next(t for t in ep.takes if t.panel_id == "p02")
        self.assertEqual(old.status, TakeStatus.candidate)
        self.assertTrue(old.parameter_snapshot["previous_draft"])
        self.assertNotIn("深夜的海边", old.parameter_snapshot["prompt"])
        self.assertIsNotNone(ep.adopted("p03"))
        ep = self.run_job(self.qa.submit(ep.id, votes=1, faces=False))
        self.assertIsNone(ep.adopted("p02"))
        self.assertEqual(len(self.engine.list()), 2)
        self.assertTrue(ep.take(old.id).qa.passed)

    def test_width_is_a_generation_input(self):
        job = self.submit()
        self.change(lambda p: setattr(p, "width_mode", PanelWidth.inset))
        ep = self.run_job(job)
        self.assertTrue(ep.takes[0].parameter_snapshot["previous_draft"])
        self.assertIsNone(ep.adopted("p02"))

    def test_variable_can_be_bound_to_a_node_even_when_absent_from_the_prompt(self):
        self.change(lambda p: p.overrides.values.update({"$color": "orange"}))
        job = self.submit()
        self.change(lambda p: p.overrides.values.update({"$color": "violet"}))
        ep = self.run_job(job)
        self.assertTrue(ep.takes[0].parameter_snapshot["previous_draft"])
        self.assertIsNone(ep.adopted("p02"))

    def test_selection_change_beats_inflight_replacement(self):
        ep = self.run_job(self.render.render(self.episode.id, ["p02"], candidates=2))
        self.adopt(ep.takes[0].id)
        job = self.submit(adopt_replace=True)

        def select(ep):
            ep.takes[0].status = TakeStatus.candidate
            ep.takes[1].status = TakeStatus.adopted

        self.store.update_episode(ep.id, select)
        current = self.run_job(job)
        self.assertEqual(current.adopted("p02").id, ep.takes[1].id)
        self.assertEqual(current.takes[-1].status, TakeStatus.candidate)

    def test_only_direct_asset_changes_are_stale(self):
        ep = self.run_job(
            self.render.render(self.episode.id, ["p01"], candidates=1, adopt_first=True)
        )
        self.change(lambda p: setattr(p, "reference_mode", "manual"))
        self.change(lambda p: setattr(p, "references", [AssetRef(panel_id="p01")]))
        meta = self.submit()["items"][0]["input"]["meta"]
        ep = self.store.get_episode(ep.id)
        self.assertFalse(previous_draft(self.series, ep, ep.panel("p02"), meta))
        ep.adopted("p01").asset_id = "other"
        self.assertTrue(previous_draft(self.series, ep, ep.panel("p02"), meta))

    def test_next_success_can_fill_the_empty_slot_when_candidate_zero_failed(self):
        job = self.render.render(self.episode.id, ["p02"], candidates=2, adopt_first=True)
        self.render.apply_result(job, job["items"][1], {"images": [{"asset_id": "second"}]})
        ep = self.store.get_episode(self.episode.id)
        self.assertEqual(ep.adopted("p02").asset_id, "second")
        self.render.apply_result(job, job["items"][0], {"images": [{"asset_id": "late"}]})
        self.assertEqual(self.store.get_episode(ep.id).adopted("p02").asset_id, "second")
