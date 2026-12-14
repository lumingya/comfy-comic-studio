"""Preview and queued requests share model lettering without contacting a provider."""

import unittest
from types import SimpleNamespace

from mio_server.models import Character, Dialogue, Episode, Panel, Series, VariantSet
from mio_server.pipeline.compiler import preview
from mio_server.pipeline.draft_guard import draft_stamp, panel_values
from mio_server.pipeline.providers import ImageChannel
from mio_server.render_models import CloudRecipe, RenderProfile

from .test_render_qa import Harness

FLARE = {"kind": "chat_image", "model": "gpt-image-2.6-flare"}


class ModelLetteringTests(unittest.TestCase):
    def setUp(self):
        self.series = Series(title="雨夜", variables={"name": "小鹿"})
        self.series.bible.characters = [Character(id="girl", name="鹿鹿", age=25)]
        self.panel = Panel(
            order=0,
            dialogues=[
                Dialogue(text="是{name}！", speaker_id="girl"),
                Dialogue(text="雨停了。", kind="narration"),
                Dialogue(text="叮！", kind="sfx"),
            ],
        )
        self.episode = Episode(
            series_id=self.series.id, title="第一话", order=0, panels=[self.panel]
        )
        self.profile = RenderProfile(
            name="云",
            cloud_shape=True,
            cloud_recipe=CloudRecipe(**FLARE),
            quality_tags=["custom quality"],
            negative_tags=["custom negative"],
        )

    def test_auto_mode_matches_only_the_selected_chat_image_model(self):
        for kind, model, expected in (
            ("chat_image", FLARE["model"], "model"),
            ("openai_images", FLARE["model"], "local"),
            ("chat_image", "gpt-image-2.6-flare-other", "local"),
            ("chat_image", "other", "local"),
        ):
            with self.subTest(kind=kind, model=model):
                self.profile.cloud_recipe = CloudRecipe(kind=kind, model=model)
                result = preview(self.series, self.episode, self.panel, profile=self.profile)
                for block in (result, result["tags"], result["natural"]):
                    self.assertEqual(block["lettering_mode"], expected)
                    self.assertEqual(block["lettering_texts"], ["是小鹿！", "雨停了。", "叮！"])
                for dialect in ("tags", "natural"):
                    prompt = result[dialect]["positive"]
                    self.assertEqual("是小鹿！" in prompt, expected == "model")
                    if expected == "model":
                        self.assertIn("鹿鹿", prompt)
                        self.assertIn("旁白", prompt)
                        self.assertIn("叮！", prompt)
                        self.assertNotIn("Absolutely no text", prompt)
                self.assertEqual(
                    "Absolutely no text" in result["natural"]["positive"], expected == "local"
                )

    def test_raw_overrides_omit_unused_fields_and_preserve_authored_variables_and_references(self):
        previous = Panel(order=0)
        self.panel.order = 1
        self.episode.panels.insert(0, previous)
        self.panel.overrides.raw_prompt = "  {name}  refer_image(1)  "
        self.panel.overrides.raw_negative = "不要{name}"
        self.panel.description = "refer_image(99)"
        self.panel.overrides.append_prompt = "refer_image(98)"
        self.episode.lettering_mode = "local"
        variant = VariantSet(name="测试", variables={"name": "小雪"})
        result = preview(self.series, self.episode, self.panel, variant, profile=self.profile)
        for dialect in ("tags", "natural"):
            self.assertEqual(result[dialect]["positive"], "  小雪  参考图1  ")
            self.assertEqual(result[dialect]["negative"], "不要小雪")
        self.panel.lettering_mode = "model"
        self.panel.overrides.raw_negative = None
        result = preview(self.series, self.episode, self.panel, variant, profile=self.profile)
        for dialect in ("tags", "natural"):
            self.assertTrue(result[dialect]["positive"].startswith("  小雪  参考图1  \n"))
            self.assertIn("是小雪！", result[dialect]["positive"])
            self.assertNotIn("custom quality", result[dialect]["positive"])
            self.assertEqual(result[dialect]["negative"], "")
            self.assertEqual(result[dialect]["lettering_mode"], "model")
        self.assertEqual(self.panel.dialogues[0].text, "是{name}！")

    def test_explicit_local_override_and_no_dialogue_keep_raw_text_untouched(self):
        self.episode.lettering_mode = "model"
        self.panel.lettering_mode = "local"
        self.panel.overrides.raw_prompt = "原文"
        local = preview(self.series, self.episode, self.panel, profile=self.profile)
        self.assertEqual(local["lettering_mode"], "local")
        self.assertEqual(local["tags"]["positive"], "原文")
        self.panel.lettering_mode = None
        self.panel.dialogues = []
        model = preview(self.series, self.episode, self.panel)
        self.assertEqual(model["lettering_mode"], "model")
        self.assertEqual(model["lettering_texts"], [])
        self.assertEqual(model["natural"]["positive"], "原文")


