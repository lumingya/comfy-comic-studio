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
        for prefix, auth in (("/api", {}), ("/api/v2", headers)):
            response = self.client.post(prefix + self.path, json=fresh, headers=auth)
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json()["kind"], "canceled_after_send")
            self.assertEqual(response.json()["frame_numbers"], [2])
            self.assertIn("第2幕", response.json()["detail"])
            self.assertIn("重复计费", response.json()["detail"])
            self.assertIn("confirm_uncertain=true", response.json()["detail"])
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)
        self.assertEqual(len(FakeClient.graphs), 1)
        approved = self.ok(
            self.client.post(
                "/api/v2" + self.path, json={**fresh, "confirm_uncertain": True}, headers=headers
            )
        )
        self.assertNotIn("confirm_uncertain", approved["snapshot"]["render_request"])
        self.assertEqual(
            self.ok(self.client.post("/api" + self.path, json=fresh))["id"], approved["id"]
        )
        self.drain(approved)
        self.assertEqual(len(FakeClient.graphs), 2)
        after = self.ok(
            self.client.post("/api" + self.path, json={**fresh, "idempotency_key": "after"})
        )
        self.assertNotEqual(approved["id"], after["id"])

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
