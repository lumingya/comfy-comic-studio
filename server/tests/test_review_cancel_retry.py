"""Canceled synchronous workers stay tracked until their actual exit."""

import threading
import time
import unittest

from mio_server.jobs import ItemSpec, JobConflict, JobEngine, ResourcePool


class CancelRetryTests(unittest.TestCase):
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
        engine.retry(job["id"])
        engine.tick()
        self.assertEqual(engine.wait(job["id"], timeout=3)["state"], "completed")
        self.assertEqual(executor.calls, 2)
        self.assertEqual(engine.get(job["id"])["items"][0]["result"], {"attempt": 2})
