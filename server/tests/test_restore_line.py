"""Restore a single missing script line without laying out the rest of a saved strip."""

from mio_server.models import Dialogue, Episode, Face, LetteringLayer, Panel, Series, Strip, Take
from mio_server.pipeline import layout, readability
from mio_server.pipeline.lettering_text import resolve_lettering

from .api_harness import ApiCase


class RestoreLineTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.series = self.ctx.store.create_series(
            Series(title="Post", variables={"name": "Mio", "alias": "{name}"})
        )
        self.first = Panel(id="one", order=0)
        self.last = Panel(id="two", order=1)
        self.draft = Episode(
            series_id=self.series.id,
            order=0,
            title="Delivery",
            panels=[self.first, self.last],
            strip=Strip(
                width=800,
                height=1800,
                manual=True,
                panel_boxes={"one": (0, 170, 800, 870), "two": (0, 940, 800, 1640)},
            ),
        )
        self.path = f"/api/episodes/{self.draft.id}/strip"

    def save(self):
        self.ep = self.ctx.store.create_episode(self.draft)

    def post(self, text, **kwargs):
        return self.client.post(
            self.path + "/restore-line",
            json={"base_revision": self.ep.revision, "panel_id": "one", "text": text, **kwargs},
        )

    def preview(self, text, **kwargs):
        out = self.ok(self.post(text, **kwargs))
        self.assertEqual(out["revision"], self.ep.revision)
        self.assertEqual(self.ctx.store.get_episode(self.ep.id), self.ep)
        return LetteringLayer.model_validate(out["layer"]), out["index"], out["needs_adjustment"]

    def test_preview_keeps_template_speaker_and_geometry_then_explicit_save_clears_issue(self):
        raw = "Hello {alias} {{name}}"
        self.first.dialogues = [
            Dialogue(text="A"),
            Dialogue(text=raw, speaker_id="visitor"),
            Dialogue(text="B"),
        ]
        self.draft.strip.lettering = [
            LetteringLayer(panel_id="one", text="A", box=(30, 185, 190, 290), locked=True),
            LetteringLayer(text="Keep", box=(0, 400, 160, 550), locked=True, manual_text=True),
            LetteringLayer(panel_id="one", text="B", box=(480, 750, 740, 835), locked=True),
        ]
        self.draft.takes = [
            Take(
                panel_id="one",
                asset_id="metadata-only",
                width=1600,
                height=700,
                status="adopted",
                faces=[Face(box=(0.38, 0.15, 0.6, 0.51), character_id="visitor")],
            )
        ]
        self.draft.strip.crops["one"] = (0.25, 0, 0.75, 1)
        self.save()
        before = self.ep.strip
        layer, index, adjust = self.preview("Hello Mio {name}")
        self.assertEqual(
            (layer.source_text, layer.speaker_id, layer.panel_id), (raw, "visitor", "one")
        )
        self.assertFalse(layer.manual_text)
        self.assertTrue(layer.locked)
        self.assertIsNotNone(layer.tail_to)
        self.assertEqual(index, 2)
        self.assertFalse(adjust)
        draft = before.model_copy(deep=True)
        draft.lettering.insert(index, layer)
        check = readability.report(self.series, self.ep, draft)
        self.assertTrue(check["readable"], check)
        stored = self.ok(
            self.client.put(
                self.path + f"?base_revision={self.ep.revision}", json=draft.model_dump(mode="json")
            )
        )
        self.assertEqual(stored["panel_boxes"], before.model_dump(mode="json")["panel_boxes"])
        self.assertEqual(stored["crops"], before.model_dump(mode="json")["crops"])
        saved = Strip.model_validate(stored)
        self.assertEqual([l for l in saved.lettering if l.id != layer.id], before.lettering)
        self.assertTrue(self.ok(self.client.get(self.path + "/report"))["readable"])
        self.series.variables["name"] = "June"
        resolve_lettering(self.series, self.ep, saved)
        self.assertEqual(saved.lettering[index].text, "Hello June {name}")

    def test_repeated_words_restore_the_missing_person_and_occurrence_in_script_order(self):
        self.first.dialogues = [Dialogue(text="Hello", speaker_id=name) for name in ("a", "b", "c")]
        self.draft.strip.lettering = [
            LetteringLayer(panel_id="one", text="Hello", speaker_id="b", box=(230, 500, 400, 585)),
        ]
        self.save()
        a, before, _ = self.preview("Hello")
        c, after, _ = self.preview("Hello", occurrence=1)
        self.assertEqual((a.speaker_id, before, c.speaker_id, after), ("a", 0, "c", 1))
        self.assertEqual(self.post("Hello", occurrence=2).status_code, 409)
        self.assertEqual(self.post("Hello", occurrence=-1).status_code, 422)

    def test_bridge_and_sfx_keep_their_types_and_only_bridge_to_a_placed_neighbour(self):
        self.first.dialogues = [
            Dialogue(text="Here", kind="thought", bridge=True),
            Dialogue(text="Bang", kind="sfx", bridge=True),
        ]
        self.last.dialogues = [Dialogue(text="Bye", kind="narration", bridge=True)]
        self.draft.strip.text_direction = "vertical"
        self.save()
        thought, _, _ = self.preview("Here")
        self.assertEqual(thought.bridge_to, "two")
        self.assertTrue(thought.vertical)
        self.assertLess(thought.box[1], 905)
        self.assertGreater(thought.box[3], 905)
        sfx, _, _ = self.preview("Bang")
        self.assertIsNone(sfx.bridge_to)
        self.assertFalse(sfx.vertical)
        self.assertIsNotNone(sfx.style)
        last, _, _ = self.preview("Bye", panel_id="two")
        self.assertIsNone(last.bridge_to)
        self.assertEqual(last.kind, "narration")
        self.assertTrue(last.vertical)

    def test_blocked_caption_moves_to_a_free_spot_or_reports_limited_room(self):
        self.first.dialogues = [Dialogue(text="Spot", kind="caption")]
        self.last.dialogues = [Dialogue(text="Full")]
        blocked = LetteringLayer(panel_id="one", text="Header", box=(0, 170, 800, 380))
        self.draft.strip.lettering = [
            blocked,
            LetteringLayer(text="Full panel", box=(0, 940, 800, 1640)),
        ]
        self.save()
        caption, _, adjust = self.preview("Spot")
        self.assertEqual(caption.kind, "caption")
        self.assertFalse(adjust)
        self.assertEqual(layout._overlap(caption.box, blocked.box), 0)
        _, _, adjust = self.preview("Full", panel_id="two")
        self.assertTrue(adjust)

    def test_stale_missing_text_hidden_dialogue_and_existing_text_cannot_create_duplicates(self):
        self.first.dialogues = [Dialogue(text="A"), Dialogue(text="B")]
        self.draft.strip.lettering = [
            LetteringLayer(panel_id="one", text="A", box=(30, 200, 190, 300))
        ]
        self.draft.takes.append(
            Take(
                panel_id="one",
                status="adopted",
                asset_id="embedded",
                parameter_snapshot={"lettering_mode": "model"},
            )
        )
        self.save()
        self.assertEqual(self.post("B").status_code, 409)
        for text in ("A", "invented"):
            self.assertEqual(self.post(text, variant_id="plain").status_code, 409)
        self.assertEqual(self.post("B", variant_id="plain", base_revision=99).status_code, 409)
        layer, _, _ = self.preview("B", variant_id="plain")
        self.assertEqual(layer.text, "B")
        self.assertEqual(self.ctx.store.get_episode(self.ep.id), self.ep)
