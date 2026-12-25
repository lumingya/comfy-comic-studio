"""DAG jobs preserve frozen inputs and keep unrelated work progressing."""

import json
import queue
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path

from mio_server.jobs import (
    Canceled,
    ExecError,
    ItemSpec,
    JobConflict,
    JobEngine,
    JobError,
    ResourcePool,
)


class Recorder:
    def __init__(self, run=None):
        self.run = run
        self.calls = []
        self.applied = []

    def execute(self, ctx):
        self.calls.append(ctx.idx)
        return self.run(ctx) if self.run else {"index": ctx.idx}

    def on_complete(self, job, item, result):
        self.applied.append(item["idx"])


def chain_and_branches():
    return [
        ItemSpec({"panel": 1}),
        ItemSpec({"panel": 2}, depends_on=(0,)),
        ItemSpec({"panel": 3}, depends_on=(1,)),
        ItemSpec({"panel": 4}),
        ItemSpec({"panel": 5}),
    ]


class JobDagTests(unittest.TestCase):
    def make(self, **kwargs):
        engine = JobEngine(poll=60, **kwargs)
        self.addCleanup(engine.close)
        return engine

    def test_dependencies_reject_invalid_indexes_before_submission(self):
        engine = self.make(autostart=False)
        for dependency in (True, False, "1", 0.0, -1, 2, 0):
            with self.subTest(dependency=dependency), self.assertRaises(JobError):
                engine.submit("demo", [ItemSpec({}, depends_on=(dependency,)), ItemSpec({})])
        self.assertEqual(engine.list(), [])

    def test_cycles_are_rejected_including_forward_edges(self):
        engine = self.make(autostart=False)
        for dependencies in (((1,), (0,)), ((2,), (0,), (1,))):
            with self.subTest(dependencies=dependencies), self.assertRaises(JobError):
                engine.submit("demo", [ItemSpec({}, depends_on=d) for d in dependencies])
        self.assertEqual(engine.list(), [])

    def test_dependencies_are_frozen_and_part_of_idempotency(self):
        engine = self.make(autostart=False)
        first = engine.submit("demo", chain_and_branches(), idempotency_key="dag-snapshot")
        self.assertEqual(first["items"][1]["depends_on"], [0])
        self.assertEqual(
            engine.submit("demo", chain_and_branches(), idempotency_key="dag-snapshot")["id"],
            first["id"],
        )
        altered = chain_and_branches()
        altered[2].depends_on = (0,)
        with self.assertRaises(JobConflict):
            engine.submit("demo", altered, idempotency_key="dag-snapshot")

    def test_completed_ancestor_immediately_fills_window_before_other_branches_finish(self):
        engine = self.make(pool=ResourcePool(local_capacity=3))
        gates = [threading.Event() for _ in range(5)]
        self.addCleanup(lambda: [gate.set() for gate in gates])
        started = queue.Queue()
        recorder = Recorder()

        def run(ctx):
            if ctx.idx in (1, 2):
                self.assertIn(ctx.idx - 1, recorder.applied)
            started.put(ctx.idx)
            if not gates[ctx.idx].wait(5):
                raise ExecError("test release was not signaled", sent=False)
            return {"index": ctx.idx}

        recorder.run = run
        engine.register("demo", recorder)
        job = engine.submit("demo", chain_and_branches(), window=3)
        self.assertEqual({started.get(timeout=3) for _ in range(3)}, {0, 3, 4})
        gates[0].set()
        self.assertEqual(started.get(timeout=3), 1)
        snapshot = engine.get(job["id"])
        self.assertEqual([snapshot["items"][i]["state"] for i in (3, 4)], ["running"] * 2)
        gates[1].set()
        self.assertEqual(started.get(timeout=3), 2)
        self.assertFalse(gates[3].is_set())
        self.assertFalse(gates[4].is_set())
        for gate in gates:
            gate.set()
        self.assertEqual(engine.wait(job["id"], timeout=5)["state"], "completed")

    def test_forward_dependencies_execute_in_graph_order(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))
        recorder = Recorder()
        engine.register("demo", recorder)
        job = engine.submit(
            "demo",
            [ItemSpec({}, depends_on=(2,)), ItemSpec({}, depends_on=(0,)), ItemSpec({})],
            window=3,
        )
        self.assertEqual(engine.wait(job["id"], timeout=5)["state"], "completed")
        self.assertEqual(recorder.calls, [2, 0, 1])

    def test_multiple_prerequisites_require_every_result_to_be_applied(self):
        engine = self.make(pool=ResourcePool(local_capacity=3))
        gates = [threading.Event(), threading.Event()]
        self.addCleanup(lambda: [gate.set() for gate in gates])
        started = queue.Queue()
        first_applied = threading.Event()
        recorder = Recorder()

        def run(ctx):
            started.put(ctx.idx)
            if ctx.idx < 2:
                if not gates[ctx.idx].wait(5):
                    raise ExecError("test release was not signaled", sent=False)
            else:
                self.assertEqual(set(recorder.applied), {0, 1})
            return {"index": ctx.idx}

        def on_complete(job, item, result):
            recorder.applied.append(item["idx"])
            if item["idx"] == 0:
                first_applied.set()

        recorder.run = run
        recorder.on_complete = on_complete
        engine.register("demo", recorder)
        job = engine.submit(
            "demo", [ItemSpec({}), ItemSpec({}), ItemSpec({}, depends_on=(0, 1))], window=3
        )
        self.assertEqual({started.get(timeout=3) for _ in range(2)}, {0, 1})
        gates[0].set()
        self.assertTrue(first_applied.wait(3))
        self.assertEqual(engine.get(job["id"])["items"][2]["state"], "pending")
        self.assertTrue(started.empty())
        gates[1].set()
        self.assertEqual(started.get(timeout=3), 2)
        self.assertEqual(engine.wait(job["id"], timeout=5)["state"], "completed")

    def test_failed_ancestor_skips_only_descendants_below_failure_limit(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            if ctx.idx == 0:
                raise ExecError("bad upstream workflow", sent=False)
            return {"index": ctx.idx}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        job = engine.wait(
            engine.submit("demo", chain_and_branches(), failure_limit=2)["id"], timeout=5
        )
        self.assertEqual(job["state"], "failed")
        self.assertFalse(job["paused"])
        self.assertEqual(
            [item["state"] for item in job["items"]],
            ["failed", "skipped", "skipped", "complete", "complete"],
        )
        for item in job["items"][1:3]:
            self.assertEqual(item["error"]["kind"], "dependency_blocked")
            self.assertEqual(item["attempts"], 0)
        self.assertEqual(recorder.calls, [0, 3, 4])

    def test_whole_episode_holds_after_three_failures_then_resume_starts_a_new_streak(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))
        specs = [ItemSpec({}) for _ in range(48)]
        for idx in range(1, 11):
            specs[idx] = ItemSpec({}, depends_on=(idx - 1,))

        def run(ctx):
            if ctx.idx == 12:
                raise Canceled("skip this request")
            if ctx.idx in (0, 11, 13, 14):
                raise ExecError("service unavailable", sent=False)
            return {}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        job = engine.wait(engine.submit("demo", specs)["id"], timeout=5)
        self.assertEqual(job["state"], "paused")
        self.assertEqual(recorder.calls, [0, 11, 12, 13])
        self.assertEqual([item["state"] for item in job["items"][1:11]], ["skipped"] * 10)
        self.assertEqual([item["state"] for item in job["items"][14:]], ["pending"] * 34)
        self.assertIn("连续失败 3 项", job["error"])
        engine.resume(job["id"])
        finished = engine.wait(job["id"], timeout=5)
        self.assertEqual(finished["state"], "failed")
        self.assertIsNone(finished["error"])
        self.assertEqual(recorder.calls[4:], list(range(14, 48)))
        limits = [e["data"] for e in engine.events(job["id"]) if e["type"] == "failure_limit"]
        self.assertEqual(limits, [{"failures": 3}])

    def test_retry_starts_a_new_streak_without_reviving_unrelated_failures(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            if ctx.idx in (0, 3):
                raise ExecError("no connection", sent=False)
            return {}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        job = engine.wait(
            engine.submit("demo", chain_and_branches(), failure_limit=2)["id"], timeout=5
        )
        self.assertEqual(job["state"], "paused")
        requeued = engine.retry(job["id"], indexes=[0])
        self.assertEqual(requeued["state"], "paused")
        self.assertEqual(requeued["error"], job["error"])
        self.assertEqual(requeued["items"][0]["state"], "pending")
        self.assertEqual(engine.tick(), 0)
        self.assertEqual(recorder.calls, [0, 3])
        engine.resume(job["id"])
        finished = engine.wait(job["id"], timeout=5)
        self.assertEqual(finished["state"], "failed")
        self.assertEqual(recorder.calls, [0, 3, 0, 4])

    def test_retry_does_not_resume_manual_pause_even_on_stale_selection(self):
        engine = self.make(autostart=False)
        recorder = Recorder()
        engine.register("demo", recorder)
        job_id = engine.submit("demo", chain_and_branches())["id"]
        engine.pause(job_id)
        same = engine.retry(job_id, indexes=[0])
        self.assertEqual(same["state"], "paused")
        self.assertNotIn("retried", [event["type"] for event in engine.events(job_id)])
        self.assertEqual(engine.tick(), 0)
        self.assertEqual(recorder.calls, [])
        engine.cancel(job_id)
        retried = engine.retry(job_id, indexes=[0])
        self.assertFalse(retried["paused"])
        self.assertEqual(retried["items"][0]["state"], "pending")

    def test_explicit_resubmission_does_not_release_other_items_on_pause(self):
        engine = self.make(autostart=False, max_workers=1)

        def lose(ctx):
            raise ExecError("lost response", sent=True)

        recorder = Recorder(lose)
        engine.register("demo", recorder)
        job_id = engine.submit("demo", chain_and_branches())["id"]
        self.assertEqual(engine.tick(), 1)
        engine.workers.submit(lambda: None).result(timeout=3)
        engine.pause(job_id)
        result = engine.resolve(job_id, 0, "resubmit")
        self.assertEqual(result["state"], "paused")
        self.assertEqual(result["items"][0]["state"], "pending")
        self.assertEqual(engine.tick(), 0)
        self.assertEqual(recorder.calls, [0])

    def test_failure_streak_survives_restart_with_pending_independent_work(self):
        def run(ctx):
            raise ExecError("offline", sent=False)

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "jobs.sqlite"
            with closing(JobEngine(path, autostart=False)) as engine:
                failed = threading.Event()
                engine.subscribe(lambda event: failed.set() if event["type"] == "failed" else None)
                engine.register("demo", Recorder(run), digest="a" * 64)
                job = engine.submit("demo", chain_and_branches(), failure_limit=2)
                self.assertEqual(engine.tick(), 1)
                self.assertTrue(failed.wait(3))
            with closing(JobEngine(path, autostart=False)) as engine:
                recorder = Recorder(run)
                engine.register("demo", recorder, digest="a" * 64)
                engine.start()
                paused = engine.wait(job["id"], timeout=5)
                self.assertEqual(paused["state"], "paused")
                self.assertEqual(recorder.calls, [3])

    def test_consecutive_uncertain_attempts_pause_independent_requests_without_retry(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            raise ExecError("lost response", sent=True)

        recorder = Recorder(run)
        engine.register("demo", recorder)
        job = engine.wait(
            engine.submit("demo", chain_and_branches(), failure_limit=2)["id"], timeout=5
        )
        self.assertEqual(job["state"], "paused")
        self.assertEqual(recorder.calls, [0, 3])
        self.assertEqual(
            [item["state"] for item in job["items"]],
            ["uncertain", "skipped", "skipped", "uncertain", "pending"],
        )
        with self.assertRaises(JobConflict):
            engine.retry(job["id"], indexes=[0])

    def test_marking_an_uncertain_attempt_failed_does_not_count_it_twice(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))
        started, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)

        def run(ctx):
            if ctx.idx == 0:
                raise ExecError("lost response", sent=True)
            if ctx.idx == 3:
                started.set()
                if not release.wait(5):
                    raise RuntimeError("test failed to release worker")
                raise ExecError("no connection", sent=False)
            return {}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        job = engine.submit("demo", chain_and_branches())
        self.assertTrue(started.wait(3))
        engine.resolve(job["id"], 0, "failed")
        release.set()
        self.assertEqual(engine.wait(job["id"], timeout=5)["state"], "failed")
        self.assertEqual(recorder.calls, [0, 3, 4])

    def test_threshold_respects_disabled_and_single_failure_settings(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            raise ExecError("unavailable", sent=False)

        recorder = Recorder(run)
        engine.register("demo", recorder)
        for limit, state, calls in ((0, "failed", [0, 3, 4]), (1, "paused", [0])):
            with self.subTest(limit=limit):
                recorder.calls.clear()
                job = engine.submit("demo", chain_and_branches(), failure_limit=limit)
                self.assertEqual(engine.wait(job["id"], timeout=5)["state"], state)
                self.assertEqual(recorder.calls, calls)

    def test_no_false_pause_if_only_blocked_descendants_remain(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            raise ExecError("no connection", sent=False)

        engine.register("demo", Recorder(run))
        job = engine.submit("demo", chain_and_branches()[:3], failure_limit=1)
        finished = engine.wait(job["id"], timeout=5)
        self.assertEqual(finished["state"], "failed")
        self.assertFalse(finished["paused"])
        self.assertIsNone(finished["error"])

    def test_uncertain_ancestor_does_not_block_unrelated_branches(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            if ctx.idx == 0:
                ctx.checkpoint("paid-request-1")
                raise ExecError("upstream outcome unknown", sent=True)
            return {"index": ctx.idx}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        job = engine.wait(engine.submit("demo", chain_and_branches())["id"], timeout=5)
        self.assertEqual(job["state"], "blocked")
        self.assertEqual(
            [item["state"] for item in job["items"]],
            ["uncertain", "skipped", "skipped", "complete", "complete"],
        )
        self.assertEqual(recorder.calls, [0, 3, 4])
        with self.assertRaises(JobConflict):
            engine.retry(job["id"], indexes=[0])
        self.assertEqual(recorder.calls, [0, 3, 4])

    def test_canceled_ancestor_does_not_cancel_unrelated_branches(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            if ctx.idx == 0:
                raise Canceled("only this branch was canceled")
            return {"index": ctx.idx}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        job = engine.wait(engine.submit("demo", chain_and_branches())["id"], timeout=5)
        self.assertEqual(
            [item["state"] for item in job["items"]],
            ["canceled", "skipped", "skipped", "complete", "complete"],
        )
        self.assertEqual(recorder.calls, [0, 3, 4])
        self.assertNotIn(job["state"], ("queued", "running"))

    def test_retrying_failed_ancestor_revives_transitive_skips(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))
        fail = True

        def run(ctx):
            if ctx.idx == 0 and fail:
                raise ExecError("fixable workflow", sent=False)
            return {"index": ctx.idx}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        failed = engine.wait(engine.submit("demo", chain_and_branches())["id"], timeout=5)
        fail = False
        engine.retry(failed["id"], indexes=[0])
        finished = engine.wait(failed["id"], timeout=5)
        self.assertEqual(finished["state"], "completed")
        self.assertEqual([item["attempts"] for item in finished["items"]], [2, 1, 1, 1, 1])
        self.assertEqual(recorder.calls, [0, 3, 4, 0, 1, 2])

    def test_retrying_only_skipped_leaf_does_not_bypass_failed_ancestor(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            if ctx.idx == 0:
                raise ExecError("upstream needs repair", sent=False)
            return {}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        failed = engine.wait(engine.submit("demo", chain_and_branches())["id"], timeout=5)
        engine.retry(failed["id"], indexes=[2])
        finished = engine.wait(failed["id"], timeout=5)
        self.assertEqual(finished["items"][2]["state"], "skipped")
        self.assertEqual(finished["items"][2]["attempts"], 0)
        self.assertEqual(recorder.calls, [0, 3, 4])

    def test_reconciling_ancestor_revives_descendants_without_resubmitting_ancestor(self):
        engine = self.make(pool=ResourcePool(local_capacity=1))

        def run(ctx):
            if ctx.idx == 0:
                raise ExecError("lost paid reply", sent=True)
            return {"index": ctx.idx}

        recorder = Recorder(run)
        engine.register("demo", recorder)
        blocked = engine.wait(engine.submit("demo", chain_and_branches())["id"], timeout=5)
        engine.resolve(blocked["id"], 0, "complete", {"asset_id": "confirmed-asset"})
        finished = engine.wait(blocked["id"], timeout=5)
        self.assertEqual(finished["state"], "completed")
        self.assertEqual(finished["items"][0]["result"], {"asset_id": "confirmed-asset"})
        self.assertEqual(recorder.calls, [0, 3, 4, 1, 2])

    def test_binding_is_first_wins_and_preserves_original_snapshot_on_retry(self):
        engine = self.make()
        source = {"asset_id": "adopted-first"}
        observed = []

        def run(ctx):
            original = dict(ctx.input)
            bound = ctx.bind_input({"image": source["asset_id"]})
            again = ctx.bind_input({"image": "must-not-replace"})
            self.assertEqual(bound, again)
            observed.append((original, bound))
            if ctx.attempt == 1:
                raise ExecError("failed before remote submission", sent=False)
            return {"bound": bound}

        engine.register("demo", Recorder(run))
        frozen = {"image": "__panel_ref:previous__"}
        first = engine.submit("demo", [ItemSpec(frozen)], idempotency_key="bound-snapshot")
        failed = engine.wait(first["id"], timeout=5)
        source["asset_id"] = "new-manual-adoption"
        engine.retry(first["id"], indexes=[0])
        finished = engine.wait(first["id"], timeout=5)
        self.assertEqual(finished["state"], "completed")
        self.assertEqual(observed[0], (frozen, {"image": "adopted-first"}))
        self.assertEqual(observed[1], ({"image": "adopted-first"}, {"image": "adopted-first"}))
        self.assertEqual(finished["items"][0]["input"], frozen)
        self.assertEqual(finished["items"][0]["bound_input"], {"image": "adopted-first"})
        self.assertEqual(finished["snapshot_sha"], failed["snapshot_sha"])
        self.assertEqual(
            engine.submit("demo", [ItemSpec(frozen)], idempotency_key="bound-snapshot")["id"],
            first["id"],
        )

    def test_new_binding_is_rejected_after_upstream_submission(self):
        engine = self.make()
        checked = threading.Event()

        def run(ctx):
            ctx.mark_sent("remote-1")
            with self.assertRaises(JobConflict):
                ctx.bind_input({"image": "too-late"})
            checked.set()
            return {}

        engine.register("demo", Recorder(run))
        job = engine.wait(engine.submit("demo", [ItemSpec({})])["id"], timeout=5)
        self.assertEqual(job["state"], "completed")
        self.assertTrue(checked.is_set())
        self.assertIsNone(job["items"][0]["bound_input"])

    def test_restart_retains_bound_input_without_reconsulting_mutable_source(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "jobs.sqlite"
            first = JobEngine(path, poll=60)

            def bind_and_fail(ctx):
                ctx.bind_input({"image": "frozen-adoption"})
                raise ExecError("safe preflight failure", sent=False)

            first.register("demo", Recorder(bind_and_fail))
            try:
                failed = first.wait(
                    first.submit("demo", [ItemSpec({"image": "placeholder"})])["id"]
                )
            finally:
                first.close()
            again = JobEngine(path, poll=60)
            try:
                again.register("demo", Recorder(lambda ctx: {"image": ctx.input["image"]}))
                again.retry(failed["id"], indexes=[0])
                finished = again.wait(failed["id"], timeout=5)
                self.assertEqual(finished["items"][0]["result"], {"image": "frozen-adoption"})
                self.assertEqual(finished["items"][0]["input"], {"image": "placeholder"})
                self.assertEqual(finished["snapshot_sha"], failed["snapshot_sha"])
            finally:
                again.close()

    def test_restart_preserves_uncertain_branch_and_runs_independent_pending_items(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "jobs.sqlite"
            first = JobEngine(path, autostart=False)
            first.register("demo", Recorder())
            try:
                job = first.submit("demo", chain_and_branches())
                with first.db:
                    first.db.execute(
                        "UPDATE job_items SET state = 'running', sent = 1, upstream = 'remote-1', "
                        "attempts = 1 WHERE job_id = ? AND idx = 0",
                        (job["id"],),
                    )
            finally:
                first.close()
            again = JobEngine(path, autostart=False, poll=60)
            try:
                recorder = Recorder()
                again.register("demo", recorder)
                again.start()
                blocked = again.wait(job["id"], timeout=5)
                self.assertEqual(blocked["state"], "blocked")
                self.assertEqual(
                    [item["state"] for item in blocked["items"]],
                    ["uncertain", "skipped", "skipped", "complete", "complete"],
                )
                self.assertEqual(recorder.calls, [3, 4])
                again.resolve(job["id"], 0, "complete", {"image": "history-confirmed"})
                finished = again.wait(job["id"], timeout=5)
                self.assertEqual(finished["state"], "completed")
                self.assertEqual(recorder.calls, [3, 4, 1, 2])
            finally:
                again.close()

    def test_restart_counts_only_interrupted_sent_requests_towards_failure_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "jobs.sqlite"
            with closing(JobEngine(path, autostart=False)) as first:
                first.register("demo", Recorder())
                job = first.submit("demo", chain_and_branches(), failure_limit=2)
                with first.db:
                    first.db.execute(
                        "UPDATE job_items SET state = 'running', sent = (idx != 4), "
                        "attempts = 1 WHERE job_id = ? AND idx IN (0, 3, 4)",
                        (job["id"],),
                    )
            with closing(JobEngine(path, autostart=False)) as again:
                recorder = Recorder()
                again.register("demo", recorder)
                paused = again.get(job["id"])
                self.assertEqual(paused["state"], "paused")
                self.assertEqual(
                    [item["state"] for item in paused["items"]],
                    ["uncertain", "skipped", "skipped", "uncertain", "pending"],
                )
                self.assertEqual(again.tick(), 0)
                again.resume(job["id"])
                again.start()
                self.assertEqual(again.wait(job["id"], timeout=5)["state"], "blocked")
                self.assertEqual(recorder.calls, [4])

    def test_restart_requeues_unsent_ancestor_and_preserves_dependency_order(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "jobs.sqlite"
            first = JobEngine(path, autostart=False)
            first.register("demo", Recorder())
            try:
                job = first.submit("demo", chain_and_branches())
                with first.db:
                    first.db.execute(
                        "UPDATE job_items SET state = 'running', sent = 0 "
                        "WHERE job_id = ? AND idx = 0",
                        (job["id"],),
                    )
            finally:
                first.close()
            again = JobEngine(path, autostart=False, pool=ResourcePool(local_capacity=1))
            try:
                recorder = Recorder()
                again.register("demo", recorder)
                again.start()
                finished = again.wait(job["id"], timeout=5)
                self.assertEqual(finished["state"], "completed")
                self.assertLess(recorder.calls.index(0), recorder.calls.index(1))
                self.assertLess(recorder.calls.index(1), recorder.calls.index(2))
                self.assertEqual(finished["items"][1]["depends_on"], [0])
            finally:
                again.close()

    def test_ready_tail_is_not_starved_by_more_than_two_pages_of_waiting_dependencies(self):
        engine = self.make(autostart=False, pool=ResourcePool(local_capacity=1))
        recorder = Recorder()
        engine.register("demo", recorder)
        total_waiting = 750
        tail = total_waiting
        specs = [ItemSpec({}, depends_on=(tail,)) for _ in range(total_waiting)]
        specs.append(ItemSpec({"tail": True}))
        job = engine.submit("demo", specs)
        self.assertEqual(engine.tick(), 1)
        engine.start()
        finished = engine.wait(job["id"], timeout=15)
        self.assertEqual(finished["state"], "completed")
        self.assertEqual(recorder.calls[0], tail)
        self.assertEqual(len(recorder.calls), total_waiting + 1)

    def test_existing_sqlite_without_dag_columns_is_migrated_without_changing_old_input(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "jobs.sqlite"
            with closing(sqlite3.connect(path)) as db, db:
                db.executescript(
                    """
                    CREATE TABLE jobs (
                        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
                        state TEXT NOT NULL, idempotency_key TEXT UNIQUE, snapshot_json TEXT NOT NULL,
                        snapshot_sha TEXT NOT NULL, window INTEGER NOT NULL DEFAULT 1,
                        priority INTEGER NOT NULL DEFAULT 0, failure_limit INTEGER NOT NULL DEFAULT 3,
                        paused INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0,
                        canceled INTEGER NOT NULL DEFAULT 0, owner TEXT NOT NULL DEFAULT '',
                        error TEXT, created REAL NOT NULL, updated REAL NOT NULL);
                    CREATE TABLE job_items (
                        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
                        idx INTEGER NOT NULL, state TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0,
                        attempts INTEGER NOT NULL DEFAULT 0, resource TEXT NOT NULL,
                        group_key TEXT NOT NULL DEFAULT '', instances TEXT NOT NULL DEFAULT '[]',
                        label TEXT NOT NULL DEFAULT '', input_json TEXT NOT NULL, result_json TEXT,
                        error_json TEXT, upstream TEXT, sent INTEGER NOT NULL DEFAULT 0,
                        instance_id TEXT, started REAL, finished REAL, updated REAL NOT NULL,
                        PRIMARY KEY(job_id, idx));
                    INSERT INTO jobs (id, kind, state, snapshot_json, snapshot_sha, created, updated)
                    VALUES ('legacy', 'demo', 'queued', '{}', 'old-sha', 1, 1);
                    CREATE TABLE job_executor_bindings (
                        job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
                        kind TEXT NOT NULL, source TEXT NOT NULL, digest TEXT NOT NULL);
                    """
                )
                db.execute(
                    "INSERT INTO job_items (job_id, idx, state, resource, input_json, updated) "
                    "VALUES ('legacy', 0, 'pending', 'local', ?, 1)",
                    (json.dumps({"image": "legacy-static-asset"}),),
                )
                db.execute(
                    "INSERT INTO job_executor_bindings (job_id, kind, source, digest) "
                    "VALUES ('legacy', 'demo', 'local', ?)",
                    ("a" * 64,),
                )
            engine = JobEngine(path, autostart=False)
            try:
                migrated = engine.get("legacy")
                self.assertEqual(migrated["snapshot_sha"], "old-sha")
                self.assertEqual(migrated["items"][0]["input"], {"image": "legacy-static-asset"})
                self.assertEqual(migrated["items"][0]["depends_on"], [])
                self.assertIsNone(migrated["items"][0]["bound_input"])
                engine.register("demo", Recorder(), digest="a" * 64)
                engine.start()
                self.assertEqual(engine.wait("legacy", timeout=5)["state"], "completed")
            finally:
                engine.close()


if __name__ == "__main__":
    unittest.main()
