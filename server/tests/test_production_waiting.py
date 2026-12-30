"""Pending render details in the workshop and episode views."""

import threading
import time

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, Series

from .api_harness import ApiCase
from .test_jobs import Recorder


class ProductionWaitingTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.series = self.ctx.store.create_series(Series(title="连载", status="active"))
        self.episode = self.ctx.store.create_episode(
            Episode(
                series_id=self.series.id,
                order=0,
                title="第一话",
                panels=[Panel(id=f"p{n}", order=n) for n in range(5)],
            )
        )

    @staticmethod
    def spec(panel, *parents, **meta):
        return ItemSpec(input={"meta": {"panel_id": panel, **meta}}, depends_on=parents)

    def jobs(self):
        [episode] = self.ok(
            self.client.get("/api/workshop/production", params={"series_ids": self.series.id})
        )
        status = self.ok(self.client.get(f"/api/episodes/{self.episode.id}/render-status"))
        self.assertEqual(episode["jobs"], status)
        return {job["id"]: job for job in status}

    def test_rate_limit_keeps_absolute_deadline_and_direct_parent_while_paused(self):
        def limited(_ctx):
            raise ExecError(
                "HTTP 429", kind="rate_limited", sent=False, detail={"retry_after_seconds": 60}
            )

        scheduled = threading.Event()
        self.engine.listeners.append(
            lambda event: scheduled.set() if event["type"] == "retry_scheduled" else None
        )
        self.engine.register("cloud.render", Recorder(limited))
        job_id = self.engine.submit(
            "cloud.render",
            [self.spec("p0"), self.spec("p1", 0)],
            owner=self.episode.id,
            max_retries=1,
        )["id"]
        self.engine.tick()
        self.assertTrue(scheduled.wait(3))
        deadline = self.engine.get(job_id)["items"][0]["retry_after"]
        self.assertGreater(deadline, time.time())
        for paused in (False, True):
            if paused:
                self.engine.pause(job_id)
            job = self.jobs()[job_id]
            self.assertEqual(job["paused"], paused)
            parent, child = job["items"]
            self.assertEqual(parent["error"]["kind"], "rate_limited")
            self.assertEqual(parent["retry_after"], deadline)
            self.assertEqual(parent["waiting_for"], [])
            self.assertIsNone(child["retry_after"])
            self.assertEqual(child["waiting_for"], ["p0"])

    def test_same_job_direct_edges_follow_unfinished_candidates_only(self):
        self.engine.register("comfy.render", Recorder())
        first = self.engine.submit(
            "comfy.render",
            [
                self.spec("p4", 1),
                self.spec("p1", 2, 3, 4, 5),
                self.spec("p3"),
                self.spec("p3"),
                self.spec("p0"),
                self.spec("p2", variant_id="hidden"),
            ],
            owner=self.episode.id,
        )["id"]
        second = self.engine.submit(
            "comfy.render",
            [self.spec("p1", 2), self.spec("p3"), self.spec("p2")],
            owner=self.episode.id,
        )["id"]
        jobs = self.jobs()
        self.assertEqual(jobs[first]["items"][0]["waiting_for"], ["p1"])
        self.assertEqual(jobs[first]["items"][1]["waiting_for"], ["p3", "p0"])
        self.assertEqual(jobs[second]["items"][0]["waiting_for"], ["p2"])

        # One candidate of p3 has finished, but the other is still required.
        with self.engine.lock, self.engine.db:
            self.engine.db.execute(
                "UPDATE job_items SET state = 'complete' WHERE job_id = ? AND idx IN (2, 4, 5)",
                (first,),
            )
        self.assertEqual(self.jobs()[first]["items"][1]["waiting_for"], ["p3"])
        with self.engine.lock, self.engine.db:
            self.engine.db.execute(
                "UPDATE job_items SET state = 'complete' WHERE job_id = ? AND idx = 3", (first,)
            )
        grandchild, child = self.jobs()[first]["items"]
        self.assertEqual(child["state"], "pending")
        self.assertEqual(child["waiting_for"], [])
        self.assertEqual(grandchild["waiting_for"], ["p1"])

    def test_non_pending_items_never_expose_stale_waits(self):
        self.engine.register("cloud.render", Recorder())
        job_id = self.engine.submit(
            "cloud.render",
            [self.spec("p0"), self.spec("p1", 0), self.spec("p2", 0)],
            owner=self.episode.id,
        )["id"]
        deadline = time.time() + 60
        with self.engine.lock, self.engine.db:
            self.engine.db.executemany(
                "UPDATE job_items SET state = ?, retry_after = ? WHERE job_id = ? AND idx = ?",
                [("running", deadline, job_id, 1), ("failed", deadline, job_id, 2)],
            )
        parent, running, failed = self.jobs()[job_id]["items"]
        self.assertEqual(parent["state"], "pending")
        for item in (running, failed):
            self.assertIsNone(item["retry_after"])
            self.assertEqual(item["waiting_for"], [])
