"""The candidate board can distinguish retained results from genuinely empty panels."""

from unittest.mock import patch

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, PanelOverrides, Series, Take

from .api_harness import ApiCase
from .test_compile_executor import FakeClient
from .test_jobs import Recorder, drain


class BoardStatusTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.book = self.ctx.store.create_series(Series(title="灯塔"))
        self.ep = self.ctx.store.create_episode(
            Episode(
                series_id=self.book.id,
                title="入夜",
                order=0,
                panels=[
                    Panel(id=p, order=i, overrides=PanelOverrides(raw_prompt="a lighthouse"))
                    for i, p in enumerate(("dock", "sea", "shore"))
                ],
            )
        )
        self.path = f"/api/episodes/{self.ep.id}/render-"

    def status(self):
        return self.ok(self.client.get(self.path + "status"))

    def test_retained_frames_are_visible_once_per_item_without_images_or_workflows(self):
        job = self.ctx.render.render(self.ep.id, ["dock"], candidates=2)
        with patch.object(
            self.engine.executors[job["kind"]], "on_complete", side_effect=OSError("disk full")
        ):
            drain(self.engine, job["id"])
        [retained] = self.status()
        self.assertEqual(retained["id"], job["id"])
        self.assertEqual([item["idx"] for item in retained["items"]], [0, 1])
        for item in retained["items"]:
            self.assertTrue(item["save_pending"])
            self.assertEqual(item["panel_id"], "dock")
            self.assertNotIn("input", item)
            self.assertNotIn("result", item)
        self.engine.replay_result(job["id"], 0)
        self.assertEqual([i["idx"] for i in self.status()[0]["items"]], [1])
        self.engine.replay_result(job["id"], 1)
        self.assertEqual(self.status(), [])
        self.assertEqual(len(FakeClient.graphs), 2)

    def test_pending_paused_uncertain_and_canceled_are_scoped_to_base_panels(self):
        def lost(_):
            raise ExecError("lost response", kind="cloud_error", sent=True)

        self.engine.register("cloud.render", Recorder(lost))

        def submit(**meta):
            return self.engine.submit(
                "cloud.render",
                [ItemSpec({"meta": {"panel_id": "sea", **meta}})],
                owner=self.ep.id,
            )

        job = submit()
        self.assertEqual(self.status()[0]["items"][0]["state"], "pending")
        self.engine.pause(job["id"])
        self.assertTrue(self.status()[0]["paused"])
        self.engine.resume(job["id"])
        drain(self.engine, job["id"])
        self.assertEqual(self.status()[0]["items"][0]["state"], "uncertain")
        self.engine.cancel(job["id"])
        submit(variant_id="v")
        submit(edit={"kind": "inpaint"})
        submit(stage="final")
        [original] = self.status()
        self.assertEqual(original["id"], job["id"])
        self.assertEqual(original["items"][0]["error"]["kind"], "canceled_after_send")

    def test_board_fill_preserves_candidate_count_and_skips_an_already_filled_panel(self):
        profile = self.ctx.store.get_doc("profile", "profile_default")
        profile.candidates = 2
        self.ctx.store.put_doc(profile)
        self.ctx.store.update_episode(
            self.ep.id, lambda ep: ep.takes.append(Take(panel_id="dock", asset_id="earlier"))
        )
        body = dict(
            series_id=self.book.id,
            panel_ids=["dock", "sea"],
            idempotency_key="fill",
            candidates=None,
        )
        receipt = self.ok(self.client.post(self.path + "missing", json=body))
        self.assertEqual(receipt["panel_ids"], ["sea"])
        self.assertEqual(self.ok(self.client.post(self.path + "missing", json=body)), receipt)
        job = self.drain(self.engine.get(receipt["job_id"]))
        self.assertEqual([it["state"] for it in job["items"]], ["complete", "complete"])
        self.assertEqual(len(FakeClient.graphs), 2)
        body["idempotency_key"] = "stale-tab"
        self.assertIsNone(self.ok(self.client.post(self.path + "missing", json=body))["job_id"])
        self.assertEqual(len(self.engine.list(owner=self.ep.id)), 1)
