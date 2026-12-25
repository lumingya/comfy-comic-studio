"""Saving a received result is distinct from executing the request a second time."""

from unittest.mock import patch

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, Series

from .api_harness import ApiCase
from .test_jobs import Recorder, drain


class PendingSaveTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.series = self.ctx.store.create_series(Series(title="信笺", status="draft"))
        self.episode = self.ctx.store.create_episode(
            Episode(
                series_id=self.series.id, title="灯塔", order=0, panels=[Panel(id="p", order=0)]
            )
        )
        self.executor = Recorder(lambda ctx: {"number": ctx.attempt})
        self.executor.replay_safe = True
        self.engine.register("cloud.render", self.executor)
        job = self.engine.submit(
            "cloud.render", [ItemSpec({"meta": {"panel_id": "p"}})], owner=self.episode.id
        )
        self.jid = job["id"]
        self.url = f"/api/jobs/{self.jid}"
        self.replay = self.url + "/items/0/replay-result"

    def fail_save(self):
        with patch.object(self.executor, "on_complete", side_effect=OSError("no space")):
            failed = drain(self.engine, self.jid)
        self.assertEqual((failed["failed"], failed["pending_saves"]), (1, 1))
        self.assertEqual(failed["items"][0]["save_status"], "ready")
        return failed["items"][0]["epoch"]

    def production(self):
        result = self.ok(
            self.client.get("/api/workshop/production", params={"series_ids": [self.series.id]})
        )
        return {job["id"]: job["items"] for job in result[0]["jobs"]}

    def test_replay_only_saves_the_retained_result_and_reports_callback_failures(self):
        epoch = self.fail_save()
        summary = self.ok(self.client.get("/api/jobs"))[0]
        self.assertEqual((summary["failed"], summary["pending_saves"]), (1, 1))
        self.assertTrue(self.production()[self.jid][0]["save_pending"])
        params = {"expected_epoch": epoch}
        with patch.object(self.executor, "on_complete", side_effect=OSError("still full")):
            again = self.ok(self.client.post(self.replay, params=params))
        self.assertEqual(again["items"][0]["save_status"], "ready")
        self.assertIn("still full", again["items"][0]["error"]["message"])
        self.assertEqual(self.executor.calls, 1)
        self.assertEqual(self.client.post(self.url + "/retry", json={}).status_code, 409)
        saved = self.ok(self.client.post(self.replay, params=params))
        self.assertEqual((saved["done"], saved["failed"], saved["pending_saves"]), (1, 0, 0))
        self.assertNotIn("save_status", saved["items"][0])
        self.assertEqual(self.production()[self.jid], [])
        self.assertEqual(self.client.post(self.replay, params=params).status_code, 409)
        self.assertEqual(self.executor.applied, [(0, {"number": 1})])
        self.assertEqual(self.executor.calls, 1)

    def test_previous_browser_cannot_apply_the_next_attempt(self):
        epoch = self.fail_save()
        self.engine.replay_result(self.jid, 0)
        self.engine.retry(self.jid, [0], include_complete=True)
        latest = self.fail_save()
        self.assertNotEqual(epoch, latest)
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "verify", "scopes": ["render"]}), 201
        )["token"]
        url = self.replay.replace("/api/", "/api/v2/")
        headers = {"Authorization": f"Bearer {token}"}
        stale = self.ok(
            self.client.post(url, params={"expected_epoch": epoch}, headers=headers), 409
        )
        self.assertEqual(stale["kind"], "job_item_changed")
        self.assertEqual(self.executor.applied, [(0, {"number": 1})])
        saved = self.ok(self.client.post(url, params={"expected_epoch": latest}, headers=headers))
        self.assertEqual(saved["items"][0]["state"], "complete")
        self.assertEqual(self.executor.applied[-1], (0, {"number": 2}))
        self.assertEqual(self.executor.calls, 2)

    def test_cancel_invalidates_an_old_retry_even_when_executor_did_not_mark_sent(self):
        epoch = self.fail_save()
        self.assertFalse(self.engine.get(self.jid)["items"][0]["sent"])
        canceled = self.engine.cancel(self.jid)
        self.assertEqual((canceled["pending_saves"], canceled["sent_canceled"]), (0, 1))
        self.assertEqual(canceled["items"][0]["state"], "canceled")
        self.assertGreater(canceled["items"][0]["epoch"], epoch)
        self.assertEqual(self.engine.deliveries(self.jid)[0]["state"], "discarded")
        previous = {"indexes": [0], "expected_epochs": {"0": epoch}, "expected_state": "failed"}
        conflict = self.ok(self.client.post(self.url + "/retry", json=previous), 409)
        self.assertEqual(conflict["kind"], "job_item_changed")
        self.assertEqual(self.client.post(self.url + "/retry", json={}).status_code, 409)
        self.assertEqual(self.engine.tick(), 0)
        self.assertEqual(self.executor.calls, 1)

    def test_unavailable_executor_and_later_sibling_cannot_hide_an_unsaved_result(self):
        self.fail_save()
        other = self.engine.submit(
            "cloud.render", [ItemSpec({"meta": {"panel_id": "p"}})], owner=self.episode.id
        )
        with patch.object(self.executor, "execute", side_effect=ExecError("rejected", sent=False)):
            drain(self.engine, other["id"])
        self.executor.replay_safe = False
        self.assertEqual(self.engine.get(self.jid)["items"][0]["save_status"], "unavailable")
        self.assertEqual(self.client.post(self.replay).status_code, 409)
        projected = self.production()
        self.assertTrue(projected[self.jid][0]["save_pending"])
        self.assertFalse(projected[other["id"]][0]["save_pending"])
        self.assertEqual(self.executor.applied, [])
