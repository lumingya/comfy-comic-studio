"""Public v2 acceptance contracts for companion-diary panel references.

These use the real application and token scopes, with temporary workspaces and no
upstream rendering. Scheduler and byte-binding tests live with their own modules.
"""

from mio_server.models import Episode, Panel, PanelOverrides, Series, Take, TakeStatus

from .api_harness import ApiCase


class DiaryReferenceApiTests(ApiCase):
    def setUp(self):
        super().setUp()
        series = self.ctx.store.create_series(Series(title="Diary API acceptance"))
        self.episode = self.ctx.store.create_episode(
            Episode(
                series_id=series.id,
                title="A rainy afternoon",
                order=0,
                panels=[
                    Panel(id="opening", order=10, description="A quiet rain shower"),
                    Panel(
                        id="ending",
                        order=30,
                        overrides=PanelOverrides(raw_prompt="refer_image(1), the rain stops"),
                    ),
                ],
            )
        )
        token = self.ok(
            self.client.post(
                "/api/tokens",
                json={"name": "diary acceptance", "scopes": ["read", "write", "render"]},
            ),
            201,
        )["token"]
        self.headers = {"Authorization": f"Bearer {token}"}

    def submit(self, **body):
        return self.client.post(
            f"/api/v2/episodes/{self.episode.id}/render",
            headers=self.headers,
            json={"candidates": 1, **body},
        )

    def test_ordinal_uses_ordered_position_and_freezes_dag_in_public_v2(self):
        job = self.ok(self.submit(idempotency_key="diary-v2-ordinal"))
        self.assertEqual([item["depends_on"] for item in job["items"]], [[], [0]])
        downstream = job["items"][1]["input"]
        self.assertNotIn("refer_image(", downstream["meta"]["prompt"])
        self.assertTrue(job["items"][0]["input"]["meta"]["adopt_first"])
        replay = self.ok(self.submit(idempotency_key="diary-v2-ordinal"))
        self.assertEqual((replay["id"], replay["snapshot_sha"]), (job["id"], job["snapshot_sha"]))

    def test_invalid_reference_is_400_before_any_job_or_asset_compute(self):
        for prompt in ("refer_image(2)", "refer_image(99)", "refer_image(missing)"):
            with self.subTest(prompt=prompt):
                self.ctx.store.update_episode(
                    self.episode.id,
                    lambda ep: setattr(ep.panels[1].overrides, "raw_prompt", prompt),
                )
                response = self.submit()
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual(self.ctx.engine.list(), [])

    def test_excluded_unrendered_source_is_400_and_adopted_source_is_static(self):
        response = self.submit(panel_ids=["ending"])
        self.assertEqual(response.status_code, 400, response.text)
        self.assertEqual(self.ctx.engine.list(), [])
        # The planner freezes the selected asset identity; it need not read image bytes.
        self.ctx.store.update_episode(
            self.episode.id,
            lambda ep: ep.takes.append(
                Take(panel_id="opening", asset_id="diary-source", status=TakeStatus.adopted)
            ),
        )
        job = self.ok(self.submit(panel_ids=["ending"]))
        self.assertEqual(job["items"][0]["depends_on"], [])
        self.assertIn("diary-source", str(job["items"][0]["input"]["meta"]["refs"]))

    def test_render_scope_remains_required_for_reference_jobs(self):
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "read only", "scopes": ["read"]}),
            201,
        )["token"]
        self.headers = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self.submit().status_code, 403)
        self.assertEqual(self.ctx.engine.list(), [])
