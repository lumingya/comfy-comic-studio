"""Focused domain tests for reviewed, panel-scoped updates from changed presets."""

from __future__ import annotations

import copy
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI

from mio_server import workshop
from mio_server.album.build import caption
from mio_server.api import preset_sync as preset_sync_api
from mio_server.jobs import ItemSpec, JobConflict
from mio_server.models import (
    Dialogue,
    Episode,
    LetteringLayer,
    Panel,
    PanelOverrides,
    Preset,
    PresetEntry,
    Take,
    VariantSet,
)
from mio_server.pipeline.compiler import compile_panel
from mio_server.pipeline.lettering_text import resolve_lettering
from mio_server.pipeline.story import variant_series
from mio_server.pipeline.variables import table
from mio_server.preset_sync import (
    PresetSyncApply,
    apply_plan,
    preset_value_layer,
    preview_plan,
)
from mio_server.storage import Conflict

from .api_harness import ApiCase


def preset(preset_id: str, title: str, values: dict[str, str]) -> Preset:
    return Preset(
        id=preset_id,
        title=title,
        entries=[PresetEntry(key=key, value=value) for key, value in values.items()],
    )


def ref(ref_id: str, source_id: str, preset_id: str, title: str):
    return SimpleNamespace(
        id=ref_id,
        source_series_id=source_id,
        preset_id=preset_id,
        title=title,
    )


def panel(panel_id: str, order: int, **overrides):
    return SimpleNamespace(
        id=panel_id,
        order=order,
        description=f"面板 {order + 1} 的 {overrides.get('description', '手写提示词')}",
        preset_values={},
        overrides=SimpleNamespace(values=overrides.get("values", {})),
    )


def documents(*, panel_overrides=None, input_keys=None, variables=None):
    a_before = preset("p-a", "春色", {"hero": "旧衣", "palette": "琥珀"})
    b_before = preset("p-b", "夜景", {"hero": "深衣"})
    p1 = panel("panel-1", 0, values={"$palette": "手调色"})
    p2 = panel("panel-2", 1)
    if panel_overrides:
        p1.preset_values, p2.preset_values = copy.deepcopy(panel_overrides)
    source = SimpleNamespace(
        id="source-a", revision=4, title="春色工坊", kind="workshop", presets=[]
    )
    source.preset = preset("p-a", "春色", {"hero": "新衣", "palette": "夜蓝"})
    source.presets.append(source.preset)
    album = SimpleNamespace(
        id="album-1",
        revision=7,
        title="纸灯",
        kind="album",
        presets=[a_before, b_before],
        variables=variables or {"hero": "深衣", "palette": "琥珀"},
        preset_sources=[
            ref("ref-a", "source-a", "p-a", "春色"),
            ref("ref-b", "source-b", "p-b", "夜景"),
        ],
        preset_input_keys=input_keys or [],
    )
    episode = SimpleNamespace(
        id="episode-1",
        revision=9,
        series_id="album-1",
        title="第一话",
        panels=[p1, p2],
        ordered_panels=lambda: [p1, p2],
        takes=[SimpleNamespace(id="take-1", asset_id="asset-1")],
        model_copy=lambda deep=False: copy.deepcopy(episode),
    )
    return source, album, episode


