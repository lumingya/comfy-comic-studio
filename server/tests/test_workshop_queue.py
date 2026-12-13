"""装配队列 on the server: card order, the sequential lane, concurrency and storage warnings."""

from __future__ import annotations

import threading
from collections import namedtuple
from pathlib import Path
from unittest import mock

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Panel, PanelOverrides
from mio_server.queue import lane_finished

from .api_harness import ApiCase
from .test_compile_executor import FakeClient
from .test_jobs import Recorder, drain

Usage = namedtuple("Usage", "total used free")


class QueueTest(ApiCase):
    def setUp(self):
        super().setUp()
        # Queue ordering needs two frames, independent of shipped storyboard size or order.
        self.ctx.legacy_root = Path(self.tmp) / "empty-legacy"
        ws = self.ok(self.client.get("/api/workshop"))
        self.board = self.ok(self.client.get(f"/api/series/{ws['id']}/episodes"))["items"][0]
        board = self.ctx.store.get_episode(self.board["id"])
        board.panels = [
            Panel(
                order=idx,
                description=f"Frame {idx + 1}",
                overrides=PanelOverrides(raw_prompt="a quiet room", seed=idx),
            )
            for idx in range(2)
        ]
        self.ctx.store.save_episode(board)
        self.preset = ws["presets"][0]["id"]

    def assemble(self, title):
        out = self.ok(
            self.client.post(
                "/api/workshop/assemble",
                json={
                    "storyboard_id": self.board["id"],
                    "preset_ids": [self.preset],
                    "title": title,
                },
            ),
            201,
        )
        return out["series"]["id"], out["episode"]["id"]

    def queue(self):
        return self.ok(self.client.get("/api/workshop/queue"))

    def jobs_of(self, episode_id):
        return self.ctx.engine.list(owner=episode_id)

    def test_new_albums_take_the_last_card_in_creation_order(self):
        a, _ = self.assemble("A")
        b, _ = self.assemble("B")
        c, _ = self.assemble("C")
        self.assertEqual(self.queue()["order"], [a, b, c])
        clone = self.ok(self.client.post(f"/api/workshop/tasks/{a}/clone", json={}), 201)
        self.assertEqual(self.queue()["order"], [a, b, c, clone["series"]["id"]])

    def test_lane_starts_albums_one_after_another_and_skips_finished_ones(self):
        a, ep_a = self.assemble("A")
        b, ep_b = self.assemble("B")
        q = self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a, b]}))
        self.assertEqual((q["active"], q["lane"]), (a, [b]))
        self.assertEqual(len(self.jobs_of(ep_a)), 1)
        self.assertEqual(len(self.ctx.engine.get(q["active_job"])["items"]), 2)
        self.assertEqual(self.jobs_of(ep_b), [])  # B waits for A
        # Every panel of A lands in the album (adopt_first), and only then B starts.
        drain(self.ctx.engine, q["active_job"])
        q = self.queue()
        self.assertEqual((q["active"], q["lane"]), (b, []))
        drain(self.ctx.engine, q["active_job"])
        self.assertEqual(self.queue()["active"], None)
        ep = self.ok(self.client.get(f"/api/episodes/{ep_a}"))
        adopted = {t["panel_id"] for t in ep["takes"] if t["status"] == "adopted"}
        self.assertEqual(adopted, {p["id"] for p in ep["panels"]})
        # A finished album has nothing missing: queuing it again starts no job.
        q = self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a]}))
        self.assertEqual((q["active"], q["lane"]), (None, []))
        self.assertEqual(len(self.jobs_of(ep_a)), 1)

    def test_pause_holds_the_lane_and_resume_releases_it(self):
        a, _ = self.assemble("A")
        b, ep_b = self.assemble("B")
        q = self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a, b]}))
        self.ok(self.client.post("/api/workshop/queue/pause"))
        drain(self.ctx.engine, q["active_job"])
        q = self.queue()
        self.assertEqual((q["active"], q["lane"], q["paused"]), (None, [b], True))
        self.assertEqual(self.jobs_of(ep_b), [])
        q = self.ok(self.client.post("/api/workshop/queue/resume"))
        self.assertEqual((q["active"], q["paused"]), (b, False))

    def test_lost_queue_response_does_not_resubmit_after_lane_moves_past_uncertain(self):
        album, episode_id = self.assemble("A")
        other, _ = self.assemble("B")
        path = "/api/workshop/queue/start"
        with mock.patch.object(FakeClient, "mode", "timeout"):
            self.ok(self.client.post(path, json={"album_ids": [album]}))
            original = self.jobs_of(episode_id)[0]
            blocked = drain(self.ctx.engine, original["id"])
            self.assertEqual(blocked["state"], "blocked")
            self.assertIn("uncertain", {item["state"] for item in blocked["items"]})
            self.assertIsNone(self.queue()["active_job"])
            attempts = len(FakeClient.graphs)
            # The wizard reuses the album but has no receipt identifying the original lane.
            retried = self.ok(self.client.post(path, json={"album_ids": [album, other]}))
            self.assertIn("核对", retried["notices"][album])
            self.assertEqual(retried["active"], other)
            self.assertEqual(len(self.jobs_of(episode_id)), 1)
            self.assertEqual(len(FakeClient.graphs), attempts)

    def test_cloud_panel_waits_for_review_while_other_panels_can_start(self):
        album, episode_id = self.assemble("A")
        first, second = self.ctx.store.get_episode(episode_id).ordered_panels()

        def sent(_ctx):
            raise ExecError("lost response", kind="connection", sent=True)

        cloud = Recorder(sent)
        self.ctx.engine.register("cloud.render", cloud)
        original = self.ctx.engine.submit(
            "cloud.render",
            [ItemSpec(input={"meta": {"panel_id": first.id}})],
            owner=episode_id,
        )
        self.assertEqual(drain(self.ctx.engine, original["id"])["state"], "blocked")
        q = self.ctx.queue.start([album])
        pending = self.ctx.engine.get(q.active_job)
        self.assertEqual([i["input"]["meta"]["panel_id"] for i in pending["items"]], [second.id])
        self.assertEqual(drain(self.ctx.engine, q.active_job)["state"], "completed")
        self.ctx.queue.advance()
        held = self.ctx.queue.start([album])
        self.assertIsNone(held.active_job)
        self.assertIn("核对", held.notices[album])
        self.assertEqual(cloud.calls, 1)
        self.ctx.engine.resolve(original["id"], 0, "failed")
        retry = self.ctx.queue.start([album])
        self.assertNotIn(album, retry.notices)
        items = self.ctx.engine.get(retry.active_job)["items"]
        self.assertEqual([item["input"]["meta"]["panel_id"] for item in items], [first.id])

    def test_pending_render_is_not_duplicated_when_the_lane_was_cleared(self):
        album, episode_id = self.assemble("A")
        original = self.ctx.queue.start([album])
        self.ctx.queue.clear()
        repeated = self.ctx.queue.start([album])
        self.assertIsNone(repeated.active_job)
        self.assertIn("查看进度", repeated.notices[album])
        self.assertEqual([job["id"] for job in self.jobs_of(episode_id)], [original.active_job])

    def test_a_manual_pause_holds_but_an_auto_pause_or_review_moves_on(self):
        self.assertFalse(lane_finished({"state": "paused", "error": None}))
        self.assertTrue(lane_finished({"state": "paused", "error": "连续失败 3 项，已暂停。"}))
        for state in ("completed", "failed", "canceled", "blocked"):
            self.assertTrue(lane_finished({"state": state, "error": None}))
        self.assertFalse(lane_finished({"state": "running", "error": None}))
        self.assertTrue(lane_finished(None))
        a, _ = self.assemble("A")
        b, _ = self.assemble("B")
        q = self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a, b]}))
        self.ok(self.client.post(f"/api/jobs/{q['active_job']}/pause"))
        self.assertEqual(self.queue()["active"], a)

    def test_remove_clear_and_trash_take_albums_out_of_the_lane(self):
        a, _ = self.assemble("A")
        b, _ = self.assemble("B")
        c, _ = self.assemble("C")
        self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a, b, c]}))
        q = self.ok(self.client.post("/api/workshop/queue/remove", json={"album_id": b}))
        self.assertEqual(q["lane"], [c])
        self.ok(self.client.delete(f"/api/series/{c}"), 204)
        self.assertEqual(self.queue()["lane"], [])
        q = self.ok(self.client.post("/api/workshop/queue/clear"))
        self.assertEqual((q["active"], q["active_job"], q["lane"]), (None, None, []))

    def test_card_order_is_kept_and_the_lane_follows_it(self):
        a, _ = self.assemble("A")
        b, _ = self.assemble("B")
        c, _ = self.assemble("C")
        self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a, b, c]}))
        q = self.ok(self.client.put("/api/workshop/queue/order", json={"album_ids": [c, a, b, c]}))
        self.assertEqual(q["order"], [c, a, b])
        self.assertEqual(q["lane"], [c, b])
        # 清空已完成 moves an album to the shelf: it leaves the order too.
        self.ok(self.client.patch(f"/api/series/{a}", json={"status": "active"}))
        self.assertEqual(self.queue()["order"], [c, b])

    def test_concurrency_default_and_per_album_reach_running_jobs(self):
        q = self.queue()
        self.assertEqual((q["concurrency"], q["auto_concurrency"]), (None, 2))
        a, _ = self.assemble("A")
        self.ok(self.client.patch("/api/workshop/queue", json={"concurrency": 3}))
        q = self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a]}))
        job = q["active_job"]
        self.assertEqual(self.ctx.engine.get(job, items=False)["window"], 3)
        # The album's own value wins and is applied to the job already running …
        self.ok(self.client.patch(f"/api/series/{a}", json={"concurrency": 5}))
        self.assertEqual(self.ctx.engine.get(job, items=False)["window"], 5)
        # … so a new default leaves it alone; clearing the album's value follows the default.
        self.ok(self.client.patch("/api/workshop/queue", json={"concurrency": 4}))
        self.assertEqual(self.ctx.engine.get(job, items=False)["window"], 5)
        self.ok(self.client.patch(f"/api/series/{a}", json={"concurrency": None}))
        self.assertEqual(self.ctx.engine.get(job, items=False)["window"], 4)
        self.ok(self.client.patch("/api/workshop/queue", json={"concurrency": None}))
        self.assertEqual(self.ctx.engine.get(job, items=False)["window"], 2)
        self.assertEqual(
            self.client.patch("/api/workshop/queue", json={"concurrency": 0}).status_code, 422
        )

    def test_an_album_that_cannot_start_gets_a_notice_and_is_skipped(self):
        a, _ = self.assemble("A")
        q = self.ok(
            self.client.post("/api/workshop/queue/start", json={"album_ids": ["series_gone", a]})
        )
        self.assertEqual(q["active"], a)
        self.assertIn("series_gone", q["notices"])
        # Queuing it again clears the old notice until its turn comes (A is still running).
        q = self.ok(
            self.client.post("/api/workshop/queue/start", json={"album_ids": ["series_gone"]})
        )
        self.assertNotIn("series_gone", q["notices"])
        self.assertEqual(q["lane"], ["series_gone"])

    def test_low_disk_warns_and_holds_the_lane(self):
        a, ep_a = self.assemble("A")
        low = Usage(100, 100, 50 * 1024 * 1024)
        with mock.patch("mio_server.queue.shutil.disk_usage", return_value=low):
            q = self.ok(self.client.post("/api/workshop/queue/start", json={"album_ids": [a]}))
            self.assertIn("50 MB", q["fault"])
            self.assertEqual((q["active"], q["lane"]), (None, [a]))
        self.assertEqual(self.jobs_of(ep_a), [])
        q = self.queue()
        self.assertIsNone(q["fault"])
        self.assertEqual(q["active"], a)

    def test_background_lane_sleeps_when_empty_and_rechecks_low_disk_when_queued(self):
        album, episode = self.assemble("A")
        lane = self.ctx.queue
        parked = threading.Event()
        free_space = threading.Event()
        submitted = threading.Event()
        wait = lane.kick.wait

        def observe_wait(timeout=None):
            if timeout is None:
                parked.set()
            return wait(timeout)

        def usage(_path):
            return Usage(0, 0, (600 if free_space.is_set() else 50) * 1024 * 1024)

        def on_job(event):
            if event["type"] == "submitted":
                submitted.set()

        self.addCleanup(self.ctx.engine.subscribe(on_job))
        lane.kick.wait = observe_wait
        with (
            mock.patch("mio_server.queue.LANE_RECHECK_SECONDS", 0.02),
            mock.patch("mio_server.queue.shutil.disk_usage", side_effect=usage),
        ):
            lane.thread.start()
            self.assertTrue(parked.wait(3))
            state = lane.start([album])
            self.assertEqual((state.active, state.lane), (None, [album]))
            self.assertFalse(submitted.is_set())
            free_space.set()
            self.assertTrue(submitted.wait(3))
            self.assertEqual(len(self.jobs_of(episode)), 1)
