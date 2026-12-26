"""A tail can redraw some frames without paying to redraw the ones that were empty."""

from unittest.mock import patch

from mio_server.jobs import ExecError
from mio_server.models import Episode, Panel, PanelOverrides, Series, Take
from mio_server.pipeline import cloud_jobs
from mio_server.settings import AppSettings

from .api_harness import ApiCase
from .test_compile_executor import FakeClient
from .test_jobs import drain
from .test_render_qa import FakeCloudRenderer, Harness


class GuardedRenderTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.ctx.store.put_doc(AppSettings(retry_count=0))
        series = self.ctx.store.create_series(Series(title="山径", status="draft"))
        episode = Episode(series_id=series.id, order=0, title="雨后")
        episode.panels = [
            Panel(id=f"p{i}", order=i, overrides=PanelOverrides(raw_prompt="a quiet road"))
            for i in range(2)
        ]
        self.eid = self.ctx.store.create_episode(episode).id
        self.path = f"/episodes/{self.eid}/render"
        self.tail = {
            "panel_ids": ["p0", "p1"],
            "expected_blank_ids": ["p1"],
            "adopt_first": True,
            "candidates": 1,
            "idempotency_key": "tail",
        }

    def submit(self, body, status=200):
        return self.ok(self.client.post("/api" + self.path, json=body), status)

    def assert_changed(self, body=None):
        jobs = self.engine.list(owner=self.eid)
        error = self.submit(body or self.tail, 409)
        self.assertEqual(error["kind"], "job_item_changed")
        self.assertNotIn("review_version", error)
        self.assertEqual(len(self.engine.list(owner=self.eid)), len(jobs))

    def other(self, panel="p1"):
        return self.submit({"panel_ids": [panel], "candidates": 1})

    def fail(self, job, *, uncertain=False):
        with patch.object(
            self.engine.executors[job["kind"]],
            "execute",
            side_effect=ExecError("lost" if uncertain else "declined", sent=uncertain),
        ):
            done = drain(self.engine, job["id"])
        self.assertEqual(done["state"], "blocked" if uncertain else "failed")

    def test_rejects_implicit_duplicate_or_variant_scopes(self):
        for invalid in (
            {"panel_ids": None},
            {"panel_ids": ["p0"]},
            {"expected_blank_ids": ["p1", "p1"]},
            {"expected_blank_ids": [" "]},
            {"variant_ids": ["winter"]},
        ):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.submit(self.tail | invalid, 400)["kind"], "invalid")
        self.submit(self.tail | {"expected_blank_ids": []}, 422)
        self.assertEqual(self.engine.list(owner=self.eid), [])

    def test_stale_selection_cannot_rerun_a_frame_already_queued_or_finished_on_either_api(self):
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "tail", "scopes": ["render"]}), 201
        )["token"]
        headers = {"Authorization": f"Bearer {token}"}
        before = self.other()
        self.engine.pause(before["id"])
        for pending in (True, False):
            if not pending:
                self.engine.resume(before["id"])
                self.drain(before)
            self.assert_changed()
            error = self.ok(
                self.client.post("/api/v2" + self.path, json=self.tail, headers=headers), 409
            )
            self.assertEqual(error["kind"], "job_item_changed")
        self.assertEqual(len(FakeClient.graphs), 1)
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)

    def test_stale_lock_and_removal_reject_the_whole_tail(self):
        self.ctx.store.update_episode(self.eid, lambda ep: setattr(ep.panel("p1"), "locked", True))
        self.assert_changed()
        self.ctx.store.update_episode(self.eid, lambda ep: ep.panels.pop())
        self.assert_changed()
        self.assertEqual(FakeClient.graphs, [])

    def test_changed_blank_never_prompts_to_resend_or_retries_a_rejection(self):
        original = self.other()
        self.fail(original, uncertain=True)
        self.assert_changed()
        self.engine.cancel(original["id"])
        self.assert_changed()
        self.assert_changed(self.tail | {"confirm_uncertain": True})
        self.engine.retry(original["id"], indexes=[0], confirm_uncertain=True)
        self.fail(original)
        self.assert_changed()
        self.assertEqual(FakeClient.graphs, [])

    def test_save_conflict_keeps_original_item_link(self):
        other = self.other()
        with patch.object(
            self.engine.executors[other["kind"]], "on_complete", side_effect=OSError("disk full")
        ):
            drain(self.engine, other["id"])
        error = self.submit(self.tail, 409)
        self.assertEqual(error["kind"], "draft_delivery_conflict")
        self.assertEqual(
            error["review"],
            {"job_id": other["id"], "index": 0, "frame_number": 2, "state": "failed"},
        )
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)

    def test_receipt_and_consent_are_bound_to_the_protected_subset(self):
        previous = self.other("p0")
        self.fail(previous, uncertain=True)
        self.engine.cancel(previous["id"])
        warning = self.submit(self.tail, 409)
        self.assertEqual(warning["frame_numbers"], [1])
        approved = self.tail | {
            "confirm_uncertain": True,
            "review_version": warning["review_version"],
        }
        self.assert_changed(approved | {"expected_blank_ids": None})
        accepted = self.submit(approved)
        self.assertEqual(accepted["snapshot"]["render_request"]["expected_blank_ids"], ["p1"])
        self.drain(accepted)
        self.assertEqual(self.submit(self.tail)["id"], accepted["id"])
        self.assertEqual(
            self.submit(self.tail | {"expected_blank_ids": None}, 409)["kind"], "conflict"
        )
        self.assertEqual(len(FakeClient.graphs), 2)

    def test_explicit_redraw_can_supply_a_blank_child_in_one_dependency_graph(self):
        self.fail(self.other("p0"))
        self.ctx.store.update_episode(
            self.eid,
            lambda ep: setattr(ep.panel("p1").overrides, "raw_prompt", "refer_image(1) sky"),
        )
        done = self.drain(self.submit(self.tail))
        self.assertEqual(done["items"][1]["depends_on"], [0])
        self.assertEqual([item["state"] for item in done["items"]], ["complete", "complete"])
        self.assertEqual(len(FakeClient.graphs), 2)

    def test_independent_failure_after_submission_only_skips_the_protected_item(self):
        held = self.submit(self.tail)
        self.engine.pause(held["id"])
        self.fail(self.other())
        self.engine.resume(held["id"])
        done = self.drain(held)
        first, second = done["items"]
        self.assertEqual((first["state"], second["state"]), ("complete", "skipped"))
        self.assertEqual(second["error"]["kind"], "panel_occupied")
        self.assertFalse(second["sent"])
        self.assertEqual(len(FakeClient.graphs), 1)

    def test_single_fill_rechecks_foreign_failures_and_new_candidates_before_dispatch(self):
        held = self.ctx.render.render(self.eid, ["p1"], only_missing=True, candidates=1)
        self.engine.pause(held["id"])
        self.fail(self.other())
        self.engine.resume(held["id"])
        [item] = self.drain(held)["items"]
        self.assertEqual(item["error"]["kind"], "panel_occupied")
        guarded = self.submit(self.tail | {"panel_ids": ["p0"], "expected_blank_ids": ["p0"]})
        self.ctx.store.update_episode(
            self.eid, lambda ep: ep.takes.append(Take(panel_id="p0", asset_id="late"))
        )
        [item] = self.drain(guarded)["items"]
        self.assertEqual(item["error"]["kind"], "panel_filled")
        self.assertEqual(FakeClient.graphs, [])