class PresetSyncTests(unittest.TestCase):
    def setUp(self):
        self.source, self.album, self.episode = documents()

    def preview(self):
        values = {
            "panel-1": {"hero": "深衣", "palette": "手调色"},
            "panel-2": {"hero": "深衣", "palette": "琥珀"},
        }

        def effective(_album, item):
            return {**values[item.id], **item.preset_values.get("ref-a", {})}

        with patch(
            "mio_server.pipeline.variables.table",
            side_effect=effective,
        ):
            return preview_plan(self.source, self.source.preset, self.album, self.episode)

    def test_preview_resolves_multi_preset_shadowing_and_panel_hand_edits(self):
        preview = self.preview()
        diffs = {item.key: item for item in preview.variables}
        self.assertEqual(set(diffs), {"hero", "palette"})
        self.assertEqual(diffs["hero"].panels[0].reason, "被后续选中的预设覆盖")
        self.assertFalse(diffs["hero"].panels[1].applicable)
        self.assertEqual(diffs["palette"].panels[0].reason, "本幕有手动变量覆写，保持原值")
        self.assertEqual(diffs["palette"].panels[1].after, "夜蓝")
        self.assertTrue(diffs["palette"].panels[1].applicable)

    def test_preview_protects_assembly_inputs_and_album_level_manual_edits(self):
        self.album.preset_input_keys = ["palette"]
        self.album.variables = {"hero": "作者改过", "palette": "作者选的颜色"}
        preview = self.preview()
        diffs = {item.key: item for item in preview.variables}
        self.assertTrue(all(not item.applicable for item in diffs["hero"].panels))
        self.assertTrue(all(not item.applicable for item in diffs["palette"].panels))
        self.assertTrue(all("手动" in item.reason for item in diffs["palette"].panels))

    def test_runtime_layer_keeps_manual_series_values_above_source_overlays(self):
        self.album.presets = [self.album.presets[0]]
        self.album.preset_sources = [self.album.preset_sources[0]]
        self.episode.panels[1].preset_values = {"ref-a": {"palette": "夜蓝"}}
        preset_values, manual_keys = preset_value_layer(self.album, self.episode.panels[1])
        self.assertEqual(preset_values, {"hero": "旧衣", "palette": "夜蓝"})
        self.assertNotIn("palette", manual_keys)

        self.album.variables["palette"] = "作者后改"
        _, manual_keys = preset_value_layer(self.album, self.episode.panels[1])
        self.assertIn("palette", manual_keys)

    def test_repeated_preview_marks_already_synced_panels_as_unchanged(self):
        self.album.presets = [self.album.presets[0]]
        self.album.preset_sources = [self.album.preset_sources[0]]
        self.album.variables = {"hero": "旧衣", "palette": "琥珀"}
        self.episode.panels[1].preset_values = {"ref-a": {"palette": "夜蓝"}}
        preview = self.preview()
        diff = next(item for item in preview.variables if item.key == "palette")
        synced = next(item for item in diff.panels if item.panel_id == "panel-2")
        self.assertTrue(synced.applicable)
        self.assertFalse(synced.changed)
        self.assertIsNone(synced.reason)

    def test_preview_allows_new_variable_from_the_winning_preset_source(self):
        self.album.presets = [self.album.presets[0]]
        self.album.preset_sources = [self.album.preset_sources[0]]
        self.album.variables = {"hero": "旧衣", "palette": "琥珀"}
        self.source.preset.entries.append(PresetEntry(key="motif", value="纸灯"))
        preview = self.preview()
        diff = next(item for item in preview.variables if item.key == "motif")
        self.assertTrue(all(item.applicable for item in diff.panels))
        self.assertTrue(all(item.changed for item in diff.panels))

    def test_apply_changes_only_selected_panel_values_and_keeps_prompt_and_images(self):
        self.album.presets = [self.album.presets[0]]
        self.album.preset_sources = [self.album.preset_sources[0]]
        self.album.variables = {"hero": "旧衣", "palette": "琥珀"}
        preview = self.preview()
        first, second = self.episode.panels
        first.overrides.values = {}
        old_text = first.description
        old_takes = copy.deepcopy(self.episode.takes)
        changed = apply_plan(self.album, self.episode, preview, ["panel-2"], ["palette"])
        self.assertEqual([p.id for p in changed], ["panel-2"])
        self.assertEqual(first.preset_values, {})
        self.assertEqual(second.preset_values, {"ref-a": {"palette": "夜蓝"}})
        self.assertEqual(first.description, old_text)
        self.assertEqual(self.episode.takes, old_takes)
        self.assertEqual(self.album.presets[0].variables()["palette"], "琥珀")

    def test_apply_is_all_or_nothing_if_any_selected_cell_is_protected(self):
        preview = self.preview()
        before = copy.deepcopy(self.episode.panels)
        with self.assertRaises(Conflict):
            apply_plan(self.album, self.episode, preview, ["panel-1", "panel-2"], ["palette"])
        self.assertEqual(self.episode.panels, before)

    def test_public_routes_are_available_for_v1_v2_registration(self):
        paths = {route.path for route in preset_sync_api.router.routes}
        self.assertEqual(paths, {"/preset-sync/preview", "/preset-sync/apply"})
        app = FastAPI()
        app.include_router(preset_sync_api.router)
        self.assertEqual(
            set(app.openapi()["paths"]),
            {"/preset-sync/preview", "/preset-sync/apply"},
        )

    def test_apply_request_requires_revisions_and_an_explicit_range(self):
        request = PresetSyncApply(
            source_series_id="source-a",
            preset_id="p-a",
            album_id="album-1",
            episode_id="episode-1",
            expected_source_revision=4,
            expected_album_revision=7,
            expected_episode_revision=9,
            panel_ids=["panel-2"],
            variable_keys=["palette"],
        )
        self.assertEqual(request.panel_ids, ["panel-2"])
        self.assertEqual(request.variable_keys, ["palette"])
        self.assertFalse(request.skip_protected)

    def test_apply_sync_checks_revisions_and_saves_a_single_episode_snapshot(self):
        from mio_server.preset_sync import apply_sync

        source, album, episode = documents()

        class Store:
            saved = []

            def tx(self):
                return nullcontext()

            def get_series(self, series_id):
                return {source.id: source, album.id: album}[series_id]

            def get_episode(self, _episode_id):
                return episode

            def save_episode(self, updated, expected_revision):
                self.saved.append((updated, expected_revision))
                updated.revision += 1
                return updated

        class Engine:
            @staticmethod
            def operation_guard(_owners):
                return nullcontext()

        ctx = SimpleNamespace(store=Store(), engine=Engine())
        request = PresetSyncApply(
            source_series_id="source-a",
            preset_id="p-a",
            album_id="album-1",
            episode_id="episode-1",
            expected_source_revision=4,
            expected_album_revision=7,
            expected_episode_revision=9,
            panel_ids=["panel-2"],
            variable_keys=["palette"],
        )
        values = {
            "panel-1": {"hero": "深衣", "palette": "手调色"},
            "panel-2": {"hero": "深衣", "palette": "琥珀"},
        }
        with patch(
            "mio_server.pipeline.variables.table",
            side_effect=lambda _album, p: values[p.id],
        ):
            result = apply_sync(ctx, request)
        self.assertEqual(result.applied_panel_ids, ["panel-2"])
        self.assertEqual(result.applied_variable_keys, ["palette"])
        self.assertEqual(ctx.store.saved[0][1], 9)
        self.assertEqual(
            ctx.store.saved[0][0].panels[1].preset_values,
            {"ref-a": {"palette": "夜蓝"}},
        )

    def test_apply_sync_rejects_stale_previews_before_writing(self):
        from mio_server.preset_sync import apply_sync

        source, album, episode = documents()

        class Store:
            saved = False

            def tx(self):
                return nullcontext()

            def get_series(self, series_id):
                return {source.id: source, album.id: album}[series_id]

            def get_episode(self, _episode_id):
                return episode

            def save_episode(self, *_args, **_kwargs):
                self.saved = True

        class Engine:
            @staticmethod
            def operation_guard(_owners):
                return nullcontext()

        album.revision += 1
        request = PresetSyncApply(
            source_series_id="source-a",
            preset_id="p-a",
            album_id="album-1",
            episode_id="episode-1",
            expected_source_revision=4,
            expected_album_revision=7,
            expected_episode_revision=9,
            panel_ids=["panel-2"],
            variable_keys=["palette"],
        )
        store = Store()
        ctx = SimpleNamespace(store=store, engine=Engine())
        with self.assertRaises(Conflict):
            apply_sync(ctx, request)
        self.assertFalse(store.saved)

    def test_apply_sync_refuses_episodes_with_active_or_unresolved_jobs(self):
        from mio_server.preset_sync import apply_sync

        source, album, _episode = documents()

        class Store:
            saved = False

            def tx(self):
                return nullcontext()

            def get_series(self, series_id):
                return {source.id: source, album.id: album}[series_id]

            def get_episode(self, _episode_id):
                raise AssertionError("active work should be rejected before reading and saving")

            def save_episode(self, *_args, **_kwargs):
                self.saved = True

        class Engine:
            @staticmethod
            def operation_guard(owners):
                self.assertEqual(set(owners), {"source-a", "album-1", "episode-1"})
                raise JobConflict("work has active or unresolved jobs: job-1")

        request = PresetSyncApply(
            source_series_id="source-a",
            preset_id="p-a",
            album_id="album-1",
            episode_id="episode-1",
            expected_source_revision=4,
            expected_album_revision=7,
            expected_episode_revision=9,
            panel_ids=["panel-2"],
            variable_keys=["palette"],
        )
        store = Store()
        ctx = SimpleNamespace(store=store, engine=Engine())
        with self.assertRaises(JobConflict):
            apply_sync(ctx, request)
        self.assertFalse(store.saved)


class PresetSyncIntegrationTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.store = self.ctx.store
        self.source = workshop.ensure_workshop(self.store, self.ctx.legacy_root)
        self.source.presets = [
            preset(
                "a",
                "初夏",
                {
                    "color": "红",
                    "shape": "圆",
                    "light": "晴",
                    "hero": "松",
                    "time": "晨",
                    "place": "家",
                    "retired": "留存",
                },
            ),
            preset("b", "主角", {"hero": "竹"}),
        ]
        self.store.save_series(self.source)
        board = self.store.list_episodes(self.source.id)[0]
        board.panels = [
            Panel(
                order=order,
                description=f"第 {order + 1} 幕",
                overrides=PanelOverrides(
                    raw_prompt="手写 {color} {shape} {hero} {time} {place}",
                    values=values,
                ),
                dialogues=[Dialogue(text="看，{color}色的灯。")],
            )
            for order, values in enumerate(
                [{"$color": "紫"}, {"$shape": "方"}, {"$color": "白", "$shape": "弯"}, {}]
            )
        ]
        self.store.save_episode(board)
        self.album, self.episode = workshop.assemble(
            self.store, board.id, ["a", "b"], "纸灯", variables={"time": "晨"}
        )
        self.ids = [p.id for p in self.episode.panels]
        self.episode.takes = [Take(panel_id=self.ids[1], asset_id="accepted", status="adopted")]
        self.store.save_episode(self.episode)
        self.other = self.store.create_episode(
            Episode(
                series_id=self.album.id,
                order=1,
                title="第二话",
                panels=[
                    Panel(order=0, overrides=PanelOverrides(raw_prompt="次日 {color} {shape}"))
                ],
            )
        )
        self.source.presets[0] = preset(
            "a",
            "初夏",
            {
                "color": "蓝",
                "shape": "扁",
                "light": "雨",
                "hero": "梅",
                "time": "晚",
                "place": "海",
            },
        )
        self.store.save_series(self.source)

    def preview(self, episode=None, preset_id="a"):
        body = {
            "source_series_id": self.source.id,
            "preset_id": preset_id,
            "album_id": self.album.id,
            "episode_id": (episode or self.episode).id,
        }
        return self.ok(self.client.post("/api/preset-sync/preview", json=body))

    def request(self, preview, keys, ids, **options):
        return {
            **{
                key: preview[key]
                for key in ("source_series_id", "preset_id", "album_id", "episode_id")
            },
            **{
                f"expected_{name}_revision": preview[f"{name}_revision"]
                for name in ("source", "album", "episode")
            },
            "variable_keys": keys,
            "panel_ids": ids,
            **options,
        }

    def apply(self, body, status=200):
        return self.ok(self.client.post("/api/preset-sync/apply", json=body), status)

    def compiled(self, episode):
        album = self.store.get_series(self.album.id)
        return [compile_panel(album, episode, p, seed=0) for p in episode.ordered_panels()]

    def test_assembled_work_updates_only_eligible_pairs_across_selected_panels(self):
        self.ok(
            self.client.patch(
                f"/api/series/{self.album.id}",
                json={"variables": {**self.album.variables, "place": "手改地点"}},
            )
        )
        original_album = self.store.get_series(self.album.id)
        ids = self.ids[:3]
        self.apply(self.request(self.preview(), ["light"], ids))
        before = self.store.get_episode(self.episode.id)
        preview = self.preview()
        diffs = {item["key"]: item for item in preview["variables"]}
        self.assertEqual(diffs["color"]["panels"][0]["reason_code"], "panel_edit")
        self.assertEqual(diffs["hero"]["reason_code"], "later_preset")
        self.assertEqual(diffs["time"]["reason_code"], "assembly_input")
        self.assertEqual(diffs["place"]["reason_code"], "album_edit")
        self.assertEqual(diffs["retired"]["reason_code"], "removed")
        self.assertFalse(diffs["light"]["panels"][0]["changed"])
        body = self.request(preview, list(diffs), ids)
        self.apply(body, 409)
        self.assertEqual(self.store.get_episode(self.episode.id), before)
        result = self.apply({**body, "skip_protected": True})
        self.assertEqual(result["applied_panel_ids"], ids[:2])
        self.assertEqual(result["applied_variable_keys"], ["color", "shape"])
        self.assertEqual(result["episode_revision"], before.revision + 1)
        saved = self.store.get_episode(self.episode.id)
        self.assertEqual(saved.revision, result["episode_revision"])
        self.assertEqual(saved.takes, before.takes)
        self.assertEqual(saved.panels[2:], before.panels[2:])
        for panel, old in zip(saved.panels, before.panels, strict=True):
            self.assertEqual(panel.overrides, old.overrides)
            self.assertEqual(panel.dialogues, old.dialogues)
        self.assertEqual(self.store.get_series(self.album.id), original_album)
        self.assertEqual(self.store.get_series(self.source.id), self.source)
        compiled = self.compiled(saved)
        self.assertEqual(
            [p.positive for p in compiled],
            [
                "手写 紫 扁 竹 晨 手改地点",
                "手写 蓝 方 竹 晨 手改地点",
                "手写 白 弯 竹 晨 手改地点",
                "手写 红 圆 竹 晨 手改地点",
            ],
        )
        self.assertEqual(compiled[1].lettering_texts, ["看，蓝色的灯。"])
        self.apply(self.request(self.preview(), list(diffs), ids, skip_protected=True), 409)
        self.assertEqual(self.store.get_episode(self.episode.id), saved)
        self.assertEqual(self.store.get_episode(self.other.id), self.other)
        self.assertEqual(self.compiled(self.other)[0].positive, "次日 红 圆")
        other = self.preview(self.other)
        self.apply(self.request(other, ["shape"], other["panel_ids"]))
        other_saved = self.store.get_episode(self.other.id)
        self.assertEqual(self.compiled(other_saved)[0].positive, "次日 红 扁")
        self.assertEqual(self.store.get_episode(self.episode.id), saved)

    def test_variant_restoring_frozen_color_wins_in_prompt_caption_and_saved_lettering(self):
        self.apply(self.request(self.preview(), ["color", "shape"], [self.ids[3]]))
        episode = self.store.get_episode(self.episode.id)
        panel = episode.panels[3]
        variant = VariantSet(name="红灯", variables={"color": "红"})
        album = self.store.get_series(self.album.id)
        album.variants.append(variant)
        original = album.model_copy(deep=True)
        compiled = compile_panel(album, episode, panel, variant=variant, seed=0)
        projected = variant_series(album, variant.id)
        self.assertEqual(compiled.lettering_texts, ["看，红色的灯。"])
        self.assertEqual(table(projected, panel)["color"], "红")
        self.assertEqual(table(projected, panel)["shape"], "扁")
        self.assertEqual(table(projected, episode.panels[0])["color"], "紫")
        self.assertEqual(
            compile_panel(projected, episode, panel, seed=0).positive, compiled.positive
        )
        self.assertEqual(caption(projected, panel), compiled.lettering_texts[0])
        episode.strip.lettering = [
            LetteringLayer(
                panel_id=panel.id,
                text="旧值",
                source_text=panel.dialogues[0].text,
                box=(0, 0, 100, 50),
            )
        ]
        resolve_lettering(projected, episode, episode.strip, variant.id)
        self.assertEqual(episode.strip.lettering[0].text, compiled.lettering_texts[0])
        self.assertEqual(variant_series(projected, variant.id), projected)
        self.assertEqual(album, original)
        self.assertEqual(caption(album, panel), "看，蓝色的灯。")

    def test_new_preset_key_reaches_workflow_slots_on_selected_panels(self):
        from mio_server.pipeline.render import panel_values

        self.source.presets[0].entries.append(PresetEntry(key="mist", value="{color}雾"))
        self.store.save_series(self.source)
        self.apply(self.request(self.preview(), ["mist"], [self.ids[1]]))
        episode = self.store.get_episode(self.episode.id)
        self.assertEqual(panel_values(self.album, episode.panels[1])["var.mist"], "红雾")
        self.assertNotIn("var.mist", panel_values(self.album, episode.panels[3]))

    def test_reverted_source_and_new_key_on_later_preset_respect_panel_scope(self):
        ids = [self.ids[1]]
        self.apply(self.request(self.preview(), ["color"], ids))
        color = self.source.presets[0].entries[0]
        color.value = "红"
        self.store.save_series(self.source)
        reverted = self.preview()
        diff = next(item for item in reverted["variables"] if item["key"] == "color")
        self.assertEqual(diff["panels"][1]["before"], "蓝")
        self.assertEqual(diff["panels"][1]["after"], "红")
        self.assertFalse(diff["panels"][3]["changed"])
        self.apply(self.request(reverted, ["color"], ids))
        self.assertNotIn("color", [item["key"] for item in self.preview()["variables"]])
        self.source.presets[1].entries.append(PresetEntry(key="color", value="绿"))
        color.value = "金"
        self.store.save_series(self.source)
        self.apply(self.request(self.preview(preset_id="b"), ["color"], ids))
        current = self.preview()
        diff = next(item for item in current["variables"] if item["key"] == "color")
        self.assertEqual(diff["panels"][1]["reason_code"], "later_preset")
        self.assertTrue(diff["panels"][3]["applicable"])
        result = self.apply(self.request(current, ["color"], self.ids, skip_protected=True))
        self.assertEqual(result["applied_panel_ids"], self.ids[3:])
        compiled = self.compiled(self.store.get_episode(self.episode.id))
        self.assertIn("手写 绿 方", compiled[1].positive)
        self.assertIn("手写 金 圆", compiled[3].positive)

    def test_skip_never_bypasses_selection_validation_stale_revisions_or_active_work(self):
        body = self.request(self.preview(), ["color"], self.ids, skip_protected=True)
        for field, value in (
            ("panel_ids", [self.ids[1], self.other.panels[0].id]),
            ("panel_ids", [self.ids[1]] * 2),
            ("variable_keys", ["color", "missing"]),
            ("variable_keys", ["color"] * 2),
        ):
            with self.subTest(field=field, value=value):
                self.apply({**body, field: value}, 400)
        for name in ("source", "album", "episode"):
            with self.subTest(name=name):
                field = f"expected_{name}_revision"
                self.apply({**body, field: body[field] + 1}, 409)
        self.assertEqual(self.store.get_episode(self.episode.id), self.episode)
        self.ctx.engine.submit("test", [ItemSpec({})], owner=self.episode.id, paused=True)
        self.apply(body, 409)
        self.assertEqual(self.store.get_episode(self.episode.id), self.episode)

    def test_conflict_after_save_rolls_back_every_panel_and_the_revision(self):
        body = self.request(self.preview(), ["color", "shape"], self.ids, skip_protected=True)
        save = self.store.save_episode

        def fail_after_save(*args, **kwargs):
            save(*args, **kwargs)
            raise Conflict("写入中断")

        with patch.object(self.store, "save_episode", side_effect=fail_after_save):
            self.apply(body, 409)
        self.assertEqual(self.store.get_episode(self.episode.id), self.episode)
        self.apply(body)
        self.apply(body, 409)
        self.assertEqual(
            self.store.get_episode(self.episode.id).revision, self.episode.revision + 1
        )


if __name__ == "__main__":
    unittest.main()
