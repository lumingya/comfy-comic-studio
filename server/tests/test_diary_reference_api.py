"""Public v2 acceptance contracts for companion-diary panel references.

These use the real application and token scopes, with temporary workspaces and no
upstream rendering. Scheduler and byte-binding tests live with their own modules.
"""

from mio_server.models import AssetRef, Episode, Panel, PanelOverrides, Series, Take, TakeStatus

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

    def test_preview_matches_adopted_references_and_slots_in_submitted_job(self):
        def prepare(ep):
            ep.takes.append(Take(panel_id="opening", asset_id="chosen", status=TakeStatus.adopted))
            panel = ep.panel("ending")
            panel.reference_mode = "manual"
            panel.references = [AssetRef(asset_id="palette")]
            panel.overrides.raw_prompt = "refer_image(1), rain, refer_image(opening)"

        self.ctx.store.update_episode(self.episode.id, prepare)
        preview = self.ok(self.client.get(f"/api/episodes/{self.episode.id}/panels/ending/prompt"))
        self.assertEqual(self.ctx.engine.list(), [])
        self.assertEqual([r["asset_id"] for r in preview["references"]], ["palette", "chosen"])
        for dialect in ("tags", "natural"):
            self.assertEqual(preview[dialect]["positive"].count("参考图2"), 2)
        job = self.ok(self.submit(panel_ids=["ending"]))
        self.assertEqual(preview["references"], job["items"][0]["input"]["meta"]["refs"])

    def test_preview_counts_pending_slots_without_exposing_internal_asset_placeholders(self):
        def prepare(ep):
            panel = ep.panel("ending")
            panel.reference_mode = "manual"
            panel.references = [AssetRef(asset_id=f"image-{i}") for i in range(10)]

        self.ctx.store.update_episode(self.episode.id, prepare)
        path = f"/api/episodes/{self.episode.id}/panels/ending/prompt"
        preview = self.ok(self.client.get(path))
        self.assertEqual(len(preview["references"]), 11)
        self.assertIn("参考图11", preview["tags"]["positive"])
        self.assertNotIn("__panel_ref:", str(preview))
        pending = preview["references"][-1]
        self.assertEqual(
            (pending["slot"], pending["asset_id"], pending["owner"]), (11, "", "panel:opening")
        )

        # A manual panel reference takes the first slot and deduplicates the same directive.
        self.ctx.store.update_episode(
            self.episode.id,
            lambda ep: ep.panel("ending").references.insert(0, AssetRef(panel_id="opening")),
        )
        preview = self.ok(self.client.get(path))
        self.assertEqual(len(preview["references"]), 11)
        self.assertEqual(preview["references"][0]["asset_id"], "")
        self.assertIn("参考图1,", preview["tags"]["positive"])
        self.assertEqual(self.ctx.engine.list(), [])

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
                preview = self.client.get(f"/api/episodes/{self.episode.id}/panels/ending/prompt")
                self.assertEqual(preview.status_code, 400, preview.text)
                self.assertEqual(preview.json()["detail"], response.json()["detail"])
                if prompt == "refer_image(2)":
                    self.assertIn("第 2 幕", preview.json()["detail"])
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
