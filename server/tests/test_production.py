"""Generation overview: real temporary store, job engine and local HTTP routes."""

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, PanelOverrides, Series, Take

from .api_harness import ApiCase
from .test_jobs import Recorder, drain


class ProductionOverviewTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.store = self.ctx.store
        self.engine = self.ctx.engine
        self.series = self.store.create_series(Series(title="连载", status="active"))
        self.first = self.chapter(0)
        self.second = self.chapter(1)

    def chapter(self, number):
        episode = Episode(series_id=self.series.id, order=number, title=f"第 {number + 1} 话")
        episode.panels = [
            Panel(
                id=f"p{n}",
                order=n,
                locked=n == 3,
                description="场景" * 100,
                overrides=PanelOverrides(raw_prompt="镜头" * 100),
            )
            for n in range(4)
        ]
        return self.store.create_episode(episode)

    def overview(self, *ids):
        return self.ok(
            self.client.get(
                "/api/workshop/production", params={"series_ids": ids or [self.series.id]}
            )
        )

    @staticmethod
    def spec(n, *, depends_on=(), **meta):
        return ItemSpec(
            input={"n": n, "meta": {"panel_id": f"p{n}", **meta}, "content": "private_workflow"},
            depends_on=depends_on,
        )

    def test_filtering_and_episode_projection(self):
        # These projections do not dispatch. The fixture's items use the local resource.
        self.engine.register("comfy.render", Recorder())
        self.engine.register("cloud.render", Recorder())
        self.first.takes = [
            Take(panel_id="p0", asset_id="base", status="adopted"),
            Take(panel_id="p0", asset_id="other", variant_id="variant", status="adopted"),
            Take(panel_id="p1", asset_id="candidate"),
            Take(panel_id="p2", asset_id="rejected", status="rejected"),
        ]
        self.store.save_episode(self.first)
        for kind, spec in (
            ("comfy.render", self.spec(0, variant_id="alternate")),
            ("cloud.render", self.spec(0, edit={"kind": "inpaint"})),
            ("other", self.spec(0)),
        ):
            self.engine.submit(kind, [spec], owner=self.first.id)
        pending = self.engine.submit("comfy.render", [self.spec(0)], owner=self.second.id)
        hidden = self.store.create_series(Series(kind="kit", title="不在生成任务中"))
        self.store.create_episode(Episode(series_id=hidden.id, order=0, title="隐藏"))
        first, second = self.overview(self.series.id, self.series.id, hidden.id, "unknown")
        self.assertEqual([first["id"], second["id"]], [self.first.id, self.second.id])
        self.assertEqual(first["jobs"], [])
        self.assertEqual(second["jobs"][0]["id"], pending["id"])
        self.assertEqual(second["jobs"][0]["items"][0]["panel_id"], "p0")
        self.assertNotIn("private_workflow", str(second))
        base, candidate, rejected, locked = first["panels"]
        self.assertEqual((base["asset_id"], base["tries"]), ("base", 1))
        self.assertTrue(candidate["has_candidate"])
        self.assertFalse(rejected["has_candidate"])
        self.assertTrue(locked["locked"])
        self.assertEqual((len(base["description"]), len(base["prompt"])), (160, 80))
        for job in self.engine.list(active_only=True):
            self.engine.cancel(job["id"])
        self.ok(self.client.delete(f"/api/episodes/{self.second.id}"), 204)
        self.assertEqual([x["id"] for x in self.overview()], [self.first.id])
        self.ok(self.client.delete(f"/api/series/{self.series.id}"), 204)
        self.assertEqual(self.overview(), [])

    def test_failure_retry_restores_only_dependents_and_keeps_other_chapters_isolated(self):
        def fail_first(ctx):
            if ctx.idx == 0 and ctx.attempt == 1:
                raise ExecError("无法连接", kind="unreachable", sent=False)
            return {"ok": True}

        recorder = Recorder(fail_first)
        self.engine.register("cloud.render", recorder)
        job = self.engine.submit(
            "cloud.render",
            [self.spec(0), self.spec(1, depends_on=(0,)), self.spec(2)],
            owner=self.second.id,
        )
        final = drain(self.engine, job["id"])
        self.assertEqual(final["state"], "failed")
        first, second = self.overview()
        self.assertEqual(first["jobs"], [])
        failed, blocked = second["jobs"][0]["items"]
        self.assertEqual((failed["idx"], failed["error"]["kind"]), (0, "unreachable"))
        self.assertEqual((blocked["idx"], blocked["error"]["kind"]), (1, "dependency_blocked"))
        self.assertEqual(failed["epoch"], final["items"][0]["epoch"])
        url = f"/api/jobs/{job['id']}/retry"
        request = {
            "indexes": [failed["idx"]],
            "expected_epochs": {str(failed["idx"]): failed["epoch"]},
            "expected_state": "failed",
        }
        self.ok(self.client.post(url, json=request))
        items = self.overview()[1]["jobs"][0]["items"]
        self.assertEqual([i["state"] for i in items], ["pending"] * 2)
        self.assertGreater(items[0]["epoch"], failed["epoch"])
        stale = self.client.post(url, json=request)
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json()["kind"], "job_item_changed")
        self.drain(job)
        self.assertEqual(recorder.calls, 4)
        self.assertEqual(self.overview()[1]["jobs"][0]["items"], [])

    def test_unknown_result_is_not_resubmitted_by_retry(self):
        def lost(_ctx):
            raise ExecError("结果未确认", kind="connection_lost", sent=True)

        recorder = Recorder(lost)
        self.engine.register("cloud.render", recorder)
        job = self.engine.submit("cloud.render", [self.spec(0)], owner=self.first.id)
        self.assertEqual(drain(self.engine, job["id"])["state"], "blocked")
        current = self.overview()[0]["jobs"][0]
        self.assertEqual(current["items"][0]["state"], "uncertain")
        response = self.client.post(f"/api/jobs/{job['id']}/retry", json={"indexes": [0]})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(recorder.calls, 1)

    def test_replaced_prerequisites_release_only_the_ready_child_without_a_paid_retry(self):
        def fail_first(ctx):
            if ctx.input["n"] == 0 and ctx.job_id == original["id"]:
                raise ExecError("上游拒绝", kind="rejected", sent=False)
            return {"ok": True}

        recorder = Recorder(fail_first)
        self.engine.register("cloud.render", recorder)
        original = self.engine.submit(
            "cloud.render",
            [
                self.spec(0),
                self.spec(1, depends_on=(0,)),
                self.spec(2, depends_on=(1,)),
            ],
            owner=self.first.id,
        )
        self.assertEqual(drain(self.engine, original["id"])["state"], "failed")

        def original_items():
            return {
                item["panel_id"]: item["error"]["kind"]
                for job in self.overview()[0]["jobs"]
                if job["id"] == original["id"]
                for item in job["items"]
            }

        self.assertEqual(
            original_items(),
            {"p0": "rejected", "p1": "dependency_blocked", "p2": "dependency_blocked"},
        )
        replacement = self.engine.submit("cloud.render", [self.spec(0)], owner=self.first.id)
        self.drain(replacement)
        self.first.takes = [Take(panel_id="p0", asset_id="new", job_id=replacement["id"])]
        self.store.save_episode(self.first)
        self.assertEqual(original_items()["p1"], "dependency_blocked")
        self.first.takes[0].status = "adopted"
        self.store.save_episode(self.first)
        self.assertEqual(original_items(), {"p1": "dependency_ready", "p2": "dependency_blocked"})
        self.assertEqual(recorder.calls, 2)
        self.assertEqual(self.engine.get(original["id"])["items"][1]["state"], "skipped")
        self.assertEqual(self.engine.get(original["id"])["items"][0]["attempts"], 1)
        # A fresh request for B is still explicit. Once adopted, its child is next.
        next_job = self.engine.submit("cloud.render", [self.spec(1)], owner=self.first.id)
        self.drain(next_job)
        self.first.takes.append(Take(panel_id="p1", asset_id="child", status="adopted"))
        self.store.save_episode(self.first)
        self.assertEqual(original_items(), {"p2": "dependency_ready"})
        self.assertEqual(recorder.calls, 3)

    def test_an_unconfirmed_parent_does_not_release_a_blocked_child(self):
        def lost(_ctx):
            raise ExecError("待核对", kind="connection_lost", sent=True)

        self.engine.register("cloud.render", Recorder(lost))
        job = self.engine.submit(
            "cloud.render",
            [self.spec(0), self.spec(1, depends_on=(0,))],
            owner=self.first.id,
        )
        self.assertEqual(drain(self.engine, job["id"])["state"], "blocked")
        self.first.takes = [Take(panel_id="p0", asset_id="other", status="adopted")]
        self.store.save_episode(self.first)
        parent, child = self.overview()[0]["jobs"][0]["items"]
        self.assertEqual(parent["state"], "uncertain")
        self.assertEqual(child["error"]["kind"], "dependency_blocked")

    def test_retrying_an_old_job_only_supersedes_the_panels_it_retried(self):
        def fail_once(ctx):
            if ctx.attempt == 1:
                raise ExecError("上游拒绝", kind="rejected", sent=False)
            return {"ok": True}

        self.engine.register("cloud.render", Recorder(fail_once))
        jobs = []
        for _ in range(2):
            job = self.engine.submit(
                "cloud.render", [self.spec(0), self.spec(1)], owner=self.first.id
            )
            self.assertEqual(drain(self.engine, job["id"])["state"], "failed")
            jobs.append(job["id"])
        self.engine.retry(jobs[0], indexes=[0])
        self.assertEqual(drain(self.engine, jobs[0])["state"], "failed")
        failures = [
            (job["id"], item["idx"])
            for job in self.overview()[0]["jobs"]
            for item in job["items"]
            if item["state"] == "failed"
        ]
        self.assertEqual(failures, [(jobs[1], 1)])

    def test_unsent_cancellation_preserves_a_rejected_sibling_until_a_new_result(self):
        def reject_first(ctx):
            if ctx.job_id == original["id"] and ctx.idx == 0:
                raise ExecError("上游拒绝", kind="rejected", sent=False)
            return {"ok": True}

        recorder = Recorder(reject_first)
        self.engine.register("cloud.render", recorder)
        original = self.engine.submit(
            "cloud.render", [self.spec(1), self.spec(1)], owner=self.first.id, window=1
        )
        final = drain(self.engine, original["id"])
        self.assertEqual([i["state"] for i in final["items"]], ["failed", "complete"])
        queued = self.engine.submit("cloud.render", [self.spec(1)], owner=self.first.id)
        [active] = self.overview()[0]["jobs"]
        self.assertEqual((active["id"], active["items"][0]["state"]), (queued["id"], "pending"))
        self.engine.cancel(queued["id"])
        [prior] = self.overview()[0]["jobs"]
        self.assertEqual(prior["id"], original["id"])
        [failed] = prior["items"]
        self.assertEqual((failed["idx"], failed["error"]["kind"]), (0, "rejected"))
        self.assertEqual(recorder.calls, 2)
        self.drain(self.engine.submit("cloud.render", [self.spec(1)], owner=self.first.id))
        path = f"/api/episodes/{self.first.id}/render-status"
        self.assertEqual(self.ok(self.client.get(path)), [])

    def test_a_dependency_skip_cannot_make_a_failed_panel_available_to_fill(self):
        def reject(ctx):
            if ctx.input["n"] == 2:
                return {"ok": True}
            raise ExecError("上游拒绝", kind="rejected", sent=False)

        self.engine.register("cloud.render", Recorder(reject))
        original = self.engine.submit(
            "cloud.render", [self.spec(1), self.spec(2)], owner=self.first.id
        )
        self.assertEqual(drain(self.engine, original["id"])["state"], "failed")
        blocked = self.engine.submit(
            "cloud.render",
            [self.spec(0), self.spec(1, depends_on=(0,)), self.spec(2, depends_on=(0,))],
            owner=self.first.id,
        )
        self.assertEqual(drain(self.engine, blocked["id"])["state"], "failed")
        self.first.takes = [Take(panel_id="p0", asset_id="new", status="adopted")]
        self.store.save_episode(self.first)
        details = sorted(
            (item["panel_id"], job["id"], item["error"]["kind"])
            for job in self.overview()[0]["jobs"]
            for item in job["items"]
        )
        self.assertEqual(
            details,
            [
                ("p0", blocked["id"], "rejected"),
                ("p1", original["id"], "rejected"),
                ("p2", blocked["id"], "dependency_ready"),
            ],
        )

    def test_newer_uncertain_and_sent_cancellation_take_precedence_over_a_rejection(self):
        def fail(ctx):
            if ctx.job_id == original["id"]:
                raise ExecError("上游拒绝", kind="rejected", sent=False)
            raise ExecError("等待核对", kind="connection_lost", sent=True)

        self.engine.register("cloud.render", Recorder(fail))
        original = self.engine.submit("cloud.render", [self.spec(1)], owner=self.first.id)
        self.assertEqual(drain(self.engine, original["id"])["state"], "failed")
        later = self.engine.submit("cloud.render", [self.spec(1)], owner=self.first.id)
        self.assertEqual(drain(self.engine, later["id"])["state"], "blocked")
        [uncertain] = self.overview()[0]["jobs"]
        self.assertEqual(uncertain["items"][0]["state"], "uncertain")
        self.engine.cancel(later["id"])
        [review] = self.overview()[0]["jobs"]
        self.assertEqual(review["id"], later["id"])
        self.assertEqual(review["items"][0]["error"]["kind"], "canceled_after_send")

    def test_a_variant_still_queued_does_not_block_a_finished_base_render(self):
        self.engine.register("cloud.render", Recorder())
        job = self.engine.submit(
            "cloud.render",
            [self.spec(0), self.spec(0, variant_id="alternate")],
            owner=self.first.id,
            paused=True,
        )
        with self.engine.lock, self.engine.db:
            self.engine.db.execute(
                "UPDATE job_items SET state='complete' WHERE job_id=? AND idx=0", (job["id"],)
            )
        summary = self.overview()[0]["jobs"][0]
        self.assertEqual((summary["state"], summary["items"]), ("completed", []))

    def test_batch_size_is_bounded(self):
        endpoint = "/api/workshop/production"
        self.assertEqual(self.client.get(endpoint).status_code, 422)
        self.assertEqual(
            self.client.get(endpoint, params={"series_ids": ["s"] * 101}).status_code, 422
        )