class GuardedCandidateTests(Harness):
    def test_own_candidates_and_local_refinement_can_complete_after_a_sibling_fails(self):
        profile = self.render.profile(None)
        profile.cloud_shape = profile.cloud_refine = True
        self.store.put_doc(profile)
        self.store.put_doc(AppSettings(retry_count=0))
        self.store.update_episode(
            self.episode.id,
            lambda ep: setattr(ep.panel("p02").overrides, "raw_prompt", "refer_image(1)"),
        )
        with patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer):
            job = self.render.render(
                self.episode.id, ["p01", "p02"], expected_blank_ids=["p02"], candidates=2
            )
            self.engine.set_window(job["id"], 1)
            executor = self.engine.executors[job["kind"]]
            real = executor.execute

            def execute(ctx):
                if ctx.idx == 4:
                    raise ExecError("declined", sent=False)
                return real(ctx)

            with patch.object(executor, "execute", execute):
                done = drain(self.engine, job["id"])
        self.assertEqual(
            [item["state"] for item in done["items"]],
            ["complete"] * 4 + ["failed", "skipped", "complete", "complete"],
        )

    def test_guarded_retry_uses_the_original_job(self):
        self.store.put_doc(AppSettings(retry_count=1))
        self.engine.retry_backoff = 0
        job = self.render.render(self.episode.id, ["p01"], expected_blank_ids=["p01"], candidates=1)
        executor = self.engine.executors[job["kind"]]
        real = executor.execute

        def execute(ctx):
            if ctx.attempt == 1:
                raise ExecError("transient", sent=False)
            return real(ctx)

        with patch.object(executor, "execute", execute):
            [item] = drain(self.engine, job["id"])["items"]
        self.assertEqual((item["state"], item["attempts"]), ("complete", 2))
        self.assertEqual(len(FakeClient.graphs), 1)
