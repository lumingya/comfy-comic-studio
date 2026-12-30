"""Export text must follow the selected variant and survive saved layout round trips."""

import io
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

from mio_server.album.build import episode_book
from mio_server.api.production import LayoutRequest, layout_strip, save_strip
from mio_server.models import (
    Character,
    Dialogue,
    Episode,
    LetteringLayer,
    Location,
    Panel,
    Series,
    Take,
    TakeStatus,
    VariantSet,
)
from mio_server.pipeline import episode_strip, reading, regions, strip


class ExportTextBoundariesTests(unittest.TestCase):
    def test_replayed_text_edit_preserves_current_source_with_or_without_relayout(self):
        for relayout_before_retry in (False, True):
            with self.subTest(relayout_before_retry=relayout_before_retry):
                self.setUp()
                self.series.bible.locations = [Location(id="loc", name="Room {hero}")]
                self.panel.location_id = "loc"
                self._bind_edit_store()
                initial = layout_strip(
                    self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None
                )
                for layer in initial.lettering:
                    layer.locked = True
                save_strip(self.ctx, self.episode.id, initial, None)
                request = initial.model_copy(deep=True)
                for index, layer in enumerate(request.lettering):
                    layer.text = f"Author edit {index}"
                original_json = request.model_dump_json()
                save_strip(
                    self.ctx,
                    self.episode.id,
                    type(request).model_validate_json(original_json),
                    None,
                )
                if relayout_before_retry:
                    layout_strip(self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None)
                current_sources = [
                    (layer.source_text, layer.source_location_id)
                    for layer in self.episode.strip.lettering
                ]
                replay = type(request).model_validate_json(original_json)
                saved = save_strip(self.ctx, self.episode.id, replay, None)
                self.assertEqual(
                    [(layer.source_text, layer.source_location_id) for layer in saved.lettering],
                    current_sources,
                )
                result = layout_strip(
                    self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None
                )
                self.assertEqual(
                    [layer.text for layer in result.lettering], ["Author edit 0", "Author edit 1"]
                )

    def test_save_does_not_mutate_request_on_success_or_storage_conflict(self):
        for conflict in (False, True):
            with self.subTest(conflict=conflict):
                self.setUp()
                self._save_layout()
                self._bind_edit_store()
                request = self.episode.strip.model_copy(deep=True)
                request.lettering[0].text = "Author edit"
                original = request.model_dump_json()
                if conflict:
                    from mio_server.storage import Conflict

                    def reject(*args, **kwargs):
                        raise Conflict("revision mismatch")

                    self.ctx.store.update_episode = reject
                    with self.assertRaises(Conflict):
                        save_strip(self.ctx, self.episode.id, request, 4)
                else:
                    save_strip(self.ctx, self.episode.id, request, None)
                self.assertEqual(request.model_dump_json(), original)

    def test_explicit_source_only_edit_with_revision_is_allowed(self):
        self._save_layout()
        self._bind_edit_store()
        request = self.episode.strip.model_copy(deep=True)
        request.lettering[0].source_text = "Explicit {hero}"
        request.lettering[0].locked = True
        original = request.model_dump_json()
        save_strip(self.ctx, self.episode.id, request, 4)
        self.assertEqual(request.model_dump_json(), original)
        self.assertEqual(self.episode.strip.lettering[0].source_text, "Explicit {hero}")
        result = layout_strip(self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None)
        self.assertEqual(result.lettering[0].text, "Explicit VARIANT")

    def _bind_edit_store(self):
        self.ctx.store.get_episode = lambda _: self.episode.model_copy(deep=True)
        self.ctx.hooks = SimpleNamespace(filter=lambda name, layers, **kw: layers)

        def update(_, apply, **kwargs):
            document = self.episode.model_copy(deep=True)
            apply(document)
            self.episode = Episode.model_validate_json(document.model_dump_json())

        self.ctx.store.update_episode = update

    def test_save_text_only_edit_discards_stale_sources_before_relayout(self):
        self.series.bible.locations = [Location(id="loc", name="Room {hero}")]
        self.panel.location_id = "loc"
        self._bind_edit_store()
        initial = layout_strip(self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None)
        for layer in initial.lettering:
            layer.locked = True
        initial = save_strip(self.ctx, self.episode.id, initial, None)
        edited = initial.model_copy(deep=True)
        for index, layer in enumerate(edited.lettering):
            layer.text = f"Author edit {index}"
        saved = save_strip(self.ctx, self.episode.id, edited, None)
        for layer in saved.lettering:
            with self.subTest(stage="saved", layer=layer.id):
                self.assertIsNone(layer.source_text)
            with self.subTest(stage="saved-location", layer=layer.id):
                self.assertIsNone(layer.source_location_id)
        result = layout_strip(self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None)
        self.assertEqual(
            [layer.text for layer in result.lettering],
            [f"Author edit {index}" for index in range(len(edited.lettering))],
        )

    def test_save_geometry_only_keeps_template_and_location_sources(self):
        self.series.bible.locations = [Location(id="loc", name="Room {hero}")]
        self.panel.location_id = "loc"
        self._bind_edit_store()
        initial = layout_strip(self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None)
        moved = initial.model_copy(deep=True)
        for layer in moved.lettering:
            layer.box = tuple(value + 5 for value in layer.box)
            layer.locked = True
        saved = save_strip(self.ctx, self.episode.id, moved, None)
        self.assertEqual(
            [(layer.source_text, layer.source_location_id) for layer in saved.lettering],
            [(layer.source_text, layer.source_location_id) for layer in initial.lettering],
        )
        self.assertEqual(saved.lettering[0].source_location_id, "loc")
        self.assertEqual(saved.lettering[1].source_text, "Hello {hero}")
        self.series.variants[0].variables["hero"] = "CHANGED"
        self.series.variants[0].locations = {"loc": {"name": "New {hero}"}}
        result = layout_strip(self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None)
        self.assertEqual(
            [layer.text for layer in result.lettering], ["New {hero}", "Hello CHANGED"]
        )
        self.assertEqual(
            [layer.box for layer in result.lettering], [layer.box for layer in moved.lettering]
        )

    def test_scale_failure_closes_intermediate_crop_but_keeps_the_source(self):
        source = Image.new("RGB", (32, 32), "red")
        crops = []

        def fail_resize(image, *args, **kwargs):
            crops.append(image)
            raise ValueError("resize failed")

        try:
            with (
                patch.object(Image.Image, "resize", new=fail_resize),
                self.assertRaisesRegex(ValueError, "resize failed"),
            ):
                strip.scale_panel(source, (20, 20), (0, 0, 0.5, 0.5))
            self.assertEqual(source.getpixel((0, 0)), (255, 0, 0))
            self.assertEqual(len(crops), 1)
            with self.assertRaises(ValueError):
                crops[0].getpixel((0, 0))
        finally:
            source.close()

    def test_layout_internal_error_closes_crops_and_scaled_before_return(self):
        for entry in ("full", "api"):
            with self.subTest(entry=entry):
                self.setUp()
                self.episode.strip.width = 320
                self.episode.strip.crops["p"] = (0.1, 0, 0.9, 1)
                self.panel.dialogues = [Dialogue(text="x" * 1_048_577)]
                original_episode = self.episode.model_dump_json()
                original_series = self.series.model_dump_json()
                crops, scaled = [], []
                real_crop, real_resize = Image.Image.crop, Image.Image.resize

                def capture_crop(*args, **kwargs):
                    result = real_crop(*args, **kwargs)
                    crops.append(result)
                    return result

                def capture_resize(image, *args, **kwargs):
                    result = real_resize(image, *args, **kwargs)
                    scaled.append(result)
                    return result

                retained = None
                try:
                    with (
                        patch.object(Image.Image, "crop", new=capture_crop),
                        patch.object(Image.Image, "resize", new=capture_resize),
                    ):
                        try:
                            if entry == "full":
                                episode_strip.render_snapshot(
                                    self.ctx, self.series, self.episode, "v"
                                )
                            else:
                                layout_strip(
                                    self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None
                                )
                        except ValueError as error:
                            retained = error
                    self.assertIsNotNone(retained)
                    self.assertIsNotNone(retained.__traceback__)
                    self.assertEqual(self.episode.model_dump_json(), original_episode)
                    self.assertEqual(self.series.model_dump_json(), original_series)
                    for kind, images in (("crop", crops), ("scaled", scaled)):
                        self.assertTrue(images)
                        for image in images:
                            with self.subTest(kind=kind), self.assertRaises(ValueError):
                                image.getpixel((0, 0))
                finally:
                    for image in crops + scaled:
                        image.close()

    def setUp(self):
        self.series = Series(title="Fixture", variables={"hero": "BASE"})
        self.series.bible.characters = [Character(id="hero", name="Base", gender="male", age=24)]
        self.series.variants = [
            VariantSet(
                id="v",
                name="Variant",
                variables={"hero": "VARIANT"},
                characters={"hero": {"name": "Alternate"}},
            )
        ]
        self.panel = Panel(
            id="p", order=0, dialogues=[Dialogue(text="Hello {hero}", speaker_id="hero")]
        )
        self.panel.overrides.raw_prompt = "Art {hero}"
        self.episode = Episode(
            series_id=self.series.id,
            title="Chapter {hero}",
            synopsis="Synopsis {hero}",
            order=0,
            panels=[self.panel],
            takes=[Take(panel_id="p", asset_id="variant-red", status="adopted", variant_id="v")],
        )
        payload = io.BytesIO()
        with Image.new("RGB", (32, 32), "red") as image:
            image.save(payload, "PNG")
        self.reads = []

        def read(asset_id):
            self.reads.append(asset_id)
            return payload.getvalue()

        contribution = SimpleNamespace(value=strip.layout, invoke=lambda fn, *a, **kw: fn(*a, **kw))
        self.ctx = SimpleNamespace(
            assets=SimpleNamespace(read=read),
            store=SimpleNamespace(
                lock=threading.RLock(),
                get_series=lambda _: self.series,
                get_episode=lambda _: self.episode,
                reading_documents=lambda _: (
                    self.episode.model_dump_json().encode(),
                    self.series.model_dump_json().encode(),
                ),
                episode_summaries=lambda *a: ([], 1),
            ),
            registry=SimpleNamespace(
                contribution=lambda *a: contribution,
                invoke=lambda kind, name, *a, **kw: strip.layout(*a, **kw),
            ),
        )

    def test_variant_album_uses_variant_text_and_character(self):
        book = episode_book(self.ctx, self.episode.id, variant_id="v", lettered=False)
        self.assertEqual(self.reads, ["variant-red"])
        for actual, expected in (
            (book.frames[0].caption, "Alternate：Hello VARIANT"),
            (book.frames[0].prompt, "Art VARIANT"),
            (book.synopsis, "Synopsis VARIANT"),
            (book.story_title, "Chapter VARIANT"),
        ):
            with self.subTest(expected=expected):
                self.assertEqual(actual, expected)

    def test_model_take_suppresses_auto_layers_and_captions_after_rewriting_dialogue(self):
        self.episode.takes[0].parameter_snapshot = {
            "lettering_mode": "model",
            "lettering_texts": ["Hello VARIANT"],
        }
        self.episode.takes.append(Take(panel_id="p", asset_id="base-red", status="adopted"))
        self.panel.dialogues = [Dialogue(text="Changed {hero}", kind="narration")]
        self.episode.lettering_mode = "local"
        self.panel.lettering_mode = "local"
        for saved in (False, True):
            if saved:
                self._save_layout()
                self.episode.strip.lettering[0].locked = True
                self.episode.strip.lettering.append(
                    LetteringLayer(panel_id="p", text="Hand drawn", box=(16, 180, 260, 230))
                )
            with self.subTest(saved=saved):
                cache = reading.ReadingCache()
                variant = cache.get(self.ctx, self.episode.id, "v", 320).preview
                self.assertEqual(variant.captions["p"], "")
                self.assertEqual(variant.display_captions["p"], "")
                base = cache.get(self.ctx, self.episode.id, None, 320).preview
                self.assertEqual(base.captions["p"], "Changed BASE")
                with regions.prepare_snapshot(self.ctx, self.series, self.episode, "v") as snapshot:
                    self.assertEqual(
                        [layer.text for layer in snapshot.strip.lettering],
                        ["Hand drawn"] if saved else [],
                    )
                for lettered, deduplicate in ((True, False), (True, True), (False, False)):
                    frame = episode_book(
                        self.ctx,
                        self.episode.id,
                        variant_id="v",
                        lettered=lettered,
                        deduplicate_captions=deduplicate,
                    ).frames[0]
                    self.assertEqual(frame.caption, "")
                    self.assertEqual(frame.source_caption, "Changed VARIANT")

    def test_model_layout_keeps_hand_drawn_layers_even_after_repeated_source_resolution(self):
        self.episode.takes[0].parameter_snapshot = {"lettering_mode": "model"}
        self._bind_edit_store()
        self.episode.strip.lettering = [
            LetteringLayer(panel_id="p", text="Added {hero}", box=(16, 180, 270, 230)),
            LetteringLayer(
                panel_id="p", text="Old", source_text="Old", locked=True, box=(16, 230, 270, 280)
            ),
        ]
        for relayout in (True, False, True):
            current = layout_strip(
                self.ctx,
                self.episode.id,
                LayoutRequest(variant_id="v", relayout_lettering=relayout),
                None,
            )
            self.assertEqual([layer.text for layer in current.lettering], ["Added VARIANT", "Old"])
            self.assertTrue(current.lettering[0].manual_text)
        _, _, rendered, image = episode_strip.render_snapshot(
            self.ctx, self.series, self.episode, "v"
        )
        with image:
            self.assertEqual([layer.text for layer in rendered.lettering], ["Added VARIANT"])
        self.assertEqual(self.episode.takes[0].variant_id, "v")

    def test_model_adoption_temporarily_hides_locked_groups_without_deleting_their_geometry(self):
        self._bind_edit_store()
        self.episode.panels.append(Panel(id="next", order=1))
        self.episode.takes.append(
            Take(panel_id="next", status="adopted", asset_id="blue", variant_id="v")
        )
        group = [
            LetteringLayer(
                panel_id="p",
                kind="caption",
                text="Saved",
                source_text="Saved",
                locked=True,
                box=(9, 188, 209, 251),
            ),
            LetteringLayer(
                panel_id="p",
                bridge_to="next",
                text="Hello VARIANT",
                source_text="Hello {hero}",
                box=(30, 411, 256, 455),
                tail_to=(45, 405),
            ),
        ]
        self.episode.strip.lettering = group
        self.episode.takes.append(
            Take(
                panel_id="p",
                asset_id="ink",
                variant_id="v",
                parameter_snapshot={"lettering_mode": "model"},
            )
        )
        original = [layer.model_dump() for layer in group]
        for relayout in (False, True):
            with self.subTest(relayout=relayout):
                local, _, ink = self.episode.takes
                local.status, ink.status = TakeStatus.candidate, TakeStatus.adopted
                request = LayoutRequest(variant_id="v", relayout_lettering=relayout)
                updated = layout_strip(self.ctx, self.episode.id, request, None)
                self.assertEqual([layer.model_dump() for layer in updated.lettering], original)
                self.assertEqual(
                    [layer.model_dump() for layer in self.episode.strip.lettering], original
                )
                with regions.prepare_snapshot(self.ctx, self.series, self.episode, "v") as hidden:
                    self.assertEqual(hidden.strip.lettering, [])
                _, _, rendered, image = episode_strip.render_snapshot(
                    self.ctx, self.series, self.episode, "v"
                )
                with image:
                    self.assertEqual(rendered.lettering, [])
                local, _, ink = self.episode.takes
                local.status, ink.status = TakeStatus.adopted, TakeStatus.candidate
                with regions.prepare_snapshot(self.ctx, self.series, self.episode, "v") as visible:
                    self.assertEqual(
                        [layer.model_dump() for layer in visible.strip.lettering], original
                    )
                again = layout_strip(self.ctx, self.episode.id, request, None)
                self.assertEqual([layer.model_dump() for layer in again.lettering], original)

    def test_variant_snapshot_expands_saved_template_with_variant_values(self):
        saved = self.episode.strip
        saved.width, saved.height, saved.manual = 640, 1000, True
        saved.panel_boxes = {"p": (80, 180, 240, 340)}
        saved.lettering = [
            LetteringLayer(panel_id="p", text="Hello {hero}", box=(80, 180, 240, 300))
        ]
        with regions.prepare_snapshot(self.ctx, self.series, self.episode, "v") as snapshot:
            self.assertEqual(snapshot.images.assets["p"], "variant-red")
            self.assertEqual(snapshot.strip.lettering[0].text, "Hello VARIANT")

    def test_saved_auto_layout_preserves_escaped_variable_literal(self):
        self.panel.dialogues = [Dialogue(text="Literal {{hero}}")]
        with Image.new("RGB", (32, 32), "red") as source:
            laid_out, scaled = strip.layout(self.series, self.episode, {"p": source})
        try:
            self.assertEqual(laid_out.lettering[0].text, "Literal {hero}")
            self.episode.strip = laid_out
            self.episode = Episode.model_validate(self.episode.model_dump())
            with regions.prepare_snapshot(self.ctx, self.series, self.episode, "v") as snapshot:
                self.assertEqual(snapshot.strip.lettering[0].text, "Literal {hero}")
        finally:
            for image in scaled.values():
                image.close()

    def _save_layout(self):
        self.episode.strip.width = 320
        with Image.new("RGB", (32, 32), "red") as source:
            laid_out, scaled = strip.layout(
                self.series, self.episode, {panel.id: source for panel in self.episode.panels}
            )
        for image in scaled.values():
            image.close()
        self.episode.strip = laid_out
        self.episode = Episode.model_validate_json(self.episode.model_dump_json())

    def test_json_layout_templates_resolve_once_for_base_and_variant(self):
        self.panel.dialogues = [Dialogue(text="Hello {hero}"), Dialogue(text="Literal {{hero}}")]
        self.episode.takes.append(Take(panel_id="p", asset_id="base-red", status="adopted"))
        self._save_layout()
        sources = [layer.source_text for layer in self.episode.strip.lettering]
        self.assertEqual(sources, ["Hello {hero}", "Literal {{hero}}"])
        saved = self.episode.model_dump_json()
        for variant, value in ((None, "BASE"), ("v", "VARIANT")):
            for repeat in range(2):
                with self.subTest(variant=variant, repeat=repeat):
                    with regions.prepare_snapshot(
                        self.ctx, self.series, self.episode, variant
                    ) as snapshot:
                        self.assertEqual(
                            [layer.text for layer in snapshot.strip.lettering],
                            [f"Hello {value}", "Literal {hero}"],
                        )
                        with snapshot.render_region((0, 0, 320, 400)) as image:
                            self.assertEqual(image.size, (320, 400))
                    self.assertEqual(self.episode.model_dump_json(), saved)

    def test_bridge_and_location_literal_sources_survive_json(self):
        self.series.bible.locations = [Location(id="loc", name="Room {hero}")]
        self.panel.location_id = "loc"
        self.panel.dialogues = [Dialogue(text="Bridge {{hero}} {hero}", bridge=True)]
        self.episode.panels.append(Panel(id="next", order=1))
        self.episode.takes.append(
            Take(panel_id="next", asset_id="next-red", status="adopted", variant_id="v")
        )
        self._save_layout()
        with regions.prepare_snapshot(self.ctx, self.series, self.episode, "v") as snapshot:
            self.assertEqual(
                [layer.text for layer in snapshot.strip.lettering],
                ["Room {hero}", "Bridge {hero} VARIANT"],
            )
            self.assertEqual(snapshot.strip.lettering[1].source_text, "Bridge {{hero}} {hero}")
            self.assertEqual(snapshot.strip.lettering[1].bridge_to, "next")

    def test_empty_source_is_authoritative_and_none_falls_back_to_text(self):
        self.episode.strip.manual = True
        self.episode.strip.panel_boxes = {"p": (0, 0, 160, 160)}
        self.episode.strip.lettering = [
            LetteringLayer(panel_id="p", text="stale", source_text="", box=(0, 0, 100, 60)),
            LetteringLayer(panel_id="p", text="Hello {hero}", box=(0, 70, 100, 130)),
        ]
        self.episode = Episode.model_validate_json(self.episode.model_dump_json())
        with regions.prepare_snapshot(self.ctx, self.series, self.episode, "v") as snapshot:
            self.assertEqual(
                [layer.text for layer in snapshot.strip.lettering], ["", "Hello VARIANT"]
            )

    def test_reader_and_full_renderer_use_variant_saved_sources(self):
        self.panel.dialogues = [Dialogue(text="Hello {hero}", speaker_id="hero")]
        self._save_layout()
        entry = reading.ReadingCache().get(self.ctx, self.episode.id, "v", 320)
        self.assertEqual(entry.preview.captions["p"], "Alternate：Hello VARIANT")
        self.assertEqual(entry.preview.display_captions["p"], "")
        with Image.open(io.BytesIO(entry.images["p"])) as image:
            self.assertGreater(image.width, 0)
        _, _, rendered_strip, image = episode_strip.render_snapshot(
            self.ctx, self.series, self.episode, "v"
        )
        try:
            self.assertEqual(rendered_strip.lettering[0].text, "Hello VARIANT")
            self.assertGreater(image.height, 0)
        finally:
            image.close()

    def test_saved_location_caption_tracks_variant_name_with_literal_braces(self):
        self.series.bible.locations = [Location(id="loc", name="Base {hero}")]
        self.series.variants[0].locations = {"loc": {"name": "Alternate {hero}"}}
        self.panel.location_id = "loc"
        self.episode.takes.append(Take(panel_id="p", asset_id="base-red", status="adopted"))
        self._save_layout()
        original = self.episode.model_dump_json()
        series_original = self.series.model_dump_json()
        for variant, expected in ((None, "Base {hero}"), ("v", "Alternate {hero}")):
            with self.subTest(variant=variant):
                with regions.prepare_snapshot(
                    self.ctx, self.series, self.episode, variant
                ) as snapshot:
                    self.assertEqual(snapshot.strip.lettering[0].text, expected)
                    self.assertEqual(snapshot.strip.lettering[0].source_location_id, "loc")
                self.assertEqual(self.episode.model_dump_json(), original)
                self.assertEqual(self.series.model_dump_json(), series_original)

    def test_layout_api_refreshes_preserved_lettering_preview(self):
        for relayout in (False, True):
            with self.subTest(relayout=relayout):
                self.setUp()
                self._save_layout()
                layer = self.episode.strip.lettering[0]
                layer.locked = True
                original = self.episode.model_dump_json()
                original_box = layer.box
                stored = []
                self.ctx.store.get_episode = lambda _: self.episode.model_copy(deep=True)

                def update(_, apply, **kwargs):
                    document = self.episode.model_copy(deep=True)
                    apply(document)
                    stored.append(document)

                self.ctx.store.update_episode = update
                self.ctx.hooks = SimpleNamespace(filter=lambda name, layers, **kw: layers)
                result = layout_strip(
                    self.ctx,
                    self.episode.id,
                    LayoutRequest(variant_id="v", relayout_lettering=relayout),
                    base_revision=None,
                )
                self.assertEqual(result.lettering[0].box, original_box)
                self.assertEqual(self.episode.model_dump_json(), original)
                self.assertEqual(result.lettering[0].text, "Hello VARIANT")
                self.assertEqual(stored[0].strip.lettering[0].text, "Hello VARIANT")

    def test_full_renderer_closes_scaled_images_when_source_resolution_fails(self):
        self._save_layout()
        self.episode.strip.lettering[0].source_text = "x" * 1_048_577
        scaled_images = []
        real_layout = strip.layout

        def capture_layout(kind, name, *args, **kwargs):
            result, images = real_layout(*args, **kwargs)
            scaled_images.extend(images.values())
            return result, images

        self.ctx.registry.invoke = capture_layout
        retained = None
        try:
            episode_strip.render_snapshot(self.ctx, self.series, self.episode, "v")
        except ValueError as error:
            retained = error
        self.assertIsNotNone(retained)
        self.assertIsNotNone(retained.__traceback__)
        self.assertTrue(scaled_images)
        try:
            for image in scaled_images:
                with self.assertRaises(ValueError):
                    image.getpixel((0, 0))
        finally:
            for image in scaled_images:
                image.close()

    def test_layout_api_closes_adopted_and_scaled_images_on_resolution_error(self):
        self._save_layout()
        self.ctx.hooks = SimpleNamespace(filter=lambda name, layers, **kw: layers)
        self.episode.strip.lettering[0].source_text = "x" * 1_048_577
        self.episode.strip.lettering[0].locked = True
        captured = {}

        def capture_layout(kind, name, series, episode, images, *args, **kwargs):
            captured["adopted"] = list(images.values())
            result, scaled = strip.layout(series, episode, images, *args, **kwargs)
            captured["scaled"] = list(scaled.values())
            return result, scaled

        self.ctx.registry.invoke = capture_layout
        retained = None
        try:
            layout_strip(self.ctx, self.episode.id, LayoutRequest(variant_id="v"), None)
        except ValueError as error:
            retained = error
        self.assertIsNotNone(retained)
        self.assertIsNotNone(retained.__traceback__)
        try:
            for kind in ("adopted", "scaled"):
                self.assertTrue(captured[kind])
                for image in captured[kind]:
                    with self.subTest(kind=kind), self.assertRaises(ValueError):
                        image.getpixel((0, 0))
        finally:
            for images in captured.values():
                for image in images:
                    image.close()

    def test_full_renderer_supports_extension_returning_original_image_alias(self):
        self._save_layout()
        originals = []

        def alias_layout(kind, name, series, episode, images, *args, **kwargs):
            originals.extend(images.values())
            return episode.strip.model_copy(deep=True), images

        self.ctx.registry.invoke = alias_layout
        _, _, _, rendered = episode_strip.render_snapshot(self.ctx, self.series, self.episode, "v")
        try:
            self.assertEqual(rendered.mode, "RGB")
            self.assertEqual(rendered.getpixel((0, 0)), (255, 255, 255))
            for image in originals:
                with self.assertRaises(ValueError):
                    image.getpixel((0, 0))
        finally:
            rendered.close()
