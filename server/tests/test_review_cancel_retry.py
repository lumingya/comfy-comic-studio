"""Canceled synchronous workers stay tracked until their actual exit."""

import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

from mio_server.jobs import ExecError, ItemSpec, JobConflict, JobEngine, ResourcePool


class CancelRetryTests(unittest.TestCase):
    def test_cancel_waiting_for_last_commit_keeps_completed_status(self):
        entered, release, canceling = (threading.Event() for _ in range(3))
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)
        self.addCleanup(release.set)

        class Probe:
            def execute(self, ctx):
                return {"saved": True}

            def on_complete(self, job, item, result):
                entered.set()
                if not release.wait(3):
                    raise TimeoutError("fixture was not released")

        engine.register("probe", Probe())
        job = engine.submit("probe", [ItemSpec({})])
        engine.tick()
        self.assertTrue(entered.wait(2))

        def cancel():
            canceling.set()
            return engine.cancel(job["id"])

        with ThreadPoolExecutor() as pool:
            pending = pool.submit(cancel)
            try:
                self.assertTrue(canceling.wait(2))
                self.assertFalse(pending.done())
            finally:
                release.set()
            final = pending.result(timeout=2)
        self.assertEqual(final["state"], "completed")
        self.assertFalse(final["canceled"])
        self.assertEqual(final["items"][0]["result"], {"saved": True})
        self.assertEqual(engine.deliveries(job["id"])[0]["state"], "applied")
        self.assertNotIn("canceled", [e["type"] for e in engine.events(job["id"])])

    def test_stale_cancel_preserves_failure_but_can_discard_an_unapplied_result(self):
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)

        class Probe:
            def execute(self, ctx):
                if ctx.input["rejected"]:
                    raise ExecError("request rejected", sent=False)
                return {"saved": False}

            def on_complete(self, job, item, result):
                raise RuntimeError("save interrupted")

        engine.register("probe", Probe())
        for rejected in (True, False):
            with self.subTest(rejected=rejected):
                job_id = engine.submit("probe", [ItemSpec({"rejected": rejected})])["id"]
                engine.tick()
                failed = engine.wait(job_id, timeout=3)
                self.assertEqual(failed["state"], "failed")
                before = engine.events(job_id)
                result = engine.cancel(job_id)
                if rejected:
                    self.assertEqual(result, failed)
                    self.assertEqual(engine.events(job_id), before)
                else:
                    self.assertEqual(result["state"], "canceled")
                    self.assertEqual(engine.deliveries(job_id)[0]["state"], "discarded")
                events = engine.events(job_id)
                self.assertEqual(engine.cancel(job_id), result)
                self.assertEqual(engine.events(job_id), events)

    def test_cancel_preserves_unknown_delivery_reported_without_checkpoint(self):
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)

        class Probe:
            def execute(self, ctx):
                raise ExecError("response lost before checkpoint", sent=True)

        engine.register("probe", Probe())
        job = engine.submit("probe", [ItemSpec({})])
        engine.tick()
        self.assertEqual(engine.wait(job["id"], timeout=3)["items"][0]["state"], "uncertain")
        engine.cancel(job["id"])
        with self.assertRaisesRegex(JobConflict, "confirm"):
            engine.retry(job["id"])

    def test_cancel_does_not_remove_confirmation_for_a_sent_unknown_request(self):
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)

        class Probe:
            calls = 0

            def execute(self, ctx):
                self.calls += 1
                ctx.mark_sent("synthetic-unknown-request")
                raise ExecError("response lost", sent=True)

        executor = Probe()
        engine.register("probe", executor)
        job = engine.submit("probe", [ItemSpec({})])
        engine.tick()
        self.assertEqual(engine.wait(job["id"], timeout=3)["items"][0]["state"], "uncertain")
        engine.cancel(job["id"])
        self.assertTrue(engine.get(job["id"])["items"][0]["sent"])
        with self.assertRaisesRegex(JobConflict, "confirm"):
            engine.retry(job["id"])
        self.assertEqual(executor.calls, 1)
        self.assertEqual(
            engine.retry(job["id"], confirm_uncertain=True)["items"][0]["state"], "pending"
        )

    def test_deleted_job_does_not_regain_events_when_its_canceled_worker_returns(self):
        entered, release = threading.Event(), threading.Event()
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)
        self.addCleanup(release.set)

        class Probe:
            def execute(self, ctx):
                entered.set()
                if not release.wait(3):
                    raise TimeoutError("fixture was not released")
                return {"private_fixture": "discarded late result"}

        engine.register("probe", Probe())
        job = engine.submit("probe", [ItemSpec({})])
        engine.tick()
        self.assertTrue(entered.wait(2))
        engine.cancel(job["id"])
        engine.delete(job["id"])
        release.set()
        deadline = time.monotonic() + 3
        while engine.running and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertFalse(engine.running)
        self.assertEqual(engine.events(job["id"]), [])

    def test_deleted_job_does_not_regain_events_from_a_late_checkpoint(self):
        entered, release = threading.Event(), threading.Event()
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)
        self.addCleanup(release.set)

        class Probe:
            def execute(self, ctx):
                ctx.mark_sent()
                entered.set()
                if not release.wait(3):
                    raise TimeoutError("fixture was not released")
                ctx.checkpoint("synthetic-late-request")

        engine.register("probe", Probe())
        job = engine.submit("probe", [ItemSpec({})])
        engine.tick()
        self.assertTrue(entered.wait(2))
        engine.cancel(job["id"])
        engine.delete(job["id"])
        release.set()
        deadline = time.monotonic() + 3
        while engine.running and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertFalse(engine.running)
        self.assertEqual(engine.events(job["id"]), [])

    def test_retry_waits_for_canceled_worker_before_reusing_item_identity(self):
        entered, release = threading.Event(), threading.Event()
        engine = JobEngine(autostart=False, pool=ResourcePool(local_capacity=2))
        self.addCleanup(engine.close)
        self.addCleanup(release.set)

        class Probe:
            calls = 0

            def execute(self, ctx):
                self.calls += 1
                if ctx.attempt == 1:
                    ctx.mark_sent("offline-request")
                    entered.set()
                    if not release.wait(5):
                        raise TimeoutError("test did not release the old worker")
                return {"attempt": ctx.attempt}

        executor = Probe()
        engine.register("probe", executor)
        job = engine.submit("probe", [ItemSpec({})], owner="work")
        engine.tick()
        self.assertTrue(entered.wait(2))
        original = engine.running[(job["id"], 0)]
        engine.cancel(job["id"])
        with self.assertRaisesRegex(JobConflict, "still running"):
            engine.retry(job["id"])
        self.assertIs(engine.running[(job["id"], 0)], original)
        self.assertEqual(executor.calls, 1)
        with self.assertRaises(JobConflict):
            with engine.operation_guard({"work"}):
                self.fail("management entered while the canceled worker was exiting")
        with self.assertRaises(JobConflict):
            engine.ensure_executor_source_idle("local", kind="probe")
        release.set()
        deadline = time.monotonic() + 3
        while engine.running and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertFalse(engine.running, "canceled worker did not exit")
        with self.assertRaisesRegex(JobConflict, "confirm"):
            engine.retry(job["id"])
        engine.retry(job["id"], confirm_uncertain=True)
        engine.tick()
        self.assertEqual(engine.wait(job["id"], timeout=3)["state"], "completed")
        self.assertEqual(executor.calls, 2)
        self.assertEqual(engine.get(job["id"])["items"][0]["result"], {"attempt": 2})