class ModelLetteringJobTests(Harness):
    def setUp(self):
        super().setUp()
        self.series = self.store.update_series(
            self.series.id, lambda s: s.variables.update(name="鹿")
        )

        def write(ep):
            panel = ep.panel("p02")
            panel.overrides.raw_prompt = "雨夜"
            panel.dialogues = [Dialogue(text="你好，{name}！")]

        self.episode = self.store.update_episode(self.episode.id, write)

    def test_auto_cloud_lettering_only_tracks_speakers_of_visible_lines(self):
        profile = self.render.profile(None)
        profile.cloud_shape = True
        self.store.put_doc(profile)
        self.render.cloud_backend = lambda _: SimpleNamespace(
            channel=ImageChannel(id="ink", **FLARE)
        )
        self.store.update_series(self.series.id, lambda s: s.variables.update(silent="  "))
        for line, stale in (("{name}", True), ("{silent}", False)):
            with self.subTest(line=line):
                self.store.update_episode(
                    self.episode.id,
                    lambda ep: setattr(
                        ep.panel("p02"), "dialogues", [Dialogue(text=line, speaker_id="lin")]
                    ),
                )
                job = self.render.render(self.episode.id, ["p02"], candidates=1, adopt_first=True)
                meta = job["items"][0]["input"]["meta"]
                self.assertEqual(meta["lettering_mode"], "model")
                self.store.update_series(
                    self.series.id,
                    lambda s: setattr(
                        s.bible.character("lin"), "name", "夏夏" if stale else "小夏"
                    ),
                )
                self.render.apply_result(job, job["items"][0], {"images": [{"asset_id": "ink"}]})
                ep = self.store.get_episode(self.episode.id)
                self.assertEqual(ep.takes[-1].parameter_snapshot["previous_draft"], stale)
                self.assertEqual(ep.adopted("p02") is None, stale)

    def test_adopted_take_and_its_edits_keep_the_rendered_lines_after_script_changes(self):
        self.store.update_episode(
            self.episode.id, lambda ep: setattr(ep, "lettering_mode", "model")
        )
        job = self.render.render(self.episode.id, ["p02"], candidates=1, adopt_first=True)
        take = self.run_job(job).adopted("p02")
        self.assertIsNotNone(take)
        self.assertEqual(take.parameter_snapshot["lettering_mode"], "model")
        self.assertEqual(take.parameter_snapshot["lettering_texts"], ["你好，鹿！"])
        self.assertEqual(
            take.parameter_snapshot["draft_stamp"], job["items"][0]["input"]["meta"]["draft_stamp"]
        )

        def change(ep):
            ep.lettering_mode = "local"
            ep.panel("p02").dialogues = [Dialogue(text="下一版")]

        self.store.update_episode(self.episode.id, change)
        for follow_up in (
            self.render.edit(self.episode.id, take.id, "edit", {"instruction": "改为蓝色"}),
            self.render.finalize(self.episode.id),
        ):
            meta = follow_up["items"][0]["input"]["meta"]
            self.assertEqual(meta["lettering_mode"], "model")
            self.assertEqual(meta["lettering_texts"], ["你好，鹿！"])
            self.assertTrue(meta["draft_stamp"])

    def test_cloud_route_is_frozen_once_and_refinement_preserves_model_texts(self):
        profile = self.render.profile(None)
        profile.cloud_shape = True
        profile.cloud_refine = True
        self.store.put_doc(profile)
        self.render.cloud_backend = lambda _: SimpleNamespace(
            channel=ImageChannel(id="ink", **FLARE)
        )
        job = self.render.render(self.episode.id, ["p02"], candidates=1)
        item = job["items"][0]["input"]
        panel = self.episode.panel("p02")
        expected = preview(self.series, self.episode, panel, profile=profile, channel=FLARE)
        for meta in (item["meta"], item["refinement"]["meta"]):
            self.assertEqual(meta["lettering_mode"], "model")
            self.assertEqual(meta["lettering_texts"], ["你好，鹿！"])
            self.assertEqual(
                meta["draft_stamp"], draft_stamp(self.series, self.episode, panel, None)
            )
            self.assertEqual(meta["prompt"], expected[profile.dialect]["positive"])
            self.assertEqual(item["request"]["requested"]["prompt"], meta["prompt"])

    def test_local_render_freezes_text_without_sending_it_and_respects_panel_override(self):
        for choice in ("local", "model"):
            with self.subTest(choice=choice):
                episode = self.store.update_episode(
                    self.episode.id, lambda ep: setattr(ep.panel("p02"), "lettering_mode", choice)
                )
                job = self.render.render(self.episode.id, ["p02"], candidates=1)
                meta = job["items"][0]["input"]["meta"]
                self.assertEqual(meta["lettering_mode"], choice)
                self.assertEqual(meta["lettering_texts"], ["你好，鹿！"])
                self.assertEqual("你好，鹿！" in meta["prompt"], choice == "model")
                self.assertEqual(
                    meta["draft_stamp"],
                    draft_stamp(
                        self.series,
                        episode,
                        episode.panel("p02"),
                        None,
                        workflow_inputs=panel_values(self.series, episode.panel("p02")),
                    ),
                )
