"""装配队列 on the server: card order, the sequential lane, concurrency and storage warnings."""

from __future__ import annotations

import threading
from collections import namedtuple
from pathlib import Path
from unittest import mock

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, PanelOverrides, Take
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

    def test_fill_missing_returns_actual_base_panels_and_replays_the_frozen_selection(self):
        album, eid = self.assemble("Book")
        ep = self.ctx.store.get_episode(eid)
        first, second = ep.ordered_panels()
        first.locked = True
        third, fourth = Panel(order=2), Panel(order=3)
        ep.panels.extend([third, fourth])
        ep.takes = [
            Take(panel_id=second.id, asset_id="draft"),
            Take(panel_id=third.id, asset_id="chosen", status="adopted"),
            Take(panel_id=fourth.id, asset_id="other", variant_id="winter", status="adopted"),
            Take(panel_id=fourth.id, asset_id="old", status="rejected"),
        ]
        fourth.overrides.raw_prompt = "a quiet library"
        self.ctx.store.save_episode(ep)
        path = f"/api/episodes/{eid}/render-missing"
        body = dict(series_id=album, panel_ids=[p.id for p in ep.panels], idempotency_key="fill")
        receipt = self.ok(self.client.post(path, json=body))
        self.assertEqual(receipt["panel_ids"], [fourth.id])
        job = self.ctx.engine.get(receipt["job_id"])
        self.assertEqual(len(job["items"]), 1)
        self.assertTrue(job["snapshot"]["render_request"]["only_missing"])
        self.assertEqual(self.ok(self.client.post(path, json=body)), receipt)
        other = dict(body, panel_ids=[first.id])
        self.assertEqual(self.client.post(path, json=other).status_code, 409)
        drain(self.ctx.engine, job["id"])
        saved = self.ctx.store.get_episode(eid)
        self.assertIsNotNone(saved.adopted(fourth.id))
        self.assertEqual(self.ok(self.client.post(path, json=body)), receipt)
        again = dict(body, idempotency_key="check-again")
        self.assertEqual(
            self.ok(self.client.post(path, json=again)), {"job_id": None, "panel_ids": []}
        )
        self.assertEqual(len(self.jobs_of(eid)), 1)

    def test_fill_missing_refuses_unrelated_chapters_and_ambiguous_selections(self):
        a, eid = self.assemble("Book")
        b, _ = self.assemble("Another")
        path = f"/api/episodes/{eid}/render-missing"
        panel = self.ctx.store.get_episode(eid).panels[0].id
        body = dict(series_id=a, panel_ids=[panel], idempotency_key="intent")
        self.assertEqual(self.client.post(path, json=dict(body, series_id=b)).status_code, 404)
        for fields in [
            dict(panel_ids=[]),
            dict(panel_ids=[panel, panel]),
            dict(panel_ids=[" "]),
            dict(idempotency_key=""),
            dict(idempotency_key="   "),
            dict(adopt_replace=True),
        ]:
            with self.subTest(fields=fields):
                self.assertEqual(self.client.post(path, json=body | fields).status_code, 422)
        self.assertEqual(self.jobs_of(eid), [])

    def test_fill_missing_does_not_overtake_queue_or_repeat_active_panel(self):
        first, _ = self.assemble("Active")
        waiting, eid = self.assemble("Waiting")
        self.ctx.queue.start([first, waiting])
        panel = self.ctx.store.get_episode(eid).panels[0].id
        path = f"/api/episodes/{eid}/render-missing"
        body = dict(series_id=waiting, panel_ids=[panel], idempotency_key="waiting")
        self.assertEqual(self.client.post(path, json=body).status_code, 409)
        self.assertEqual(self.jobs_of(eid), [])
        self.assertEqual(self.ctx.queue.state().lane, [waiting])
        self.ctx.queue.remove(waiting)
        receipt = self.ok(self.client.post(path, json=body))
        self.ctx.engine.pause(receipt["job_id"])
        duplicate = dict(body, idempotency_key="other-tab")
        self.assertEqual(self.client.post(path, json=duplicate).status_code, 409)
        self.assertEqual(len(self.jobs_of(eid)), 1)

    def test_fill_missing_rechecks_even_a_single_panel_before_dispatch(self):
        album, eid = self.assemble("Book")
        panel = self.ctx.store.get_episode(eid).panels[0].id
        path = f"/api/episodes/{eid}/render-missing"
        body = dict(series_id=album, panel_ids=[panel], idempotency_key="single")
        job = self.ok(self.client.post(path, json=body))
        take = Take(panel_id=panel, asset_id="candidate-arrived-before-dispatch")
        self.ctx.store.update_episode(eid, lambda ep: ep.takes.append(take))
        item = drain(self.ctx.engine, job["job_id"])["items"][0]
        self.assertEqual((item["state"], item["error"]["kind"]), ("skipped", "panel_filled"))
        self.assertFalse(item["sent"])
        self.assertIsNone(self.ctx.store.get_episode(eid).adopted(panel))

    def test_shelf_tracks_rendering_beyond_first_page_and_ignores_non_render_jobs(self):
        a, _ = self.assemble("Long")
        b, other = self.assemble("Other")
        engine = self.ctx.engine
        for index in range(1, 52):
            last = self.ctx.store.create_episode(
                Episode(series_id=a, title=f"Chapter {index}", order=index)
            )
        render = engine.submit("cloud.render", [ItemSpec(input={})], owner=last.id)
        engine.submit("export.album", [ItemSpec(input={})], owner=other)

        def generating():
            return {
                card["id"] for card in self.ok(self.client.get("/api/series")) if card["generating"]
            }

        self.assertEqual(generating(), {a})
        engine.pause(render["id"])
        self.assertEqual(generating(), {a})
        engine.cancel(render["id"])
        self.assertEqual(generating(), set())
        self.assertEqual(len(self.jobs_of(other)), 1)
        self.assertNotIn(b, self.ctx.queue.generating_albums())

    def test_reading_shelf_reports_waiting_albums_without_starting_them(self):
        a, _ = self.assemble("Active")
        b, other = self.assemble("Waiting")
        q = self.ctx.queue.start([a, b])
        self.assertEqual(q.lane, [b])
        cards = self.ok(self.client.get("/api/series"))
        self.assertEqual({card["id"] for card in cards if card["generating"]}, {a, b})
        self.assertEqual(self.jobs_of(other), [])
        self.assertEqual(self.ctx.queue.state().lane, [b])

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

    def test_lane_skips_locked_and_undecided_panels_until_last_candidate_is_rejected(self):
        album, episode_id = self.assemble("Selected")
        episode = self.ctx.store.get_episode(episode_id)
        first, second = episode.ordered_panels()
        first.locked = True
        one, two = (Take(panel_id=second.id, asset_id=f"img-{n}") for n in (1, 2))
        episode.takes = [one, two]
        self.ctx.store.save_episode(episode)
        self.assertIsNone(self.ctx.queue.start([album]).active_job)
        self.ok(self.client.post(f"/api/episodes/{episode_id}/takes/{one.id}/reject"))
        self.assertIsNone(self.ctx.queue.start([album]).active_job)
        self.assertEqual(self.jobs_of(episode_id), [])

        self.ok(self.client.post(f"/api/episodes/{episode_id}/takes/{two.id}/reject"))
        started = self.ctx.queue.start([album])
        job = self.ctx.engine.get(started.active_job)
        self.assertEqual([i["input"]["meta"]["panel_id"] for i in job["items"]], [second.id])
        self.drain(job)
        saved = self.ctx.store.get_episode(episode_id)
        self.assertIsNone(saved.adopted(first.id))
        self.assertIsNotNone(saved.adopted(second.id))

    def test_lane_ignores_variant_images_when_checking_for_missing_base_panels(self):
        album, episode_id = self.assemble("Variant")
        episode = self.ctx.store.get_episode(episode_id)
        first, second = episode.ordered_panels()
        episode.takes = [
            Take(panel_id=first.id, asset_id="base", status="adopted"),
            Take(panel_id=second.id, asset_id="variant", variant_id="winter", status="adopted"),
            Take(panel_id=second.id, asset_id="variant-2", variant_id="winter"),
        ]
        self.ctx.store.save_episode(episode)
        started = self.ctx.queue.start([album])
        items = self.ctx.engine.get(started.active_job)["items"]
        self.assertEqual([item["input"]["meta"]["panel_id"] for item in items], [second.id])

    def test_lane_rechecks_candidates_between_selection_and_planning(self):
        album, episode_id = self.assemble("Just delivered")
        first, second = self.ctx.store.get_episode(episode_id).ordered_panels()
        render = self.ctx.queue.render.render

        def deliver(*args, **kwargs):
            self.ctx.store.update_episode(
                episode_id,
                lambda ep: ep.takes.append(Take(panel_id=first.id, asset_id="just-delivered")),
            )
            return render(*args, **kwargs)

        with mock.patch.object(self.ctx.queue.render, "render", deliver):
            started = self.ctx.queue.start([album])
        job = self.ctx.engine.get(started.active_job)
        self.assertEqual([i["input"]["meta"]["panel_id"] for i in job["items"]], [second.id])
        self.drain(job)
        saved = self.ctx.store.get_episode(episode_id)
        self.assertIsNone(saved.adopted(first.id))
        self.assertIsNotNone(saved.adopted(second.id))

    def test_lane_rechecks_locks_and_quietly_skips_when_all_panels_changed(self):
        album, episode_id = self.assemble("Just locked")
        render = self.ctx.queue.render.render

        def lock(*args, **kwargs):
            episode = self.ctx.store.get_episode(episode_id)
            for panel in episode.panels:
                panel.locked = True
            self.ctx.store.save_episode(episode)
            return render(*args, **kwargs)

        with mock.patch.object(self.ctx.queue.render, "render", lock):
            started = self.ctx.queue.start([album])
        self.assertIsNone(started.active_job)
        self.assertNotIn(album, started.notices)
        self.assertEqual(self.jobs_of(episode_id), [])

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

    def test_pending_save_blocks_explicit_fill_but_lane_can_fill_other_panels(self):
        album, eid = self.assemble("Book")
        first, second = self.ctx.store.get_episode(eid).ordered_panels()
        engine = self.ctx.engine
        job = self.ctx.render.render(eid, [second.id], candidates=1, adopt_first=True)
        with mock.patch.object(
            engine.executors[job["kind"]], "on_complete", side_effect=OSError("no space")
        ):
            failed = drain(engine, job["id"])
        self.assertEqual(failed["items"][0]["error"]["kind"], "apply_failed")
        path = f"/api/episodes/{eid}/render-missing"
        body = dict(series_id=album, panel_ids=[first.id, second.id], idempotency_key="other")
        conflict = self.ok(self.client.post(path, json=body), 409)
        self.assertEqual(conflict["kind"], "draft_delivery_conflict")
        self.assertEqual(
            conflict["review"],
            {"job_id": job["id"], "index": 0, "state": "failed", "frame_number": 2},
        )
        self.assertEqual(len(self.jobs_of(eid)), 1)
        q = self.ctx.queue.start([album])
        pending = engine.get(q.active_job)
        self.assertEqual([i["input"]["meta"]["panel_id"] for i in pending["items"]], [first.id])
        self.assertEqual(drain(engine, q.active_job)["state"], "completed")
        self.ctx.queue.advance()
        held = self.ctx.queue.start([album])
        self.assertIsNone(held.active_job)
        self.assertIn("重新保存", held.notices[album])
        engine.replay_result(job["id"], 0)
        self.assertEqual(len(self.ctx.store.get_episode(eid).takes), 2)
        self.assertEqual(len(FakeClient.graphs), 2)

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
        result = self.client.post(
            f"/api/episodes/{episode_id}/render-missing",
            json=dict(series_id=album, panel_ids=[first.id], idempotency_key="after-timeout"),
        )
        self.assertEqual(result.status_code, 409)
        self.assertIn("核对", result.text)
        q = self.ctx.queue.start([album])
        pending = self.ctx.engine.get(q.active_job)
        self.assertEqual([i["input"]["meta"]["panel_id"] for i in pending["items"]], [second.id])
        self.assertEqual(drain(self.ctx.engine, q.active_job)["state"], "completed")
        self.ctx.queue.advance()
        held = self.ctx.queue.start([album])
        self.assertIsNone(held.active_job)
        self.assertIn("核对", held.notices[album])
        self.assertEqual(cloud.calls, 1)
        # A later candidate does not settle an earlier request or authorize resubmission.
        episode = self.ctx.store.get_episode(episode_id)
        pending_take = Take(panel_id=first.id, asset_id="waiting-for-review")
        episode.takes.append(pending_take)
        self.ctx.store.save_episode(episode)
        held = self.ctx.queue.start([album])
        self.assertIsNone(held.active_job)
        self.assertIn("核对", held.notices[album])
        self.ctx.engine.resolve(original["id"], 0, "failed")
        settled = self.ctx.queue.start([album])
        self.assertIsNone(settled.active_job)
        self.assertNotIn(album, settled.notices)
        self.ok(self.client.post(f"/api/episodes/{episode_id}/takes/{pending_take.id}/reject"))
        # Rejecting a candidate does not authorize retrying the earlier failed request.
        retry = self.ctx.queue.start([album])
        self.assertIsNone(retry.active_job)
        self.assertIn("原任务", retry.notices[album])
        self.assertEqual(cloud.calls, 1)
        explicit = self.ok(
            self.client.post(f"/api/episodes/{episode_id}/render", json={"panel_ids": [first.id]})
        )
        items = explicit["items"]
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

    def test_render_jobs_inherit_retry_count_setting_defaulting_to_two(self):
        self.assertEqual(self.ok(self.client.get("/api/settings"))["retry_count"], 2)
        album, episode = self.assemble("Retries")
        job = self.ok(self.client.post(f"/api/episodes/{episode}/render", json={}))
        self.assertEqual(job["max_retries"], 2)
        self.ok(self.client.patch("/api/settings", json={"retry_count": 4}))
        second = self.ok(self.client.post(f"/api/episodes/{episode}/render", json={}))
        self.assertEqual(second["max_retries"], 4)
        self.ok(self.client.patch("/api/settings", json={"retry_count": 0}))
        third = self.ok(self.client.post(f"/api/episodes/{episode}/render", json={}))
        self.assertEqual(third["max_retries"], 0)
