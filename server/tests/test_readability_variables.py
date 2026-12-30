"""The saved-strip report compares captions with the same text used by lettering."""

from unittest.mock import patch

from PIL import Image

from mio_server.models import (
    Dialogue,
    DialogueKind,
    Episode,
    LetteringLayer,
    Panel,
    PanelOverrides,
    Series,
)
from mio_server.pipeline import lettering as LT
from mio_server.pipeline import readability
from mio_server.pipeline import strip as SP

from .api_harness import ApiCase


class ReadabilityVariablesTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.series = self.ctx.store.create_series(
            Series(title="Caption checks", variables={"name": "Mio", "alias": "{name}"})
        )
        self.panel = Panel(
            order=0,
            overrides=PanelOverrides(values={"$name": "Local"}),
            dialogues=[Dialogue(kind=DialogueKind.narration, text="Hello {alias}! {{name}}")],
        )
        self.episode = self.ctx.store.create_episode(
            Episode(series_id=self.series.id, title="One", order=0, panels=[self.panel])
        )
        with Image.new("RGB", (256, 384), "white") as image:
            self.episode.strip, scaled = SP.layout(
                self.series, self.episode, {self.panel.id: image}
            )
        for image in scaled.values():
            image.close()
        self.ctx.store.save_episode(self.episode)
        self.path = f"/api/episodes/{self.episode.id}/strip/report"

    def test_automatically_lettered_variables_are_not_missing_and_reads_do_not_mutate(self):
        self.assertEqual(self.episode.strip.lettering[0].text, "Hello Local! {name}")
        before = self.ctx.store.get_episode(self.episode.id).model_dump()
        report = self.ok(self.client.get(self.path))
        self.assertEqual(report["missing"], [])
        self.assertTrue(report["readable"], report)
        self.assertEqual(self.ctx.store.get_episode(self.episode.id).model_dump(), before)
        self.assertEqual(self.ctx.store.get_series(self.series.id), self.series)

    def test_embedded_dialogue_does_not_require_or_count_hidden_local_layers(self):
        from mio_server.models import Take

        self.episode.takes.append(
            Take(
                panel_id=self.panel.id,
                asset_id="embedded",
                status="adopted",
                parameter_snapshot={"lettering_mode": "model"},
            )
        )
        self.episode.strip.lettering[0].locked = True
        self.episode.strip.lettering[0].box = (20, 220, 40, 230)
        self.episode.panels[0].dialogues[0].text = "new, not yet rendered"
        self.ctx.store.save_episode(self.episode)
        report = self.ok(self.client.get(self.path))
        self.assertEqual((report["layers"], report["missing"]), (0, []))
        self.assertEqual(report["text_overflow"], [])
        self.assertTrue(self.ctx.store.get_episode(self.episode.id).strip.lettering[0].locked)
        other = self.ok(self.client.get(self.path, params={"variant_id": "unlettered"}))
        self.assertEqual(other["layers"], 1)
        self.assertEqual(len(other["missing"]), 1)
        self.assertEqual(other["text_overflow"], [self.episode.strip.lettering[0].id])

    def test_frame_overflow_is_distinct_from_canvas_bounds_and_fixing_the_size_clears_it(self):
        layer = self.episode.strip.lettering[0]
        layer.box = (60, 300, 640, 344)
        layer.font_size = 44
        layer.locked = True
        self.ctx.store.save_episode(self.episode)
        before = self.ctx.store.get_episode(self.episode.id).model_dump()
        report = self.ok(self.client.get(self.path))
        self.assertEqual(report["outside"], [])
        self.assertEqual(report["text_overflow"], [layer.id])
        self.assertEqual(report["problems"], 1)
        self.assertFalse(report["readable"])
        self.assertEqual(self.ctx.store.get_episode(self.episode.id).model_dump(), before)
        layer.font_size = 22
        self.ctx.store.save_episode(self.episode)
        self.assertTrue(self.ok(self.client.get(self.path))["readable"])

    def test_multiline_and_upright_overflow_skip_empty_and_effect_layers(self):
        for i, (kind, text, vertical) in enumerate(
            (
                ("caption", "A\nB\nC", True),
                ("thought", "明天见。\n下次见。", True),
                ("speech", " ", False),
                ("sfx", "RUMBLE", False),
            )
        ):
            y = 410 + i * 90
            self.episode.strip.lettering.append(
                LetteringLayer(
                    id=f"note{i}",
                    kind=kind,
                    text=text,
                    manual_text=True,
                    vertical=vertical,
                    box=(20, y, 80, y + 62),
                    font_size=25,
                )
            )
        self.ctx.store.save_episode(self.episode)
        report = self.ok(self.client.get(self.path))
        self.assertEqual(report["text_overflow"], ["note0", "note1"])

    def test_unrenderable_font_does_not_abort_the_remaining_checks(self):
        layers = self.episode.strip.lettering
        layers.extend(
            [
                LetteringLayer(
                    id="bad", kind="speech", text="Lost", box=(20, 480, 240, 610), font_size=41
                ),
                LetteringLayer(id="tight", kind="speech", text="Too long", box=(20, 660, 55, 730)),
            ]
        )
        self.ctx.store.save_episode(self.episode)
        layer_font = LT.layer_font

        def load(layer, fonts, style):
            if layer.id == "bad":
                raise OSError("invalid pixel size")
            return layer_font(layer, fonts, style)

        with patch.object(LT, "layer_font", load):
            report = self.ok(self.client.get(self.path))
        self.assertEqual(report["text_overflow"], ["bad", "tight"])

    def test_missing_layer_reports_the_expanded_caption(self):
        self.episode.strip.lettering = []
        self.ctx.store.save_episode(self.episode)
        report = self.ok(self.client.get(self.path))
        self.assertEqual(
            report["missing"], [{"panel_id": self.panel.id, "text": "Hello Local! {name}"}]
        )
        self.assertFalse(report["readable"])

    def test_manual_wrap_cannot_be_restored_as_a_second_bubble(self):
        text = "天快黑了，谁能借我一点光？"
        wrapped = "天快黑了，\n谁能借我一点光？"
        self.episode.panels[0].dialogues = [Dialogue(text=text)]
        layer = self.episode.strip.lettering[0]
        layer.kind = DialogueKind.speech
        layer.manual_text = True
        layer.text = layer.source_text = wrapped
        self.ctx.store.save_episode(self.episode)
        before = self.ctx.store.get_episode(self.episode.id)
        self.assertEqual(self.ok(self.client.get(self.path))["missing"], [])
        response = self.client.post(
            self.path.removesuffix("/report") + "/restore-line",
            json={"base_revision": before.revision, "panel_id": self.panel.id, "text": text},
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.ctx.store.get_episode(self.episode.id), before)

    def test_wrapping_preserves_word_boundaries_punctuation_and_literal_braces(self):
        # A changed balloon kind still counts, but only when the displayed text matches.
        strip = self.episode.strip
        layer = strip.lettering[0]
        for source, preview, missing in (
            ("借一点光", "借\r\n  一点\n光", []),
            ("Hello {alias}! {{name}}", "Hello\nLocal!\r\n{name}", []),
            ("Hello {alias}! {{name}}", "Hello\nLocal!\nLocal", ["Hello Local! {name}"]),
            ("a b", "a\nb", []),
            ("Un café au lait", "Un café\nau lait", []),
            ("Добрый день!", "Добрый\nдень!", []),
            ("星を見よう", "星を\n見よう", []),
            ("Hello, \t world!", "Hello,\r\n  world!", []),
            ("a b", "ab", ["a b"]),
            ("ab", "a b", ["ab"]),
            ("天快黑了，谁？", "天快黑了。\n谁？", ["天快黑了，谁？"]),
        ):
            with self.subTest(source=source, preview=preview):
                self.episode.panels[0].dialogues = [Dialogue(text=source)]
                layer.text = preview
                lines = readability.missing_lines(self.series, self.episode, strip)
                self.assertEqual([line.text for line in lines], missing)
                self.assertEqual(layer.text, preview)

    def test_wrapped_word_separator_only_covers_one_spaced_occurrence(self):
        self.episode.panels[0].dialogues = [Dialogue(text=t) for t in ("ab", "a b", "a b")]
        self.episode.strip.lettering[0].text = "a\nb"
        lines = readability.missing_lines(self.series, self.episode, self.episode.strip)
        self.assertEqual([line.text for line in lines], ["ab", "a b"])

    def test_one_wrapped_layer_reserves_its_speaker_and_kind_once_in_script_order(self):
        raw = "Hello\n{alias}! {{name}}"
        text = "Hello\nLocal! {name}"
        self.episode.panels[0].dialogues = [
            Dialogue(text=raw, speaker_id="a", kind="thought"),
            Dialogue(text=raw, speaker_id="b"),
            Dialogue(text=raw, speaker_id="b", kind="thought"),
            Dialogue(text=raw, speaker_id="c"),
        ]
        layer = self.episode.strip.lettering[0]
        layer.text = "Hello Local!\n{name}"
        layer.speaker_id = "b"
        layer.kind = DialogueKind.thought
        self.ctx.store.save_episode(self.episode)
        saved = self.ctx.store.get_episode(self.episode.id)
        report = self.ok(self.client.get(self.path))
        self.assertEqual(report["missing"], [{"panel_id": self.panel.id, "text": text}] * 3)
        expected = [("a", "thought", 0), ("b", "speech", 0), ("c", "speech", 1)]
        for occurrence, (speaker, kind, index) in enumerate(expected):
            response = self.client.post(
                self.path.removesuffix("/report") + "/restore-line",
                json={
                    "base_revision": saved.revision,
                    "panel_id": self.panel.id,
                    "text": text,
                    "occurrence": occurrence,
                },
            )
            preview = self.ok(response)
            restored = preview["layer"]
            self.assertEqual(preview["index"], index)
            self.assertEqual((restored["text"], restored["source_text"]), (text, raw))
            self.assertEqual((restored["speaker_id"], restored["kind"]), (speaker, kind))

    def test_literal_saved_text_is_not_expanded_again_and_duplicate_lines_still_count(self):
        self.episode.strip.lettering[0].text = self.panel.dialogues[0].text
        self.ctx.store.save_episode(self.episode)
        report = self.ok(self.client.get(self.path))
        self.assertEqual(len(report["missing"]), 1)
        self.episode.strip.lettering[0].text = "Hello Local! {name}"
        self.episode.panels[0].dialogues.append(self.panel.dialogues[0].model_copy(deep=True))
        self.ctx.store.save_episode(self.episode)
        report = self.ok(self.client.get(self.path))
        self.assertEqual(
            report["missing"], [{"panel_id": self.panel.id, "text": "Hello Local! {name}"}]
        )

    def test_unknown_variable_that_renders_empty_does_not_require_a_layer(self):
        self.episode.panels[0].dialogues = [Dialogue(text="{unknown}")]
        self.episode.strip.lettering = []
        self.ctx.store.save_episode(self.episode)
        report = self.ok(self.client.get(self.path))
        self.assertEqual(report["missing"], [])
        self.assertTrue(report["readable"], report)
