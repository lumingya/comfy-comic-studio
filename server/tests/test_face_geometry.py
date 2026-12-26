"""Source detections follow the pixels visible in a manually framed strip."""

import io
import unittest
from unittest.mock import patch

from PIL import Image

from mio_server.models import Dialogue, Episode, Face, LetteringLayer, Panel, Series, Strip, Take
from mio_server.pipeline import episode_strip, layout, readability, regions
from mio_server.pipeline.face_geometry import canvas_boxes, framed_faces, source_rect

from .api_harness import ApiCase


class FramingTests(unittest.TestCase):
    def test_clips_partial_faces_drops_hidden_ones_and_keeps_identity(self):
        source = [
            {"box": (0.1, 0.1, 0.28, 0.24), "character": "out"},
            {"box": (0.25, 0.25, 0.75, 0.875), "character": "in"},
            {"box": (0.5, 0.5, 1, 1), "estimated": True},
        ]
        box = (100, 200, 900, 800)
        faces = framed_faces(source, box, (0.5, 0.25, 1, 0.75), (100, 120))
        self.assertEqual(faces[0], {"box": (0, 0, 0.5, 1), "character": "in"})
        self.assertEqual(faces[1], {"box": (0, 0.5, 1, 1), "estimated": True})
        self.assertEqual(canvas_boxes(box, faces), [(100, 200, 500, 800)])
        self.assertEqual(source[1]["box"], (0.25, 0.25, 0.75, 0.875))

    def test_automatic_crop_follows_headroom_and_rounds_to_the_sampled_pixels(self):
        size = (800, 1200)
        self.assertEqual(source_rect(size, 2, None), (0, 240, 800, 640))
        self.assertEqual(source_rect(size, 2, (0.9999, 0, 1, 1)), (799, 0, 800, 1200))
        self.assertEqual(source_rect((1, 1), 40, None), (0, 0, 1, 1))
        box = (0, 170, 800, 570)
        faces = framed_faces([{"box": (0.2, 0.25, 0.4, 0.4)}], box, None, size)
        projected = canvas_boxes(box, faces)[0]
        self.assertEqual(tuple(round(n) for n in projected), (160, 230, 320, 410))

    def test_duplicate_and_intersecting_detections_count_once_above_the_threshold(self):
        rect = (1, 2, 11, 12)
        faces = [(0, 1, 5, 9), (3, 4, 8, 6), (4, 5, 12, 16)]
        self.assertEqual(readability._face_coverage(rect, faces), 76)
        self.assertEqual(readability._face_coverage(rect, faces * 2), 76)
        self.assertEqual(readability._face_coverage(rect, [(31, 40, 45, 57)]), 0)

    def test_bad_detection_does_not_block_reading_but_is_rejected_by_the_placement_tool(self):
        args = ([{"box": (0.5, 0.9, 0.8, 0.3)}], (0, 0, 40, 40), None, None)
        self.assertEqual(framed_faces(*args), [])
        with self.assertRaises(ValueError):
            framed_faces(*args, strict=True)


class FramedFaceApiTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.series = self.ctx.store.create_series(Series(title="Projected faces"))
        data = io.BytesIO()
        with Image.new("RGB", (800, 1200), "#8abed1") as img:
            img.save(data, "PNG")
        asset = self.ctx.assets.put(data.getvalue(), source="test")
        self.ep = self.ctx.store.create_episode(
            Episode(
                title="Headroom",
                order=0,
                series_id=self.series.id,
                panels=[Panel(id="a", order=0, aspect_ratio="2:1"), Panel(id="b", order=1)],
                takes=[
                    Take(
                        panel_id="a",
                        asset_id=asset.id,
                        status="adopted",
                        faces=[Face(box=(0.2, 0.25, 0.4, 0.4), character_id="speaker")],
                    )
                ],
                strip=Strip(
                    manual=True,
                    height=1500,
                    panel_boxes={"a": (0, 170, 800, 570), "b": (0, 670, 800, 1200)},
                    lettering=[
                        LetteringLayer(
                            id="line", panel_id="a", text="Hello", box=(180, 230, 300, 261)
                        ),
                    ],
                ),
            )
        )
        self.path = f"/api/episodes/{self.ep.id}/strip"

    def test_saved_report_uses_asset_metadata_and_agrees_with_interactive_placement(self):
        with patch.object(self.ctx.assets, "read", side_effect=AssertionError("decoded image")):
            report = self.ok(self.client.get(self.path + "/report"))
            self.assertEqual(report["face_hits"], [{"layer_id": "line", "ratio": 1}])
            preview = self.ok(
                self.client.post(
                    self.path + "/avoid-lettering",
                    json={
                        "base_revision": self.ep.revision,
                        "strip": self.ep.strip.model_dump(mode="json"),
                        "layer_ids": ["line"],
                    },
                )
            )
        self.assertEqual(preview["unresolved"], [])
        self.assertNotEqual(preview["strip"]["lettering"][0]["box"], [180, 230, 300, 261])
        self.assertEqual(self.ctx.store.get_episode(self.ep.id), self.ep)
        self.ok(self.client.put(self.path, json=preview["strip"]))
        self.assertEqual(self.ok(self.client.get(self.path + "/report"))["face_hits"], [])

    def test_manual_crop_free_caption_cross_panel_bubble_and_other_variant(self):
        ep = self.ep
        ep.strip.crops["a"] = (0.2, 0.25, 0.6, 0.75)
        ep.strip.lettering = [
            LetteringLayer(
                id="free", panel_id=None, kind="caption", text="Here", box=(0, 180, 120, 210)
            ),
            LetteringLayer(
                id="bridge", panel_id="b", bridge_to="a", text="Look", box=(310, 240, 390, 280)
            ),
            LetteringLayer(id="sfx", kind="sfx", text="!", box=(30, 240, 90, 280)),
        ]
        alternate = ep.takes[0].model_copy(deep=True, update={"id": "alt", "variant_id": "other"})
        alternate.faces = [Face(box=(0.7, 0.5, 0.85, 0.6))]
        ep.takes.append(alternate)
        self.ctx.store.save_episode(ep)
        hits = self.ok(self.client.get(self.path + "/report"))["face_hits"]
        self.assertEqual([item["layer_id"] for item in hits], ["free", "bridge"])
        other = self.ok(self.client.get(self.path + "/report?variant_id=other"))
        self.assertEqual(other["face_hits"], [])

    def test_first_layout_and_streamed_export_use_the_same_visible_speaker(self):
        ep = self.ep
        ep.strip = Strip(width=800)
        ep.panels[0].dialogues = [Dialogue(text="Look", speaker_id="speaker")]
        with patch.object(layout, "place_bubbles", wraps=layout.place_bubbles) as place:
            _, _, whole, image = episode_strip.render_snapshot(self.ctx, self.series, ep)
            with image, regions.prepare_snapshot(self.ctx, self.series, ep) as streamed:
                self.assertEqual(whole.lettering[0].box, streamed.strip.lettering[0].box)
                self.assertEqual(whole.lettering[0].tail_to, streamed.strip.lettering[0].tail_to)
                self.assertEqual(place.call_count, 2)
                for call in place.call_args_list:
                    face = call.args[3][0]
                    self.assertEqual(face["character"], "speaker")
                    self.assertAlmostEqual(face["box"][1], 0.15)
                    self.assertAlmostEqual(face["box"][3], 0.6)
                self.assertEqual(layout._overlap(whole.lettering[0].box, (160, 230, 320, 410)), 0)
