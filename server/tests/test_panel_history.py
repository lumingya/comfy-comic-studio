"""Panel history covers one draft, its primary selection and its local lettering."""

from unittest.mock import patch

from mio_server.checkpoints import Checkpoints
from mio_server.jobs import ItemSpec
from mio_server.models import AssetRef, Episode, LetteringLayer, Panel, Series, Take, TakeStatus

from .api_harness import ApiCase


class PanelHistoryTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.store = self.ctx.store
        self.work = self.store.create_series(Series(title="连载"))
        ep = Episode(
            series_id=self.work.id,
            title="第一话",
            order=0,
            panels=[Panel(id="a", order=0, description="开场"), Panel(id="b", order=1)],
        )
        ep.strip.panel_boxes = {"a": (10, 10, 400, 200)}
        ep.strip.lettering = [
            LetteringLayer(id="free", text="标题", box=(1, 1, 80, 25)),
            LetteringLayer(
                id="a1", panel_id="a", text="台词", box=(20, 20, 90, 50), tail_to=(60, 80)
            ),
            LetteringLayer(id="b1", panel_id="b", text="下一幕", box=(50, 550, 90, 580)),
        ]
        self.first = Take(
            id="old", panel_id="a", asset_id=self.ctx.assets.put(b"old").id, status="adopted"
        )
        self.new = Take(
            id="new", panel_id="a", asset_id=self.ctx.assets.put(b"new").id, status="adopted"
        )
        ep.takes = [self.first]
        self.ep = self.store.create_episode(ep)
        self.url = f"/api/episodes/{ep.id}/panels/a"
        self.checkpoints = Checkpoints(self.ctx, ep.id)

    def restore(self, revision=0, expected=1):
        return self.client.post(
            self.url + "/restore", json={"revision": revision, "expected_revision": expected}
        )

    def test_history_collapses_only_unrelated_saves_without_decoding_all_episodes(self):
        ep = self.store.get_episode(self.ep.id)
        ep.takes[0].status = TakeStatus.candidate
        ep.takes.append(self.new)
        self.store.save_episode(ep)
        ep.strip.lettering[1].box = (23, 30, 95, 50)
        self.store.save_episode(ep)
        ep.strip.lettering[1].text = "改台词"
        self.store.save_episode(ep)
        ep.strip.lettering.pop(1)
        ep.take("new").status = TakeStatus.candidate
        self.store.save_episode(ep)
        ep.panel("b").description = "改动另一幕"
        ep.strip.lettering[-1].text = "其他气泡"
        ep.takes.append(
            self.new.model_copy(
                update={"id": "v", "variant_id": "variant", "status": TakeStatus.adopted}
            )
        )
        self.store.save_episode(ep)
        with (
            patch.object(self.store, "episode_snapshots", side_effect=AssertionError),
            patch.object(self.store, "get_episode", side_effect=AssertionError),
        ):
            history = self.ok(self.client.get(self.url + "/history"))
        self.assertEqual([v["revision"] for v in history], [4, 3, 2, 1, 0])
        self.assertEqual([v["lettering_count"] for v in history], [0, 1, 1, 1, 1])
        self.assertEqual(
            [v["asset_id"] for v in history],
            [None, self.new.asset_id, self.new.asset_id, self.new.asset_id, self.first.asset_id],
        )
        self.assertEqual(history[0]["created_at"], self.store.episode_snapshot(ep.id, 4)[0])
        self.assertTrue(all(v["episode_revision"] == ep.revision for v in history))
        self.assertEqual([v["take_id"] for v in history], [None, "new", "new", "new", "old"])
        self.assertEqual(history[-1]["panel_box"], [10, 10, 400, 200])
        self.assertEqual(history[1]["lettering"][0]["text"], "改台词")
        self.assertEqual(history[2]["lettering"][0]["box"], [23, 30, 95, 50])
        self.assertEqual(history[3]["lettering"][0]["box"], [20, 20, 90, 50])
        self.assertTrue(all(layer["panel_id"] == "a" for v in history for layer in v["lettering"]))

    def test_history_uses_active_prompt_and_distinguishes_a_moved_panel_with_fixed_bubbles(self):
        ep = self.store.get_episode(self.ep.id)
        ov = ep.panel("a").overrides
        ov.raw_prompt = ""
        ov.append_prompt = "not in use"
        self.store.save_episode(ep)
        ep.strip.panel_boxes["a"] = (10, 40, 400, 230)
        self.store.save_episode(ep)
        ov.raw_prompt = "rain and dusk"
        self.store.save_episode(ep)
        ep.panel("b").description = "另一格"
        self.store.save_episode(ep)
        history = self.ok(self.client.get(self.url + "/history"))
        self.assertEqual([v["prompt"] for v in history], ["rain and dusk", "", "", ""])
        self.assertEqual([v["revision"] for v in history], [3, 2, 1, 0])
        self.assertEqual([v["panel_box"][1] for v in history], [40, 40, 10, 10])
        self.assertEqual(history[0]["episode_revision"], 4)

    def test_history_requires_a_live_episode(self):
        ep = self.store.get_episode(self.ep.id)
        ep.deleted_at = "2026-12-15T00:00:00+00:00"
        self.store.save_episode(ep)
        self.assertEqual(self.client.get(self.url + "/history").status_code, 404)
        self.assertEqual(
            self.client.get("/api/episodes/no-such-episode/panels/a/history").status_code, 404
        )

    def test_restore_preserves_position_siblings_variants_new_takes_and_original_draft(self):
        ep = self.store.get_episode(self.ep.id)
        ep.panel("a").order, ep.panel("b").order = 1, 0
        ep.panel("a").description = "新内容"
        ep.panel("b").description = "已修改"
        ep.strip.panel_boxes["a"] = (30, 410, 420, 600)
        ep.strip.lettering[1].text = "新台词"
        ep.strip.lettering[-1].text = "保留"
        ep.take("old").status = TakeStatus.rejected
        ep.take("old").score = 0.9
        ep.takes.extend(
            [
                self.new,
                self.new.model_copy(update={"id": "v", "variant_id": "variant"}),
                self.new.model_copy(update={"id": "b", "panel_id": "b"}),
            ]
        )
        self.store.save_episode(ep)
        with patch.object(self.store, "episode_snapshots", side_effect=AssertionError):
            restored = Episode.model_validate(self.ok(self.restore()))
        self.assertEqual(restored.revision, 2)
        self.assertEqual(restored.panel("a").order, 1)
        self.assertEqual(restored.panel("a").description, "开场")
        self.assertEqual(restored.panel("b"), ep.panel("b"))
        self.assertEqual(restored.adopted("a").id, "old")
        self.assertEqual(restored.adopted("a").score, 0.9)
        self.assertEqual(restored.take("new").status, TakeStatus.candidate)
        self.assertEqual(restored.takes[-2:], ep.takes[-2:])
        self.assertEqual(restored.strip.panel_boxes, ep.strip.panel_boxes)
        layers = restored.strip.lettering
        self.assertEqual([layer.text for layer in layers], ["标题", "台词", "保留"])
        self.assertEqual(layers[1].box, (40, 420, 110, 450))
        self.assertEqual(layers[1].tail_to, (80, 480))
        (protection,) = self.checkpoints.list(self.work.id)
        self.assertEqual((protection.name, protection.kind), ("回退第 2 幕前", "pre_restore"))
        self.assertEqual(self.checkpoints.get(self.work.id, protection.id).snapshot.episodes, [ep])
        self.checkpoints.restore(self.work.id, protection.id, self.checkpoints.head(self.work.id))
        self.assertEqual(self.store.get_episode(ep.id).adopted("a").id, "new")

    def test_restores_removed_selection_and_layers_then_can_return_to_empty(self):
        ep = self.store.get_episode(self.ep.id)
        ep.takes.clear()
        ep.strip.lettering.pop(1)
        self.store.save_episode(ep)
        restored = Episode.model_validate(self.ok(self.restore()))
        self.assertEqual(restored.adopted("a"), self.first)
        self.assertEqual([layer.id for layer in restored.strip.lettering], ["free", "b1", "a1"])
        empty = Episode.model_validate(self.ok(self.restore(revision=1, expected=2)))
        self.assertIsNone(empty.adopted("a"))
        self.assertEqual(empty.take("old").status, TakeStatus.candidate)
        self.assertEqual(empty.strip.lettering, ep.strip.lettering)

    def assert_blocked(self, ep, reason):
        error = self.ok(self.restore(expected=ep.revision), 409)
        self.assertIn(reason, error["detail"])
        self.assertEqual(self.store.get_episode(ep.id), ep)
        self.assertEqual(self.checkpoints.list(self.work.id), [])

    def test_missing_saved_asset_and_take_or_layer_id_conflicts_are_atomic(self):
        ep = self.store.get_episode(self.ep.id)
        ep.takes = [self.new.model_copy(update={"id": "old"})]
        self.assert_blocked(self.store.save_episode(ep), "采用图")
        ep.takes = [self.new]
        ep.strip.lettering[1].panel_id = "b"
        self.assert_blocked(self.store.save_episode(ep), "文字图层")
        ep.strip.lettering.pop(1)
        self.ctx.assets.path(self.first.asset_id).unlink()
        self.assert_blocked(self.store.save_episode(ep), self.first.asset_id)

    def test_restore_rejects_cycle_through_adopted_image_and_keeps_live_draft(self):
        ep = self.store.get_episode(self.ep.id)
        ep.panel("a").description = "开场 refer_image(2)"
        self.store.save_episode(ep)
        ep.panel("a").description = "新开场"
        ep.panel("b").reference_mode = "manual"
        ep.panel("b").references = [AssetRef(panel_id="a")]
        self.store.save_episode(ep)
        error = self.ok(self.restore(revision=1, expected=ep.revision), 409)
        self.assertIn("循环依赖", error["detail"])
        self.assertEqual(self.store.get_episode(ep.id), ep)
        self.assertEqual(self.checkpoints.list(self.work.id), [])

    def test_no_cross_episode_restore_even_with_same_panel_id_and_revision(self):
        other = self.store.create_episode(
            Episode(
                series_id=self.work.id,
                order=1,
                title="第二话",
                panels=[Panel(id="a", order=0, description="其他话")],
            )
        )
        ep = self.store.save_episode(self.ep.model_copy(deep=True))
        with self.store.tx() as db:
            db.execute(
                "UPDATE episode_snapshots SET payload_json = ? WHERE episode_id = ? AND revision = 0",
                (other.model_dump_json(), ep.id),
            )
        self.assert_blocked(ep, "不属于当前话")
        history = self.ok(self.client.get(self.url + "/history"))
        self.assertEqual([v["revision"] for v in history], [1])
        self.assertEqual(self.store.get_episode(other.id), other)

    def test_stale_revision_failed_write_or_busy_episode_leaves_no_protection(self):
        ep = self.store.update_episode(self.ep.id, lambda ep: setattr(ep, "title", "新版"))
        self.ok(self.restore(expected=0), 409)
        self.assertEqual(self.checkpoints.list(self.work.id), [])
        with patch.object(self.store, "save_episode", side_effect=ValueError("failed")):
            self.ok(self.restore(), 400)
        self.assertEqual(self.checkpoints.list(self.work.id), [])
        self.ctx.engine.submit("test", [ItemSpec({})], owner=ep.id, paused=True)
        self.assert_blocked(ep, "active or unresolved jobs")
