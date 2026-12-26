"""Filling a gap must not be treated as consent to retry a failed request."""

from unittest.mock import patch

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import AssetRef, Episode, Panel, PanelOverrides, Series

from .api_harness import ApiCase
from .test_compile_executor import FakeClient
from .test_jobs import Recorder, drain


class FillSelectionTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.engine.retry_backoff = 0
        self.book = self.ctx.store.create_series(Series(title="海岸")).id
        episode = Episode(series_id=self.book, order=0, title="海风")
        episode.panels = [
            Panel(id=f"p{i}", order=i, overrides=PanelOverrides(raw_prompt="a lighthouse"))
            for i in range(4)
        ]
        self.eid = self.ctx.store.create_episode(episode).id
        self.path = f"/api/episodes/{self.eid}/render"

    def fill(self, key, *panels, code=200):
        body = dict(series_id=self.book, panel_ids=list(panels), idempotency_key=key)
        return self.ok(self.client.post(self.path + "-missing", json=body), code)

    def failed(self, *panels):
        receipt = self.fill("first", *panels)
        with patch.object(FakeClient, "mode", "rejected"):
            job = drain(self.engine, receipt["job_id"])
        self.assertEqual(job["state"], "failed")
        return receipt

    def test_retry_of_lost_receipt_and_fresh_fill_do_not_retry_a_provider_rejection(self):
        self.ok(self.client.patch("/api/settings", json={"retry_count": 0}))
        original = self.failed("p0")
        attempts = len(FakeClient.graphs)
        self.assertEqual(attempts, 1)
        self.assertEqual(self.fill("first", "p0"), original)
        self.assertEqual(self.fill("again", "p0"), {"job_id": None, "panel_ids": []})
        accepted = self.fill("mixed", "p0", "p1")
        self.assertEqual(accepted["panel_ids"], ["p1"])
        self.drain({"id": accepted["job_id"]})
        self.assertEqual(len(FakeClient.graphs), attempts + 1)
        self.assertEqual(self.fill("mixed", "p0", "p1"), accepted)
        status = self.ok(self.client.get(self.path + "-status"))
        self.assertEqual([job["id"] for job in status], [original["job_id"]])
        self.assertEqual(status[0]["items"][0]["error"]["kind"], "rejected")
        self.assertIn("prompt invalid", status[0]["items"][0]["error"]["message"])
        # The filtered selection must not replace the user's original idempotency intent.
        self.fill("mixed", "p1", code=409)
        retried = self.engine.retry(original["job_id"], indexes=[0])
        self.drain(retried)
        self.assertEqual(len(FakeClient.graphs), attempts + 2)

    def test_confirming_an_uncertain_response_as_failed_does_not_authorize_a_fill(self):
        original = self.fill("first", "p0")
        with patch.object(FakeClient, "mode", "timeout"):
            self.assertEqual(drain(self.engine, original["job_id"])["state"], "blocked")
        self.engine.resolve(original["job_id"], 0, "failed", source="api_v2")
        self.assertEqual(self.fill("fresh", "p0")["panel_ids"], [])
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)
        self.assertEqual(len(FakeClient.graphs), 1)

    def test_new_explicit_render_supersedes_failure_after_author_rejects_its_result(self):
        self.failed("p0")
        job = self.ok(self.client.post(self.path, json={"panel_ids": ["p0"], "candidates": 1}))
        self.drain(job)
        take = self.ctx.store.get_episode(self.eid).takes[0]
        self.assertEqual(self.fill("undecided", "p0")["panel_ids"], [])
        self.ok(self.client.post(f"/api/episodes/{self.eid}/takes/{take.id}/reject"))
        self.assertEqual(self.fill("new", "p0")["panel_ids"], ["p0"])

    def test_failed_parent_holds_current_dependents_but_not_independent_panels(self):
        def chain(episode):
            episode.panel("p1").overrides.raw_prompt = "refer_image(1) on the beach"
            child = episode.panel("p2")
            child.reference_mode = "manual"
            child.references = [AssetRef(panel_id="p1")]

        self.ctx.store.update_episode(self.eid, chain)
        self.failed("p0", "p1", "p2")
        attempts = len(FakeClient.graphs)
        self.assertEqual(self.fill("same", "p0", "p1", "p2")["panel_ids"], [])
        self.ctx.store.update_episode(self.eid, lambda ep: setattr(ep.panel("p0"), "locked", True))
        receipt = self.fill("other", "p0", "p1", "p2", "p3")
        self.assertEqual(receipt["panel_ids"], ["p3"])
        self.drain({"id": receipt["job_id"]})
        self.assertEqual(len(FakeClient.graphs), attempts + 1)
        self.ctx.store.update_episode(
            self.eid, lambda ep: setattr(ep.panel("p1").overrides, "raw_prompt", "a pier")
        )
        ready = self.fill("repaired", "p1", "p2")
        self.assertEqual(ready["panel_ids"], ["p1", "p2"])
        self.assertEqual(self.engine.get(ready["job_id"])["items"][1]["depends_on"], [0])

    def test_lane_reentry_waits_for_explicit_retry_then_accepts_the_adopted_source(self):
        profile = self.ctx.render.profile(None)
        profile.candidates = 1
        self.ctx.store.put_doc(profile)

        def prepare(episode):
            episode.panel("p1").overrides.raw_prompt = "refer_image(1) on the beach"
            episode.panel("p2").locked = True
            episode.panel("p3").locked = True

        self.ctx.store.update_episode(self.eid, prepare)
        first = self.ctx.queue.start([self.book])
        with patch.object(FakeClient, "mode", "rejected"):
            self.assertEqual(drain(self.engine, first.active_job)["state"], "failed")
        self.ctx.queue.advance()
        attempts = len(FakeClient.graphs)
        hold = self.ctx.queue.start([self.book])
        self.assertIsNone(hold.active_job)
        self.assertIn("原任务", hold.notices[self.book])
        self.ctx.store.update_episode(self.eid, lambda ep: setattr(ep.panel("p3"), "locked", False))
        second = self.ctx.queue.start([self.book])
        job = self.drain({"id": second.active_job})
        self.assertEqual([i["input"]["meta"]["panel_id"] for i in job["items"]], ["p3"])
        self.ctx.queue.advance()
        self.assertEqual(len(FakeClient.graphs), attempts + 1)
        self.drain(self.ctx.render.render(self.eid, ["p0"], adopt_first=True, candidates=1))
        child = self.ctx.queue.start([self.book])
        self.assertEqual(
            self.engine.get(child.active_job)["items"][0]["input"]["meta"]["panel_id"], "p1"
        )
        self.drain({"id": child.active_job})
        self.assertEqual(len(FakeClient.graphs), attempts + 3)

    def test_variant_edit_and_final_failures_do_not_hold_base_draft(self):
        def reject(_ctx):
            raise ExecError("declined", kind="content_filter", sent=False)

        self.engine.register("cloud.render", Recorder(reject))
        unrelated = [
            {"panel_id": "p0", "stage": "shape", "variant_id": "winter"},
            {"panel_id": "p1", "stage": "draft", "edit": "inpaint"},
            {"panel_id": "p2", "stage": "final"},
            {"panel_id": "p3", "stage": "shape"},
        ]
        for meta in unrelated:
            job = self.engine.submit(
                "cloud.render", [ItemSpec(input={"meta": meta})], owner=self.eid
            )
            self.assertEqual(drain(self.engine, job["id"])["state"], "failed")
        receipt = self.fill("ordinary", "p0", "p1", "p2", "p3")
        self.assertEqual(receipt["panel_ids"], ["p0", "p1", "p2"])
