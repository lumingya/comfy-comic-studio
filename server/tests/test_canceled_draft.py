"""A fresh draft must not bypass confirmation for a canceled, already sent request."""

import threading
from unittest.mock import patch

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, PanelOverrides, Series, VariantSet
from mio_server.retry_policy import RetryPolicy

from .api_harness import ApiCase
from .test_compile_executor import FakeClient
from .test_jobs import Recorder, drain


class CanceledDraftTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        series = self.ctx.store.create_series(
            Series(
                title="夜航",
                status="draft",
                variants=[VariantSet(id="winter", name="冬季")],
            )
        )
        self.book = series.id
        episode = Episode(series_id=series.id, order=0, title="灯塔")
        episode.panels = [
            Panel(id=f"p{i}", order=i, overrides=PanelOverrides(raw_prompt="a lighthouse"))
            for i in range(2)
        ]
        self.eid = self.ctx.store.create_episode(episode).id
        self.path = f"/episodes/{self.eid}/render"

    def cancel_unknown(self, *specs):
        def execute(ctx):
            if ctx.input.get("complete"):
                return {"ok": True}
            raise ExecError("lost response", kind="cloud_error", sent=True)

        self.engine.register("cloud.render", Recorder(execute))
        job = self.engine.submit("cloud.render", list(specs), owner=self.eid)
        self.assertEqual(drain(self.engine, job["id"])["state"], "blocked")
        return self.engine.cancel(job["id"])

    def reviewed(self, body):
        warning = self.ok(self.client.post("/api" + self.path, json=body), 409)
        self.assertEqual(warning["kind"], "canceled_after_send")
        return {**body, "confirm_uncertain": True, "review_version": warning["review_version"]}

    def assert_stale(self, body):
        before = [job["id"] for job in self.engine.list(owner=self.eid)]
        response = self.ok(self.client.post("/api" + self.path, json=body), 409)
        self.assertEqual(response["kind"], "job_item_changed")
        self.assertEqual([job["id"] for job in self.engine.list(owner=self.eid)], before)

    def test_new_request_needs_consent_but_original_receipt_replays_on_both_apis(self):
        body = {"panel_ids": ["p1"], "candidates": 1, "idempotency_key": "first"}
        with patch.object(FakeClient, "mode", "timeout"):
            job = self.ok(self.client.post("/api" + self.path, json=body))
            self.assertEqual(drain(self.engine, job["id"])["state"], "blocked")
        self.engine.cancel(job["id"])
        replay = self.ok(self.client.post("/api" + self.path, json=body))
        self.assertEqual((replay["id"], replay["state"]), (job["id"], "canceled"))
        token = self.client.post("/api/tokens", json={"name": "test", "scopes": ["render"]}).json()[
            "token"
        ]
        headers = {"Authorization": f"Bearer {token}"}
        fresh = {**body, "idempotency_key": "fresh"}
        versions = set()
        for prefix, auth in (("/api", {}), ("/api/v2", headers)):
            response = self.client.post(prefix + self.path, json=fresh, headers=auth)
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json()["kind"], "canceled_after_send")
            self.assertEqual(response.json()["frame_numbers"], [2])
            self.assertIn("第2幕", response.json()["detail"])
            self.assertIn("重复计费", response.json()["detail"])
            self.assertIn("confirm_uncertain=true", response.json()["detail"])
            versions.add(response.json()["review_version"])
        self.assertEqual(len(versions), 1)
        reviewed = self.reviewed({**fresh, "confirm_uncertain": True})
        self.assertIn(reviewed["review_version"], versions)
        self.assertTrue(reviewed["review_version"])
        self.reviewed({**fresh, "review_version": reviewed["review_version"]})
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)
        self.assertEqual(len(FakeClient.graphs), 1)
        approved = self.ok(self.client.post("/api/v2" + self.path, json=reviewed, headers=headers))
        self.assertNotIn("confirm_uncertain", approved["snapshot"]["render_request"])
        self.assertNotIn("review_version", approved["snapshot"]["render_request"])
        self.assertEqual(
            self.ok(self.client.post("/api" + self.path, json=fresh))["id"], approved["id"]
        )
        self.drain(approved)
        self.assertEqual(len(FakeClient.graphs), 2)
        # A lost receipt must still replay even though the reviewed state has now changed.
        self.assertEqual(
            self.ok(self.client.post("/api" + self.path, json=reviewed))["id"], approved["id"]
        )
        after = self.ok(
            self.client.post("/api" + self.path, json={**fresh, "idempotency_key": "after"})
        )
        self.assertNotEqual(approved["id"], after["id"])

    def test_second_window_has_already_submitted_or_canceled_a_new_request(self):
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p0"}}))
        body = {"panel_ids": ["p0"], "candidates": 1}
        stale = self.reviewed({**body, "idempotency_key": "first-window"})
        current = self.reviewed({**body, "idempotency_key": "second-window"})
        job = self.ok(self.client.post("/api" + self.path, json=current))
        self.engine.pause(job["id"])
        self.assert_stale(stale)
        self.engine.resume(job["id"])
        with patch.object(FakeClient, "mode", "timeout"):
            self.assertEqual(drain(self.engine, job["id"])["state"], "blocked")
        self.assert_stale(stale)
        self.engine.cancel(job["id"])
        self.assert_stale(stale)
        self.assertEqual(len(FakeClient.graphs), 1)

    def test_same_item_retried_and_canceled_at_a_new_epoch_requires_new_review(self):
        original = self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p0"}}))
        body = {"panel_ids": ["p0"], "candidates": 1}
        stale = self.reviewed(body)
        self.engine.retry(original["id"], indexes=[0], confirm_uncertain=True)
        self.assertEqual(drain(self.engine, original["id"])["state"], "blocked")
        current = self.engine.cancel(original["id"])
        self.assertGreater(current["items"][0]["epoch"], original["items"][0]["epoch"])
        self.assert_stale(stale)
        renewed = self.reviewed(body)
        self.assertNotEqual(renewed["review_version"], stale["review_version"])
        self.drain(self.ok(self.client.post("/api" + self.path, json=renewed)))
        self.assertEqual(len(FakeClient.graphs), 1)

    def test_reviewed_cancellation_that_disappeared_is_not_a_fresh_generation(self):
        original = self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p0"}}))
        stale = self.reviewed({"panel_ids": ["p0"]})
        self.engine.retry(original["id"], indexes=[0], confirm_uncertain=True)
        self.assertEqual(drain(self.engine, original["id"])["state"], "blocked")
        self.engine.resolve(original["id"], 0, "failed")
        self.assert_stale(stale)
        self.assertEqual(FakeClient.graphs, [])

    def test_review_covers_all_selected_frames_versions_and_request_parameters(self):
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p0"}}))
        body = {"panel_ids": ["p0", "p1"], "candidates": 1, "idempotency_key": "chosen"}
        reviewed = self.reviewed(body)
        for change in (
            {"panel_ids": ["p0"]},
            {"panel_ids": ["p1", "p0"]},
            {"variant_ids": [None, "winter"]},
            {"candidates": 2},
            {"idempotency_key": "unrelated"},
        ):
            with self.subTest(change=change):
                self.assert_stale({**reviewed, **change})
        episode = self.ctx.store.get_episode(self.eid)
        episode.panels[1].overrides.raw_prompt = "a different scene"
        self.ctx.store.save_episode(episode)
        self.assert_stale(reviewed)
        edited = self.reviewed(body)
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1"}}))
        self.assert_stale(edited)
        self.assertEqual(FakeClient.graphs, [])

    def test_active_work_in_an_unselected_variant_does_not_invalidate_review(self):
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p0"}}))
        reviewed = self.reviewed({"panel_ids": ["p0"], "candidates": 1})
        variant = self.ok(
            self.client.post(
                "/api" + self.path, json={"panel_ids": ["p0"], "variant_ids": ["winter"]}
            )
        )
        self.engine.pause(variant["id"])
        self.drain(self.ok(self.client.post("/api" + self.path, json=reviewed)))
        self.assertEqual(len(FakeClient.graphs), 1)

    def test_lane_skips_sent_cancellation_and_leaves_unsent_panel_available(self):
        stopped = self.cancel_unknown(
            ItemSpec({"meta": {"panel_id": "p0"}}),
            ItemSpec({"meta": {"panel_id": "p1"}}),
        )
        self.assertEqual([i["sent"] for i in stopped["items"]], [True, False])
        overview = self.ok(
            self.client.get("/api/workshop/production", params={"series_ids": [self.book]})
        )
        [item] = overview[0]["jobs"][0]["items"]
        self.assertEqual((item["panel_id"], item["state"]), ("p0", "canceled"))
        self.assertEqual(item["error"]["kind"], "canceled_after_send")
        self.assertEqual(item["error"]["message"], "lost response")
        path = "/api" + self.path + "-missing"
        body = {"series_id": self.book, "panel_ids": ["p0"], "idempotency_key": "fill"}
        response = self.client.post(path, json=body)
        self.assertEqual(response.status_code, 409)
        self.assertIn("核对", response.json()["detail"])
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)
        lane = self.ctx.queue.start([self.book])
        started = self.engine.get(lane.active_job)
        self.assertEqual({item["input"]["meta"]["panel_id"] for item in started["items"]}, {"p1"})
        self.drain(started)
        self.assertEqual(len(FakeClient.graphs), len(started["items"]))
        self.ctx.queue.advance()
        again = self.ctx.queue.start([self.book])
        self.assertIsNone(again.active_job)
        self.assertIn("核对", again.notices[self.book])

    def test_latest_job_includes_all_candidates_and_isolated_variants(self):
        self.cancel_unknown(
            ItemSpec({"meta": {"panel_id": "p0"}, "complete": True}),
            ItemSpec({"meta": {"panel_id": "p0", "stage": "shape"}}),
        )
        path = "/api" + self.path
        self.assertEqual(self.client.post(path, json={"panel_ids": ["p0"]}).status_code, 409)
        variant = self.ok(
            self.client.post(path, json={"panel_ids": ["p0"], "variant_ids": ["winter"]})
        )
        self.drain(variant)
        self.assertEqual(self.client.post(path, json={"panel_ids": ["p0"]}).status_code, 409)
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1", "variant_id": "winter"}}))
        self.assertEqual(
            self.client.post(
                path, json={"panel_ids": ["p1"], "variant_ids": ["winter"]}
            ).status_code,
            409,
        )
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1", "edit": {"kind": "edit"}}}))
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1", "stage": "final"}}))
        self.ok(self.client.post(path, json={"panel_ids": ["p1"]}))

    def test_cancellation_while_waiting_for_an_opted_in_retry_still_requires_consent(self):
        def lose(ctx):
            ctx.mark_sent()
            raise ExecError("timeout", kind="cloud_error", detail={"code": "timeout"})

        scheduled = threading.Event()
        self.engine.listeners.append(
            lambda event: scheduled.set() if event["type"] == "retry_scheduled" else None
        )
        self.engine.register("cloud.render", Recorder(lose))
        spec = ItemSpec(
            {"meta": {"panel_id": "p0"}},
            retry_policy=RetryPolicy(retry_uncertain=True, initial_delay_ms=30000, jitter=0),
        )
        job = self.engine.submit("cloud.render", [spec], owner=self.eid)
        self.engine.tick()
        self.assertTrue(scheduled.wait(3))
        self.engine.cancel(job["id"])
        response = self.client.post("/api" + self.path, json={"panel_ids": ["p0"]})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["kind"], "canceled_after_send")
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)

    def failed_draft(self):
        first = self.ok(self.client.post("/api" + self.path, json={"candidates": 1}))
        self.engine.retry_backoff = 0
        with patch.object(
            self.engine.executors[first["kind"]],
            "execute",
            side_effect=ExecError("declined", sent=False, kind="content_filter"),
        ):
            failed = drain(self.engine, first["id"])
        self.assertEqual([i["state"] for i in failed["items"]], ["failed", "failed"])
        return failed

    def test_retry_cannot_replace_another_jobs_sent_cancellation_on_either_api(self):
        first = self.failed_draft()
        other = self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1"}}))
        token = self.client.post("/api/tokens", json={"name": "test", "scopes": ["render"]}).json()[
            "token"
        ]
        for api, headers, selection in (
            ("/api", {}, {"indexes": [0, 1]}),
            (
                "/api/v2",
                {"Authorization": f"Bearer {token}"},
                {"from_index": 0, "confirm_uncertain": True},
            ),
        ):
            response = self.client.post(
                f"{api}/jobs/{first['id']}/retry", json=selection, headers=headers
            )
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json()["kind"], "draft_retry_conflict")
            self.assertEqual(
                response.json()["review"],
                {
                    "job_id": other["id"],
                    "index": 0,
                    "state": "canceled",
                    "retry_index": 1,
                },
            )
            self.assertEqual(self.engine.get(first["id"])["items"], first["items"])
            self.assertEqual(self.engine.tick(), 0)
            self.assertEqual(FakeClient.graphs, [])
        self.engine.retry(first["id"], indexes=[0])
        self.assertEqual(drain(self.engine, first["id"])["items"][0]["state"], "complete")
        self.assertEqual(len(FakeClient.graphs), 1)

    def test_active_and_uncertain_conflicts_only_apply_to_the_same_variant(self):
        first = self.failed_draft()
        path = f"/api/jobs/{first['id']}/retry"
        other = self.ok(
            self.client.post("/api" + self.path, json={"panel_ids": ["p1"], "candidates": 1})
        )
        self.engine.pause(other["id"])
        waiting = self.client.post(path, json={"indexes": [1]})
        self.assertEqual(waiting.status_code, 409)
        self.assertEqual(waiting.json()["review"]["state"], "pending")
        self.engine.resume(other["id"])
        with patch.object(FakeClient, "mode", "timeout"):
            self.assertEqual(drain(self.engine, other["id"])["state"], "blocked")
        unknown = self.client.post(path, json={"indexes": [1]})
        self.assertEqual(unknown.status_code, 409)
        self.assertEqual(unknown.json()["review"]["state"], "uncertain")
        self.engine.resolve(other["id"], 0, "failed")
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1", "variant_id": "winter"}}))
        self.ok(self.client.post(path, json={"indexes": [1]}))
        result = drain(self.engine, first["id"])
        self.assertEqual(result["items"][1]["state"], "complete")
        self.assertEqual(len(FakeClient.graphs), 2)

    def test_paused_request_cannot_hide_a_later_sent_cancellation_when_resumed(self):
        body = {"panel_ids": ["p1"], "candidates": 1}
        held = self.ok(self.client.post("/api" + self.path, json=body))
        self.engine.pause(held["id"])
        other = self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1"}}))
        self.engine.resume(held["id"])
        item = self.drain(held)["items"][0]
        self.assertEqual((item["state"], item["sent"]), ("skipped", False))
        self.assertEqual(item["error"]["review_job_id"], other["id"])
        self.assertEqual(FakeClient.graphs, [])
        listed = self.ok(self.client.get("/api/jobs", params={"owner": self.eid}))
        for original, counts in ((held, (0, 1, 0, 0)), (other, (0, 0, 1, 1))):
            summary = next(j for j in listed if j["id"] == original["id"])
            detail = self.ok(self.client.get(f"/api/jobs/{original['id']}"))
            for job in (summary, detail):
                self.assertEqual(job["total"], 1)
                self.assertEqual(
                    (job["done"], job["skipped"], job["canceled_count"], job["sent_canceled"]),
                    counts,
                )
                self.assertIsInstance(job["canceled"], bool)
        view = self.ok(
            self.client.get("/api/workshop/production", params={"series_ids": [self.book]})
        )
        self.assertEqual(view[0]["jobs"][0]["id"], other["id"])
        self.assertEqual(view[0]["jobs"][0]["items"][0]["error"]["kind"], "canceled_after_send")
        approved = self.ok(self.client.post("/api" + self.path, json=self.reviewed(body)))
        self.engine.cancel(approved["id"])
        self.assertEqual(self.client.post("/api" + self.path, json=body).status_code, 409)
        self.assertEqual(FakeClient.graphs, [])

    def test_consent_for_one_cancellation_does_not_cover_a_subsequent_one(self):
        self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1"}}))
        body = self.reviewed({"panel_ids": ["p1"], "candidates": 1})
        held = self.ok(self.client.post("/api" + self.path, json=body))
        self.engine.pause(held["id"])
        next_cancel = self.cancel_unknown(ItemSpec({"meta": {"panel_id": "p1"}}))
        self.engine.resume(held["id"])
        item = self.drain(held)["items"][0]
        self.assertEqual(item["error"]["review_job_id"], next_cancel["id"])
        self.assertEqual(FakeClient.graphs, [])
