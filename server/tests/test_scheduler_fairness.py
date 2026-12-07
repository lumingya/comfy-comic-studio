"""Bounded queue scans must not strand executable work behind blocked items."""

from __future__ import annotations

import unittest
from types import SimpleNamespace
from unittest.mock import patch

from mio_server.jobs import COMFY, ItemSpec, JobEngine, ResourcePool
from mio_server.jobs.runtime import SCHEDULE_PAGE_SIZE


class QueuedWorkers:
    """Defer only worker execution; use real claims, windows and result completion."""

    def __init__(self):
        self.pending = []

    def submit(self, function, *args):
        self.pending.append((function, args))

    def run_all(self):
        while self.pending:
            function, args = self.pending.pop(0)
            function(*args)

    def shutdown(self, **kwargs):
        pass


class SchedulerFairnessTests(unittest.TestCase):
    def make(self, capacity=2):
        engine = JobEngine(pool=ResourcePool(local_capacity=capacity), autostart=False)
        engine.workers.shutdown()
        engine.workers = QueuedWorkers()
        engine.register("test", SimpleNamespace(execute=lambda ctx: {"n": ctx.idx}))
        self.addCleanup(engine.close)
        return engine

    def reach(self, engine, job_id, *, passes=10):
        for _ in range(passes):
            engine.tick()
            if self.count(engine, job_id, "running"):
                return
        self.fail("executable work was stranded behind resource-blocked items")

    def count(self, engine, job_id, state):
        return sum(item["state"] == state for item in engine.get(job_id)["items"])

    def test_local_work_after_more_than_500_unavailable_comfy_items_runs(self):
        engine = self.make()
        blocked = engine.submit("test", [ItemSpec({}, resource=COMFY) for _ in range(1501)])
        local = engine.submit("test", [ItemSpec({})])
        self.reach(engine, local["id"])
        self.assertEqual(self.count(engine, blocked["id"], "running"), 0)
        engine.workers.run_all()
        self.assertEqual(engine.get(local["id"])["state"], "completed")

    def test_unavailable_item_does_not_consume_same_jobs_window(self):
        engine = self.make()
        job = engine.submit(
            "test", [ItemSpec({}, resource=COMFY) for _ in range(501)] + [ItemSpec({})], window=1
        )
        self.reach(engine, job["id"])
        running = [
            item["idx"] for item in engine.get(job["id"])["items"] if item["state"] == "running"
        ]
        self.assertEqual(running, [501])
        engine.workers.run_all()
        self.assertEqual(self.count(engine, job["id"], "complete"), 1)

    def test_shared_window_uses_earlier_comfy_only_when_its_resource_is_available(self):
        for comfy_available in (True, False):
            with self.subTest(comfy_available=comfy_available):
                engine = self.make(capacity=1)
                engine.pool.set_instances(
                    [SimpleNamespace(id="gpu", base_url="http://fake", capacity=1, enabled=True)]
                )
                engine.pool.mark_health("gpu", comfy_available)
                job = engine.submit("test", [ItemSpec({}, resource=COMFY), ItemSpec({})], window=1)
                self.assertEqual(engine.tick(), 1)
                self.assertEqual(
                    [args[0].idx for _, args in engine.workers.pending],
                    [0 if comfy_available else 1],
                )
                self.assertEqual(self.count(engine, job["id"], "running"), 1)
                self.assertEqual(engine.pool.local_busy, 0 if comfy_available else 1)
                self.assertEqual(engine.pool.instances["gpu"].busy, 1 if comfy_available else 0)

    def test_other_gpu_earlier_proposal_wins_shared_window_before_local(self):
        engine = self.make(capacity=1)
        engine.pool.set_instances(
            [
                SimpleNamespace(id=iid, base_url=f"http://{iid}", capacity=1, enabled=True)
                for iid in ("a", "b")
            ]
        )
        engine.pool.instances["a"].last_group = "warm"
        engine.submit(
            "test",
            [
                ItemSpec({}, resource=COMFY, instances=("b",)),
                ItemSpec({}),
                ItemSpec({}, resource=COMFY, group="warm", instances=("a",)),
            ],
            window=1,
        )
        self.assertEqual(engine.tick(), 1)
        self.assertEqual(engine.workers.pending[0][1][0].idx, 0)
        self.assertEqual(engine.workers.pending[0][1][2], "b")
        self.assertEqual(engine.pool.local_busy, 0)

    def test_warm_model_cannot_admit_later_items_past_a_single_job_window(self):
        engine = self.make(capacity=1)
        engine.pool.set_instances(
            [SimpleNamespace(id="gpu", base_url="http://fake", capacity=1, enabled=True)]
        )
        engine.pool.instances["gpu"].last_group = "warm"
        job = engine.submit(
            "test",
            [
                ItemSpec({}, resource=COMFY, group="cold"),
                ItemSpec({}),
                ItemSpec({}, resource=COMFY, group="warm"),
            ],
            window=1,
        )
        self.assertEqual(engine.tick(), 1)
        self.assertEqual(engine.workers.pending[0][1][0].idx, 0)
        self.assertEqual(self.count(engine, job["id"], "running"), 1)
        self.assertEqual(engine.pool.local_busy, 0)

    def test_priority_allocation_releases_unavailable_resource_for_later_local_item(self):
        engine = self.make(capacity=1)
        engine.pool.set_instances(
            [SimpleNamespace(id="gpu", base_url="http://fake", capacity=1, enabled=True)]
        )
        engine.submit("test", [ItemSpec({}, resource=COMFY)], priority=10)
        mixed = engine.submit("test", [ItemSpec({}, resource=COMFY), ItemSpec({})], window=1)
        self.assertEqual(engine.tick(), 2)
        self.assertEqual(engine.workers.pending[1][1][0].job_id, mixed["id"])
        self.assertEqual(engine.workers.pending[1][1][0].idx, 1)

    def test_full_job_window_does_not_hide_later_jobs_or_exceed_its_limit(self):
        engine = self.make(capacity=3)
        first = engine.submit("test", [ItemSpec({}) for _ in range(1001)], window=1)
        self.assertEqual(engine.tick(), 1)
        later = engine.submit("test", [ItemSpec({}), ItemSpec({})], window=2)
        self.reach(engine, later["id"])
        self.assertEqual(self.count(engine, first["id"], "running"), 1)
        self.assertEqual(self.count(engine, later["id"], "running"), 2)
        self.assertEqual(engine.pool.local_busy, 3)
        self.assertEqual(engine.tick(), 0)

    def test_equal_timestamps_and_priorities_have_complete_page_boundaries(self):
        engine = self.make(capacity=3)
        jobs = []
        # Three jobs put equal (priority, created, idx) values across a page edge.
        with patch("mio_server.jobs.engine.time.time", return_value=1000):
            for label in ("a", "b", "c"):
                with patch(
                    "mio_server.jobs.engine.uuid.uuid4",
                    return_value=SimpleNamespace(hex=label * 32),
                ):
                    jobs.append(
                        engine.submit(
                            "test",
                            [
                                ItemSpec({}, resource="local" if idx == 83 else COMFY)
                                for idx in range(300)
                            ],
                        )
                    )
        self.assertEqual(engine.tick(), 3)
        self.assertEqual([self.count(engine, job["id"], "running") for job in jobs], [1, 1, 1])
        claims = [args[0].job_id for _, args in engine.workers.pending]
        self.assertEqual(claims, sorted(claims))

    def test_continuation_survives_cancel_and_new_high_priority_work(self):
        engine = self.make(capacity=1)
        blocked = engine.submit("test", [ItemSpec({}, resource=COMFY) for _ in range(1200)])
        self.assertEqual(engine.tick(), 0)
        tail = engine.submit("test", [ItemSpec({})], priority=-1)
        urgent = engine.submit("test", [ItemSpec({})], priority=10)
        self.assertEqual(engine.tick(), 1)
        self.assertEqual(engine.workers.pending[0][1][0].job_id, urgent["id"])
        # Remove all rows before the saved cursor. OFFSET pagination would skip the tail.
        engine.cancel(blocked["id"])
        engine.workers.run_all()
        self.reach(engine, tail["id"])
        engine.workers.run_all()
        self.assertEqual(engine.get(tail["id"])["state"], "completed")
        self.assertEqual(engine._schedule(), (0, False))

    def test_new_work_before_cursor_is_seen_after_wrap(self):
        engine = self.make()
        blocked = engine.submit("test", [ItemSpec({}, resource=COMFY) for _ in range(1000)])
        self.assertEqual(engine.tick(), 0)
        # This local item lies behind the head but before the saved continuation.
        with engine.lock, engine.db:
            created = engine.db.execute(
                "SELECT created FROM jobs WHERE id = ?", (blocked["id"],)
            ).fetchone()[0]
        with patch("mio_server.jobs.engine.time.time", return_value=created):
            inserted = engine.submit(
                "test",
                [ItemSpec({}, resource="local" if idx == 300 else COMFY) for idx in range(900)],
            )
        self.reach(engine, inserted["id"])

    def test_each_pass_decodes_only_a_bounded_number_of_candidates(self):
        engine = self.make()
        engine.submit("test", [ItemSpec({}, resource=COMFY) for _ in range(4000)])
        planned = []
        plan = engine.pool.plan

        def observe(candidates, **kwargs):
            planned.append([(candidate.job_id, candidate.idx) for candidate in candidates])
            return plan(candidates, **kwargs)

        with patch.object(engine.pool, "plan", side_effect=observe):
            for _ in range(4):
                self.assertEqual(engine.tick(), 0)
        self.assertTrue(all(len(page) <= SCHEDULE_PAGE_SIZE * 2 for page in planned))
        self.assertTrue(all(len(page) == len(set(page)) for page in planned))
        self.assertGreater(len(set().union(*(set(page) for page in planned))), len(planned[0]))

    def test_model_affinity_and_shared_job_window_survive_continuation(self):
        engine = self.make()
        engine.pool.set_instances(
            [SimpleNamespace(id="gpu", base_url="http://fake", capacity=2, enabled=True)]
        )
        engine.pool.instances["gpu"].last_group = "warm"
        engine.submit(
            "test", [ItemSpec({}, resource=COMFY, instances=("missing",)) for _ in range(750)]
        )
        target = engine.submit(
            "test",
            [
                ItemSpec({}, resource=COMFY, group="cold"),
                ItemSpec({}, resource=COMFY, group="warm"),
            ],
            window=2,
        )
        self.reach(engine, target["id"])
        self.assertEqual(self.count(engine, target["id"], "running"), 2)
        self.assertEqual([args[0].idx for _, args in engine.workers.pending], [1, 0])
        self.assertEqual(engine.tick(), 0)


if __name__ == "__main__":
    unittest.main()
