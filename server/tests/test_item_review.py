"""Reviewing one upstream request must never settle or resend a later attempt."""

import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from mio_server.jobs import ExecError
from mio_server.jobs.types import JobItemChanged

from .api_harness import ApiCase
from .test_jobs import Recorder, drain, items


class LostReply(Recorder):
    def __init__(self):
        super().__init__(self.lose)
        self.lookups = 0

    def lose(self, ctx):
        ctx.checkpoint(f"request-{self.calls}")
        raise ExecError("HTTP 502", sent=True)

    def reconcile(self, ctx):
        self.lookups += 1
        return None


class ItemReviewTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.executor = LostReply()
        self.engine.register("review", self.executor)

    def start(self, count=1):
        self.job = self.engine.submit("review", items(count))["id"]
        self.retry = f"/api/jobs/{self.job}/retry"
        self.resolve = f"/api/jobs/{self.job}/items/0/resolve"
        job = drain(self.engine, self.job)
        self.assertEqual(job["state"], "blocked")
        return job["items"][0]["epoch"]

    def assert_changed(self, response):
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["kind"], "job_item_changed")
        self.assertIn("重新核对", response.json()["detail"])

    def test_older_confirmation_cannot_resend_a_second_canceled_request(self):
        self.start()
        old = self.engine.cancel(self.job)["items"][0]
        body = {
            "indexes": [0],
            "confirm_uncertain": True,
            "expected_epochs": {"0": old["epoch"]},
            "expected_state": "canceled",
        }
        self.ok(self.client.post(self.retry, json=body))
        drain(self.engine, self.job)
        latest = self.engine.cancel(self.job)["items"][0]
        self.assertTrue(old["sent"] and latest["sent"])
        self.assertNotEqual(old["epoch"], latest["epoch"])
        self.assert_changed(self.client.post(self.retry, json=body))
        self.assertEqual(drain(self.engine, self.job)["items"][0], latest)
        self.assertEqual(self.executor.calls, 2)

    def test_partial_unknown_or_outdated_selection_never_requeues_a_subset(self):
        self.start(2)
        canceled = self.engine.cancel(self.job)["items"]
        epochs = {str(item["idx"]): item["epoch"] for item in canceled}
        first = {"0": epochs["0"]}
        for indexes, expected in (
            ([0, 1], {**epochs, "1": epochs["1"] - 1}),
            ([0, 1], first),
            ([0], epochs),
            ([0], {}),
            ([], {}),
            ([0, 99], first),
            ([99], {"99": 0}),
        ):
            with self.subTest(indexes=indexes, expected=expected):
                body = {
                    "indexes": indexes,
                    "confirm_uncertain": True,
                    "expected_epochs": expected,
                    "expected_state": "canceled",
                }
                self.assert_changed(self.client.post(self.retry, json=body))
                self.assertEqual(self.engine.get(self.job)["items"], canceled)
        self.assertNotIn("retried", [e["type"] for e in self.engine.events(self.job)])
        body = {
            "from_index": 1,
            "expected_epochs": {"1": epochs["1"]},
            "expected_state": "canceled",
        }
        updated = self.ok(self.client.post(self.retry, json=body))
        self.assertEqual([item["state"] for item in updated["items"]], ["canceled", "pending"])
        self.assertEqual(self.executor.calls, 1)

    def test_stale_review_in_both_apis_cannot_apply_to_the_next_unknown_reply(self):
        epoch = self.start()
        self.ok(
            self.client.post(self.resolve, json={"action": "resubmit", "expected_epoch": epoch})
        )
        latest = drain(self.engine, self.job)["items"][0]
        self.assertEqual(latest["state"], "uncertain")
        self.assertNotEqual(latest["epoch"], epoch)
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "test", "scopes": ["render"]}), 201
        )["token"]
        for prefix, headers in (("/api", {}), ("/api/v2", {"Authorization": f"Bearer {token}"})):
            for action in ("failed", "resubmit", "reconcile"):
                with self.subTest(prefix=prefix, action=action):
                    self.assert_changed(
                        self.client.post(
                            self.resolve.replace("/api", prefix),
                            json={"action": action, "expected_epoch": epoch},
                            headers=headers,
                        )
                    )
        self.assertEqual(drain(self.engine, self.job)["items"][0], latest)
        self.assertEqual((self.executor.calls, self.executor.lookups), (2, 0))

    def test_resubmit_rechecks_state_when_a_decision_did_not_change_the_epoch(self):
        epoch = self.start()
        ready, release = threading.Event(), threading.Event()
        retry = self.engine.retry

        def delayed(*args, **kwargs):
            ready.set()
            self.assertTrue(release.wait(3))
            return retry(*args, **kwargs)

        with patch.object(self.engine, "retry", delayed), ThreadPoolExecutor() as pool:
            # Older callers can omit the epoch. The engine still pins what it read.
            future = pool.submit(self.engine.resolve, self.job, 0, "resubmit")
            try:
                self.assertTrue(ready.wait(3))
                resolved = self.engine.resolve(self.job, 0, "failed", expected_epoch=epoch)
            finally:
                release.set()
            with self.assertRaises(JobItemChanged):
                future.result(timeout=3)
        self.assertEqual(resolved["items"][0]["epoch"], epoch)
        self.assertEqual(resolved["items"][0]["state"], "failed")
        body = {"indexes": [0], "expected_epochs": {"0": epoch}, "expected_state": "uncertain"}
        self.assert_changed(self.client.post(self.retry, json=body))
        self.assertEqual(drain(self.engine, self.job)["items"], resolved["items"])
        self.assertEqual(self.executor.calls, 1)

    def test_late_history_lookup_reports_conflict_without_overwriting_a_failure_decision(self):
        epoch = self.start()
        ready, release = threading.Event(), threading.Event()

        def lookup(ctx):
            ready.set()
            self.assertTrue(release.wait(3))
            return {"image": "late"}

        with patch.object(self.executor, "reconcile", lookup), ThreadPoolExecutor() as pool:
            future = pool.submit(
                self.engine.resolve, self.job, 0, "reconcile", expected_epoch=epoch
            )
            try:
                self.assertTrue(ready.wait(3))
                body = {"action": "failed", "expected_epoch": epoch}
                first = self.ok(self.client.post(self.resolve, json=body))
                self.assert_changed(self.client.post(self.resolve, json=body))
            finally:
                release.set()
            with self.assertRaises(JobItemChanged):
                future.result(timeout=3)
        self.assertEqual(first["items"][0]["state"], "failed")
        self.assertEqual(self.engine.get(self.job)["items"], first["items"])
        self.assertEqual(self.executor.applied, [])
        self.assertEqual(self.executor.calls, 1)
