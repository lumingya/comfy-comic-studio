"""Motion's selected pictures and resolved dialogue must use the same variant."""

import io
from unittest import mock

from PIL import Image

from mio_server.models import Character, Dialogue, Episode, Panel, Series, Take, VariantSet
from mio_server.motion.export import MotionOptions, episode_motion
from mio_server.motion.plan import variant_series
from mio_server.pipeline import regions

from .api_harness import ApiCase


class MotionVariantTests(ApiCase):
    def test_style_only_variant_does_not_change_the_input_bible(self):
        series = Series.model_validate(
            {
                "title": "Fixture",
                "bible": {
                    "styles": [
                        {"id": "base", "name": "Base", "tag_description": ["BASE"]},
                        {"id": "alternate", "name": "Alternate", "tag_description": ["ALT"]},
                    ]
                },
                "variants": [{"id": "v", "name": "Alternate", "style_id": "alternate"}],
            }
        )
        before = series.model_dump()
        resolved = variant_series(series, "v")
        self.assertEqual(resolved.bible.styles[0].id, "alternate")
        self.assertEqual(series.model_dump(), before)

    def test_motion_plan_and_export_use_variant_text_names_and_voice(self):
        series = Series(title="Fixture", variables={"hero": "BASE"})
        series.bible.characters = [Character(id="hero", name="Base", gender="male", age=24)]
        variant = VariantSet(
            name="Alternate",
            variables={"hero": "VARIANT"},
            characters={"hero": {"name": "Alternate", "gender": "female"}},
        )
        series.variants = [variant]
        series = self.ctx.store.create_series(series)
        image = io.BytesIO()
        Image.new("RGB", (32, 32), "red").save(image, "PNG")
        asset = self.ctx.assets.put(image.getvalue())
        panel = Panel(order=0, dialogues=[Dialogue(text="Hello {hero}", speaker_id="hero")])
        episode = self.ctx.store.create_episode(
            Episode(
                series_id=series.id,
                title="Episode {hero}",
                order=0,
                synopsis="Synopsis {hero}",
                panels=[panel],
                takes=[
                    Take(
                        panel_id=panel.id,
                        asset_id=asset.id,
                        status="adopted",
                        variant_id=variant.id,
                    )
                ],
            )
        )
        response = self.ok(
            self.client.get(
                f"/api/episodes/{episode.id}/motion-plan", params={"variant_id": variant.id}
            )
        )
        line = response["shots"][0]["lines"][0]
        self.assertEqual(line["text"], "Hello VARIANT")
        self.assertEqual(line["speaker"], "Alternate")
        self.assertEqual(line["voice"]["gender"], "female")
        result = episode_motion(self.ctx, episode.id, variant.id, MotionOptions(lettered=False))
        self.assertEqual(result["shots"][0]["lines"], response["shots"][0]["lines"])
        self.assertEqual(result["title"], "Episode VARIANT")
        self.assertEqual(result["synopsis"], "Synopsis VARIANT")
        self.assertEqual(self.ctx.store.get_series(series.id).variables["hero"], "BASE")

    def test_lettered_motion_never_allocates_a_full_tall_strip(self):
        series = self.ctx.store.create_series(Series(title="Fixture"))
        image = io.BytesIO()
        Image.new("RGB", (32, 32), "red").save(image, "PNG")
        asset = self.ctx.assets.put(image.getvalue())
        panel = Panel(order=0)
        episode = Episode(
            series_id=series.id,
            title="Fixture",
            order=0,
            panels=[panel],
            takes=[Take(panel_id=panel.id, asset_id=asset.id, status="adopted")],
        )
        episode.strip.width, episode.strip.height = 800, 200000
        episode.strip.manual = True
        episode.strip.panel_boxes = {panel.id: (0, 0, 800, 1200)}
        episode = self.ctx.store.create_episode(episode)
        original_new = Image.new
        original_render = regions.RenderSnapshot.render_panel
        rendered = []

        def render(snapshot, panel_id):
            image = original_render(snapshot, panel_id)
            rendered.append(image)
            return image

        def bounded_new(mode, size, *args, **kwargs):
            self.assertLessEqual(size[0] * size[1], 800 * 1400, "full-strip allocation")
            return original_new(mode, size, *args, **kwargs)

        with (
            mock.patch.object(Image, "new", side_effect=bounded_new),
            mock.patch.object(regions.RenderSnapshot, "render_panel", render),
        ):
            result = episode_motion(self.ctx, episode.id, None, MotionOptions(max_width=320))
        self.assertEqual(len(result["shots"]), 1)
        self.assertEqual(len(rendered), 1)
        with self.assertRaises(ValueError):
            rendered[0].getpixel((0, 0))
        for lettered in (False, True):
            outputs = []

            def failed_encode(image, *_args):
                outputs.append(image)
                raise RuntimeError("synthetic encode failure")

            with mock.patch("mio_server.motion.export.data_url", side_effect=failed_encode):
                with self.assertRaisesRegex(RuntimeError, "synthetic encode"):
                    episode_motion(self.ctx, episode.id, None, MotionOptions(lettered=lettered))
            self.assertEqual(len(outputs), 1)
            with self.assertRaises(ValueError):
                outputs[0].getpixel((0, 0))
