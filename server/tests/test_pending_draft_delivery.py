"""A failed save cannot turn into a second generation request via another job."""

from unittest.mock import patch

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, PanelOverrides, Series, VariantSet
from mio_server.pipeline.render_history import pending_draft_deliveries

from .api_harness import ApiCase
from .test_compile_executor import FakeClient
from .test_jobs import Recorder, drain


class PendingDraftDeliveryTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        series = self.ctx.store.create_series(
            Series(title="海岸", status="draft", variants=[VariantSet(id="snow", name="冬景")])
        )
        episode = Episode(series_id=series.id, order=0, title="灯塔")
        episode.panels = [
            Panel(id=f"p{i}", order=i, overrides=PanelOverrides(raw_prompt="a lighthouse"))
            for i in range(2)
        ]
        self.eid = self.ctx.store.create_episode(episode).id
        self.path = f"/episodes/{self.eid}/render"
        self.body = {"panel_ids": ["p1"], "candidates": 1, "idempotency_key": "original"}

    def apis(self):
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "draft", "scopes": ["render"]}),
            201,
        )["token"]
        return ("/api", {}), ("/api/v2", {"Authorization": f"Bearer {token}"})

    def fail_save(self):
        job = self.ok(self.client.post("/api" + self.path, json=self.body))
        with patch.object(
            self.engine.executors[job["kind"]], "on_complete", side_effect=OSError("disk full")
        ):
            failed = drain(self.engine, job["id"])
        self.assertEqual(failed["items"][0]["error"]["kind"], "apply_failed")
        self.assertEqual(self.engine.deliveries(job["id"])[0]["state"], "pending")
        return failed

    def test_new_submission_blocked_until_saved_but_original_receipt_is_reusable(self):
        job = self.fail_save()
        fresh = {"panel_ids": ["p0", "p1"], "candidates": 1, "confirm_uncertain": True}
        for prefix, headers in self.apis():
            receipt = self.ok(self.client.post(prefix + self.path, json=self.body, headers=headers))
            self.assertEqual(receipt["id"], job["id"])
            conflict = self.ok(
                self.client.post(prefix + self.path, json=fresh, headers=headers), 409
            )
            self.assertEqual(conflict["kind"], "draft_delivery_conflict")
            self.assertIn("等待保存", conflict["detail"])
            self.assertEqual(
                conflict["review"],
                {"job_id": job["id"], "index": 0, "state": "failed", "frame_number": 2},
            )
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)
        saved = self.engine.replay_result(job["id"], 0)
        self.assertEqual(saved["items"][0]["state"], "complete")
        self.assertEqual(len(self.ctx.store.get_episode(self.eid).takes), 1)
        self.assertEqual(len(FakeClient.graphs), 1)
        fresh.pop("confirm_uncertain")
        self.drain(self.ok(self.client.post("/api" + self.path, json=fresh)))
        self.assertEqual(len(FakeClient.graphs), 3)

    def test_older_retry_is_atomic_and_links_to_the_unsaved_result(self):
        old = self.ok(self.client.post("/api" + self.path, json={"candidates": 1}))
        self.engine.retry_backoff = 0
        with patch.object(
            self.engine.executors[old["kind"]],
            "execute",
            side_effect=ExecError("declined", sent=False, kind="content_filter"),
        ):
            failed = drain(self.engine, old["id"])
        self.assertEqual([i["state"] for i in failed["items"]], ["failed", "failed"])
        retained = self.fail_save()
        for prefix, headers in self.apis():
            response = self.client.post(
                f"{prefix}/jobs/{old['id']}/retry",
                json={"indexes": [0, 1], "confirm_uncertain": True},
                headers=headers,
            )
            conflict = self.ok(response, 409)
            self.assertEqual(conflict["kind"], "draft_retry_conflict")
            self.assertEqual(
                conflict["review"],
                {"job_id": retained["id"], "index": 0, "state": "failed", "retry_index": 1},
            )
            self.assertEqual(self.engine.get(old["id"])["items"], failed["items"])
            self.assertEqual(self.engine.tick(), 0)
        self.assertEqual(len(FakeClient.graphs), 1)
        self.engine.retry(old["id"], indexes=[0])
        self.assertEqual(drain(self.engine, old["id"])["items"][0]["state"], "complete")
        self.assertEqual(len(FakeClient.graphs), 2)

    def test_resume_rechecks_after_another_job_received_a_result(self):
        held = self.ok(
            self.client.post("/api" + self.path, json={"panel_ids": ["p1"], "candidates": 1})
        )
        self.engine.pause(held["id"])
        retained = self.fail_save()
        self.engine.resume(held["id"])
        [item] = self.drain(held)["items"]
        self.assertEqual((item["state"], item["sent"]), ("skipped", False))
        self.assertEqual(item["error"]["review_job_id"], retained["id"])
        self.assertEqual(item["error"]["review_index"], 0)
        self.assertEqual(len(FakeClient.graphs), 1)
        self.assertEqual(self.client.post("/api" + self.path, json={}).status_code, 409)

    def test_another_requested_candidate_can_finish_but_does_not_settle_the_first(self):
        job = self.ok(
            self.client.post("/api" + self.path, json={"panel_ids": ["p1"], "candidates": 2})
        )
        self.engine.set_window(job["id"], 1)
        executor = self.engine.executors[job["kind"]]
        apply = executor.on_complete

        def fail_first(job, item, result):
            if item["idx"] == 0:
                raise OSError("disk full")
            apply(job, item, result)

        with patch.object(executor, "on_complete", side_effect=fail_first):
            failed = drain(self.engine, job["id"])
        self.assertEqual([i["state"] for i in failed["items"]], ["failed", "complete"])
        conflict = self.ok(self.client.post("/api" + self.path, json=self.body), 409)
        self.assertEqual(conflict["review"]["index"], 0)
        self.assertEqual(len(FakeClient.graphs), 2)

    def test_pending_delivery_is_scoped_to_the_variant_and_ends_on_explicit_discard(self):
        job = self.fail_save()
        winter = {"panel_ids": ["p1"], "candidates": 1, "variant_ids": ["snow"]}
        self.drain(self.ok(self.client.post("/api" + self.path, json=winter)))
        self.assertEqual(self.client.post("/api" + self.path, json={}).status_code, 409)
        self.engine.cancel(job["id"])
        self.assertEqual(self.engine.deliveries(job["id"])[0]["state"], "discarded")
        body = {"panel_ids": ["p1"]}
        warning = self.ok(self.client.post("/api" + self.path, json=body), 409)
        retry = {**body, "confirm_uncertain": True, "review_version": warning["review_version"]}
        self.drain(self.ok(self.client.post("/api" + self.path, json=retry)))

    def test_only_terminal_publications_block_as_existing_results(self):
        def interrupted(ctx):
            ctx.mark_sent()
            ctx.engine._prepare_publication(ctx, {"saved": True}, [], 0, ctx.input["terminal"])
            raise ExecError("interrupted", sent=True)

        self.engine.register("cloud.render", Recorder(interrupted))
        for terminal, extra in (
            (False, {}),
            (True, {"edit": {"kind": "edit"}}),
            (True, {"stage": "final"}),
            (True, {"stage": "shape"}),
        ):
            spec = ItemSpec({"meta": {"panel_id": "p1", **extra}, "terminal": terminal})
            job = self.engine.submit("cloud.render", [spec], owner=self.eid)
            self.assertEqual(drain(self.engine, job["id"])["state"], "blocked")
            self.assertEqual(self.engine.deliveries(job["id"])[0]["state"], "publishing")
            retained = pending_draft_deliveries(self.engine, self.eid)
            if extra.get("stage") == "shape":
                self.assertEqual(retained["p1", None]["id"], job["id"])
                conflict = self.ok(self.client.post("/api" + self.path, json={}), 409)
                self.assertEqual(conflict["review"]["state"], "uncertain")
                self.assertEqual(conflict["review"]["job_id"], job["id"])
            else:
                self.assertFalse(retained)
            self.engine.cancel(job["id"])
        self.assertFalse(FakeClient.graphs)
