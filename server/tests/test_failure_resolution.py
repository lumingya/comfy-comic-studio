"""A resolution records the decision separately from the original provider failure."""

from mio_server.jobs import ExecError, ItemSpec
from mio_server.models import Episode, Panel, Series

from .api_harness import ApiCase
from .test_jobs import Recorder, drain


class FailureResolutionTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.series = self.ctx.store.create_series(Series(title="秋日"))
        self.episode = self.ctx.store.create_episode(
            Episode(
                series_id=self.series.id,
                order=0,
                title="落叶",
                panels=[Panel(id="p1", order=0), Panel(id="p2", order=1)],
            )
        )

        def execute(ctx):
            if ctx.idx == 0:
                return {"ok": True}
            ctx.mark_sent()
            raise ExecError(
                "HTTP 502 · 渠道服务暂时不可用。",
                kind="cloud_error",
                detail={"code": "server_error", "provider_code": "busy", "status": 502},
                sent=True,
            )

        self.executor = Recorder(execute)
        self.engine.register("cloud.render", self.executor)
        self.job_id = self.engine.submit(
            "cloud.render",
            [ItemSpec({"meta": {"panel_id": pid}}) for pid in ("p1", "p2")],
            owner=self.episode.id,
            max_retries=2,
        )["id"]
        second = drain(self.engine, self.job_id)["items"][1]
        self.assertEqual(second["state"], "uncertain")
        self.original = second["error"]

    def check_resolution(self, response, source):
        item = self.ok(response)["items"][1]
        self.assertEqual(item["state"], "failed")
        self.assertEqual(
            item["error"],
            {**self.original, "resolution": {"action": "failed", "source": source}},
        )
        self.assertEqual(self.executor.calls, 2)
        events = self.engine.events(self.job_id)
        self.assertEqual(
            next(e for e in events if e["type"] == "failed")["data"]["error"], item["error"]
        )
        overview = self.ok(
            self.client.get("/api/workshop/production", params={"series_ids": [self.series.id]})
        )
        self.assertEqual(
            overview[0]["jobs"][0]["items"][0]["error"],
            {"kind": "cloud_error", "message": self.original["message"]},
        )

    def test_public_api_resolution_preserves_second_frame_error(self):
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "fixture", "scopes": ["render"]}), 201
        )["token"]
        response = self.client.post(
            f"/api/v2/jobs/{self.job_id}/items/1/resolve",
            headers={"Authorization": f"Bearer {token}"},
            json={"action": "failed"},
        )
        self.check_resolution(response, "api_v2")

    def test_local_api_resolution_does_not_assume_a_human_operator(self):
        response = self.client.post(
            f"/api/jobs/{self.job_id}/items/1/resolve", json={"action": "failed"}
        )
        self.check_resolution(response, "local_api")

    def test_missing_original_uses_neutral_fallback(self):
        with self.engine.db:
            self.engine.db.execute(
                "UPDATE job_items SET error_json = NULL WHERE job_id = ? AND idx = 1",
                (self.job_id,),
            )
        error = self.engine.resolve(self.job_id, 1, "failed")["items"][1]["error"]
        self.assertEqual(error["kind"], "resolved_failed")
        self.assertIn("未记录原始错误", error["message"])
        self.assertEqual(error["resolution"]["source"], "internal")
