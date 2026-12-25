"""A recovered branch must not spend a second request on a panel filled elsewhere."""

from unittest import mock

from mio_server.jobs import ExecError
from mio_server.models import Take, TakeStatus
from mio_server.pipeline import cloud_jobs
from mio_server.settings import AppSettings

from .test_compile_executor import FakeClient, png
from .test_jobs import drain
from .test_render_qa import FakeCloudRenderer, Harness


class ProductionGuardTests(Harness):
    def submit(self, *, candidates=1):
        self.store.update_episode(
            self.episode.id,
            lambda ep: setattr(ep.panel("p02").overrides, "raw_prompt", "refer_image(1) walks"),
        )
        return self.render.render(
            self.episode.id, ["p01", "p02"], candidates=candidates, adopt_first=True
        )

    def fail_first(self, job, *, uncertain=False):
        executor = self.engine.executors[job["kind"]]
        real = executor.execute

        def execute(ctx):
            if ctx.idx == 0:
                if uncertain:
                    ctx.mark_sent()
                raise ExecError("first candidate did not return", sent=uncertain)
            return real(ctx)

        with mock.patch.object(executor, "execute", execute):
            return drain(self.engine, job["id"])

    def blocked(self):
        job = self.fail_first(self.submit())
        self.assertEqual(job["items"][0]["state"], "failed")
        self.assertEqual(job["items"][1]["error"]["kind"], "dependency_blocked")
        return job["id"]

    def assert_skipped(self, job_id, kind, *, calls=1):
        done = drain(self.engine, job_id)
        summary = next(j for j in self.engine.list() if j["id"] == job_id)
        for job in (done, summary):
            self.assertEqual((job["done"], job["skipped"], job["total"]), (1, 1, 2))
        self.assertEqual(done["items"][0]["state"], "complete")
        dependent = done["items"][1]
        self.assertEqual(dependent["state"], "skipped")
        self.assertEqual(dependent["error"]["kind"], kind)
        self.assertFalse(dependent["sent"])
        self.assertEqual(len(FakeClient.graphs), calls)

    def test_lock_after_retry_queued_prevents_submit(self):
        job_id = self.blocked()
        self.engine.retry(job_id, indexes=[0])
        self.store.update_episode(
            self.episode.id, lambda ep: setattr(ep.panel("p02"), "locked", True)
        )
        self.assert_skipped(job_id, "panel_locked")

    def test_new_take_after_retry_queued_prevents_submit_even_before_adoption(self):
        job_id = self.blocked()
        self.engine.retry(job_id, indexes=[0])
        take = Take(
            panel_id="p02",
            asset_id=self.assets.put(png(), source="test").id,
            status=TakeStatus.candidate,
        )
        self.store.update_episode(self.episode.id, lambda ep: ep.takes.append(take))
        self.assert_skipped(job_id, "panel_filled")
        self.assertIsNone(self.store.get_episode(self.episode.id).adopted("p02"))

    def test_independent_success_before_retry_is_retained_and_explicit_redraw_still_runs(self):
        job_id = self.blocked()
        self.store.update_episode(
            self.episode.id,
            lambda ep: setattr(ep.panel("p02").overrides, "raw_prompt", "walks"),
        )
        current = self.run_job(
            self.render.render(self.episode.id, ["p02"], candidates=1, adopt_first=True)
        ).adopted("p02")
        self.engine.retry(job_id, indexes=[0])
        self.assert_skipped(job_id, "panel_filled", calls=2)
        self.assertEqual(self.store.get_episode(self.episode.id).adopted("p02").id, current.id)
        ep = self.run_job(
            self.render.render(self.episode.id, ["p02"], candidates=2, adopt_replace=True)
        )
        self.assertEqual(len(FakeClient.graphs), 4)
        self.assertNotEqual(ep.adopted("p02").id, current.id)
        self.assertEqual(ep.take(current.id).status, TakeStatus.candidate)

    def test_independent_pending_job_owns_the_panel_even_if_paused(self):
        job_id = self.blocked()
        self.store.update_episode(
            self.episode.id,
            lambda ep: setattr(ep.panel("p02").overrides, "raw_prompt", "walks"),
        )
        new = self.render.render(self.episode.id, ["p02"], candidates=1, adopt_first=True)
        self.engine.pause(new["id"])
        self.engine.retry(job_id, indexes=[0])
        self.assert_skipped(job_id, "panel_occupied")
        reason = self.engine.get(job_id)["items"][1]["error"]
        self.assertEqual((reason["review_job_id"], reason["review_index"]), (new["id"], 0))
        self.engine.resume(new["id"])
        self.assertIsNotNone(self.run_job(new).adopted("p02"))

    def test_generate_more_honors_both_explicit_single_panel_requests(self):
        first, more = (
            self.render.render(self.episode.id, ["p02"], candidates=1, adopt_first=True)
            for _ in range(2)
        )
        self.engine.pause(more["id"])
        chosen = self.run_job(first).adopted("p02")
        self.assertIsNotNone(chosen)
        self.engine.resume(more["id"])
        episode = self.run_job(more)
        self.assertEqual(episode.adopted("p02").id, chosen.id)
        self.assertEqual([t.job_id for t in episode.takes], [first["id"], more["id"]])
        self.assertEqual(len(FakeClient.graphs), 2)

    def test_retry_of_explicit_request_does_not_bypass_a_lock(self):
        self.store.put_doc(AppSettings(retry_count=0))
        self.store.update_episode(
            self.episode.id, lambda ep: setattr(ep.panel("p01"), "locked", True)
        )
        job = self.render.render(self.episode.id, ["p01"], candidates=1)
        failed = self.fail_first(job)
        self.assertEqual(failed["items"][0]["state"], "failed")
        self.engine.retry(job["id"], indexes=[0])
        item = drain(self.engine, job["id"])["items"][0]
        self.assertEqual(item["error"]["kind"], "panel_locked")
        self.assertFalse(item["sent"])
        self.assertEqual(FakeClient.graphs, [])

    def test_automatic_retry_of_explicit_request_also_checks_the_lock(self):
        self.store.put_doc(AppSettings(retry_count=1))
        self.engine.retry_backoff = 0
        self.store.update_episode(
            self.episode.id, lambda ep: setattr(ep.panel("p01"), "locked", True)
        )
        job = self.render.render(self.episode.id, ["p01"], candidates=1)
        item = self.fail_first(job)["items"][0]
        self.assertEqual((item["attempts"], item["auto_retries"]), (2, 1))
        self.assertEqual((item["state"], item["error"]["kind"]), ("skipped", "panel_locked"))
        self.assertFalse(item["sent"])
        self.assertEqual(FakeClient.graphs, [])

    def test_sibling_success_releases_child_and_keeps_failure_for_review(self):
        submitted = self.submit(candidates=2)
        self.assertEqual(submitted["items"][2]["depends_on"], [0])
        done = self.fail_first(submitted)
        self.assertEqual(
            [i["state"] for i in done["items"]], ["failed", "complete", "complete", "complete"]
        )
        ep = self.store.get_episode(self.episode.id)
        source = ep.adopted("p01")
        self.assertEqual(source.parameter_snapshot["candidate"], 1)
        self.assertIsNotNone(ep.adopted("p02"))
        for child in done["items"][2:]:
            self.assertEqual(child["depends_on"], [1])
            refs = child["bound_input"]["meta"]["refs"]
            linked = [ref["asset_id"] for ref in refs if ref["owner"] == "panel:p01"]
            self.assertEqual(linked, [source.asset_id])
        self.assertEqual(len(FakeClient.graphs), 3)

    def test_uncertain_sibling_is_not_retired_or_resent_when_another_succeeds(self):
        submitted = self.submit(candidates=2)
        done = self.fail_first(submitted, uncertain=True)
        self.assertEqual(
            [i["state"] for i in done["items"]], ["uncertain", "complete", "complete", "complete"]
        )
        self.assertEqual(done["state"], "blocked")
        self.assertEqual(done["items"][0]["attempts"], 1)
        self.assertEqual(len(FakeClient.graphs), 3)

    def test_uncertain_panel_does_not_block_independent_panels_or_allow_a_duplicate(self):
        job = self.render.render(self.episode.id, candidates=1, adopt_first=True)
        self.engine.set_window(job["id"], 1)
        done = self.fail_first(job, uncertain=True)
        self.assertEqual(done["state"], "blocked")
        self.assertEqual(
            [item["state"] for item in done["items"]], ["uncertain"] + ["complete"] * 3
        )
        duplicate = self.render.render(self.episode.id, ["p01"], candidates=1)
        item = drain(self.engine, duplicate["id"])["items"][0]
        self.assertEqual(item["state"], "skipped")
        self.assertEqual(item["error"]["kind"], "panel_occupied")
        self.assertEqual(item["error"]["review_job_id"], job["id"])
        self.assertEqual(item["error"]["review_index"], 0)
        self.assertIn("待核对", item["error"]["message"])
        self.assertFalse(item["sent"])
        self.assertEqual(len(FakeClient.graphs), 3)
        self.engine.resolve(job["id"], 0, "failed")
        self.engine.retry(job["id"], indexes=[0])
        retried = drain(self.engine, job["id"])
        self.assertEqual(retried["state"], "completed")
        self.assertEqual([item["attempts"] for item in retried["items"]], [2, 1, 1, 1])
        self.assertEqual(len(FakeClient.graphs), 4)

    def test_hybrid_waits_for_the_successful_refinement_and_keeps_shape_edges(self):
        profile = self.render.profile(None)
        profile.cloud_shape = profile.cloud_refine = True
        self.store.put_doc(profile)
        with mock.patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer):
            submitted = self.submit(candidates=2)
            done = self.fail_first(submitted)
        self.assertEqual(
            [i["state"] for i in done["items"]], ["failed", "skipped"] + ["complete"] * 6
        )
        self.assertEqual(
            [i["depends_on"] for i in done["items"]], [[], [0], [], [2], [3], [4], [3], [6]]
        )
        ep = self.store.get_episode(self.episode.id)
        source = ep.adopted("p01")
        self.assertEqual(source.stage, "draft")
        self.assertEqual(source.parameter_snapshot["candidate"], 1)
        for idx in (4, 6):
            request = done["items"][idx]["bound_input"]["request"]["requested"]
            linked = [ref["asset_id"] for ref in request["refs"] if ref["owner"] == "panel:p01"]
            self.assertEqual(linked, [source.asset_id])
