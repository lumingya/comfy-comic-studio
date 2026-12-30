"""Opt-in HTML reading sources preserve metadata without weakening sharing defaults."""

from __future__ import annotations

import base64
import io
import json
import re
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from PIL import Image

from mio_server import album_interchange as interchange
from mio_server.album import build
from mio_server.album.render import AlbumOptions, Book, Frame, render_album, write_album
from mio_server.album.templates import builtin_templates, parse_template
from mio_server.models import (
    Dialogue,
    Episode,
    LetteringLayer,
    Panel,
    PanelOverrides,
    Series,
    Strip,
    Take,
)
from mio_server.pipeline.reading import ReadingCache

from .api_harness import ApiCase

TEMPLATE = parse_template(
    {
        "id": "source-probe",
        "title": "Source probe",
        "html": (
            "<!doctype html><html><head><title>{{title}}</title></head><body>"
            "{{#books}}<section data-cc-book><div data-cc-pages>{{#frames}}"
            '<figure data-cc-frame><img src="{{image}}"><p data-cc-caption>{{caption}}</p>'
            "<p data-cc-prompt>{{prompt}}</p></figure>{{/frames}}</div></section>"
            "{{/books}}</body></html>"
        ),
    }
)


def metadata(document):
    return json.loads(
        re.search(r'<script id="mio-album-data"[^>]*>(.*?)</script>', document, re.S)[1]
    )


def image_bytes(color="red"):
    out = io.BytesIO()
    with Image.new("RGB", (16, 24), color) as image:
        image.save(out, "PNG")
    return out.getvalue()


def image_url(data):
    return "data:image/png;base64," + base64.b64encode(data).decode("ascii")


class AlbumSourceRenderTests(unittest.TestCase):
    def setUp(self):
        self.data = image_bytes()
        self.image = image_url(self.data)
        self.opts = AlbumOptions(show_captions=False, show_prompts=False, include_source_data=True)

    def book(self, **changes):
        return Book("A book", [Frame(self.image, width=16, height=24, **changes)])

    def test_default_hidden_captions_and_prompts_are_absent_from_the_entire_document(self):
        book = self.book(
            caption="display-secret", source_caption="full-caption-secret", prompt="prompt-secret"
        )
        document = render_album(TEMPLATE, [book], AlbumOptions(show_captions=False))
        for hidden in ("display-secret", "full-caption-secret", "prompt-secret", "sourceData"):
            self.assertNotIn(hidden, document)
        self.assertNotIn("prompt", metadata(document)["books"][0]["album"]["steps"][0])

    def test_only_visible_local_caption_enters_public_metadata(self):
        template = TEMPLATE.model_copy(deep=True)
        template.options.subtitle = "Public synopsis"
        book = self.book(
            caption="Unplaced",
            embedded_lettering=True,
            source_caption="Model-only　Local-only　Unplaced",
            caption_without_lettering="Unplaced",
            caption_with_local_text="Local-only　Unplaced",
            prompt="Private prompt",
        )
        book.synopsis = "Private synopsis"
        for source in (False, True):
            with self.subTest(source=source):
                options = AlbumOptions(include_source_data=source)
                document = render_album(template, [book], options)
                payload = metadata(document)
                album = payload["books"][0]["album"]
                self.assertEqual(album["synopsis"], "Public synopsis")
                self.assertNotIn("captionWithLocalText", album["steps"][0])
                public = document.partition('<script id="mio-album-data"')[0]
                public += json.dumps(payload["books"], ensure_ascii=False)
                for hidden in ("Model-only", "Local-only", "Private prompt", "Private synopsis"):
                    self.assertNotIn(hidden, public if source else document)
                if source:
                    original = payload["sourceData"]["books"][0]
                    self.assertEqual(original["synopsis"], book.synopsis)
                    self.assertEqual(
                        original["frames"][0]["captionWithLocalText"], "Local-only　Unplaced"
                    )

    def test_public_frame_cannot_replay_text_outside_its_visible_caption(self):
        book = self.book(caption="Visible", embedded_lettering=True, caption_without_lettering="")
        payload = metadata(render_album(TEMPLATE, [book]))
        (step,) = payload["books"][0]["album"]["steps"]
        step["captionWithLocalText"] = "Undisclosed"
        with self.assertRaisesRegex(ValueError, "captionWithLocalText"):
            interchange.validate_album_payload(payload)

    def test_opt_in_keeps_full_text_and_shared_image_references_without_base64_copies(self):
        frame = Frame(
            self.image,
            name="  Name\n ",
            caption="display",
            source_caption="  Full <&>\n ",
            prompt="  Prompt {literal}\n ",
            width=16,
            height=24,
        )
        books = [
            Book(
                "  Title  ",
                [frame, frame, Frame("", name="Missing")],
                synopsis=" Synopsis\n ",
                character_name=" Cast ",
                story_title=" Story ",
            )
        ]
        default = render_album(TEMPLATE, books, AlbumOptions(show_captions=False))
        document = render_album(TEMPLATE, books, self.opts)
        payload = metadata(document)
        source = payload["sourceData"]
        self.assertEqual(source["schema"], "mio.album-source.v1")
        book = source["books"][0]
        self.assertEqual(
            (book["title"], book["synopsis"], book["characterName"], book["storyTitle"]),
            ("  Title  ", " Synopsis\n ", " Cast ", " Story "),
        )
        self.assertEqual(book["frames"][0]["caption"], "  Full <&>\n ")
        self.assertEqual(book["frames"][0]["prompt"], "  Prompt {literal}\n ")
        self.assertEqual(book["frames"][0]["name"], "  Name\n ")
        self.assertEqual(book["frames"][0]["image"], book["frames"][1]["image"])
        self.assertEqual(book["frames"][2]["image"], "")
        self.assertEqual(
            book["frames"][0]["image"], payload["books"][0]["album"]["steps"][0]["image"]
        )
        self.assertEqual(document.count(self.image), default.count(self.image))
        self.assertNotIn(self.image, json.dumps(source))
        self.assertEqual(payload["books"][0]["album"]["steps"][0]["caption"], "")

    def test_source_json_cannot_end_its_script_block(self):
        attack = '</script><script>alert("x")</script>&'
        document = render_album(TEMPLATE, [self.book(source_caption=attack)], self.opts)
        self.assertNotIn(attack, document)
        self.assertEqual(
            metadata(document)["sourceData"]["books"][0]["frames"][0]["caption"], attack
        )

    def test_book_and_total_frame_limits_apply_only_to_opt_in(self):
        for constant, books in (
            ("MAX_BOOKS", [self.book(), self.book()]),
            ("MAX_FRAMES", [Book("Many", [Frame(self.image), Frame(self.image)])]),
        ):
            with self.subTest(constant), mock.patch.object(interchange, constant, 1):
                with self.assertRaisesRegex(ValueError, "count limit"):
                    render_album(TEMPLATE, books, self.opts)
                render_album(TEMPLATE, books)

    def test_image_bytes_pixels_mime_and_dimensions_use_the_import_contract(self):
        for constant, limit, message in (
            ("MAX_IMAGE_BYTES", len(self.data) - 1, "byte limit"),
            ("MAX_IMAGE_PIXELS", 16 * 24 - 1, "pixel limit"),
            ("MAX_TOTAL_IMAGE_BYTES", len(self.data) - 1, "total image byte"),
        ):
            with self.subTest(constant), mock.patch.object(interchange, constant, limit):
                with self.assertRaisesRegex(ValueError, message):
                    render_album(TEMPLATE, [self.book()], self.opts)
        with self.assertRaisesRegex(ValueError, "MIME"):
            render_album(
                TEMPLATE,
                [Book("Bad", [Frame(self.image.replace("image/png", "image/jpeg"))])],
                self.opts,
            )
        with self.assertRaisesRegex(ValueError, "dimensions"):
            render_album(
                TEMPLATE, [Book("Bad", [Frame(self.image, width=32, height=24)])], self.opts
            )

    def test_unique_image_total_does_not_count_repeated_frames_twice(self):
        book = Book("Repeated", [Frame(self.image), Frame(self.image)])
        with mock.patch.object(interchange, "MAX_TOTAL_IMAGE_BYTES", len(self.data)):
            render_album(TEMPLATE, [book], self.opts)
        different = Book("Different", [Frame(self.image), Frame(image_url(image_bytes("blue")))])
        with mock.patch.object(interchange, "MAX_ASSETS", 1):
            with self.assertRaisesRegex(ValueError, "image count"):
                render_album(TEMPLATE, [different], self.opts)

    def test_metadata_limit_counts_escaped_utf8_bytes(self):
        book = self.book(source_caption="中文<&>")
        document = render_album(TEMPLATE, [book], self.opts)
        text = re.search(r'<script id="mio-album-data"[^>]*>(.*?)</script>', document, re.S)[1]
        size = len(text.encode("utf-8"))
        with mock.patch.object(interchange, "MAX_JSON_BYTES", size):
            render_album(TEMPLATE, [book], self.opts)
        with mock.patch.object(interchange, "MAX_JSON_BYTES", size - 1):
            with self.assertRaisesRegex(ValueError, "JSON byte"):
                render_album(TEMPLATE, [book], self.opts)

    def test_streaming_limit_counts_every_actual_base64_substitution_before_opening_output(self):
        with tempfile.TemporaryDirectory() as folder:
            image = Path(folder) / "frame.png"
            image.write_bytes(self.data)
            other = Path(folder) / "same.png"
            other.write_bytes(self.data)
            spooled = {
                "mio-spooled-first": ("image/png", image),
                "mio-spooled-second": ("image/png", other),
            }
            books = [Book("重复画面", [Frame(token) for token in spooled])]
            path = Path(folder) / "album.html"
            with mock.patch.object(interchange, "MAX_TOTAL_IMAGE_BYTES", len(self.data)):
                write_album(TEMPLATE, books, path, self.opts, spooled)
            size = path.stat().st_size
            self.assertEqual(path.read_text(encoding="utf-8").count(self.image), 2)
            with mock.patch.object(interchange, "MAX_HTML_BYTES", size):
                write_album(TEMPLATE, books, path, self.opts, spooled)
            path.write_text("untouched", encoding="utf-8")
            with mock.patch.object(interchange, "MAX_HTML_BYTES", size - 1):
                with self.assertRaisesRegex(ValueError, "HTML byte"):
                    write_album(TEMPLATE, books, path, self.opts, spooled)
            self.assertEqual(path.read_text(encoding="utf-8"), "untouched")


class AlbumSourceExportApiTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.series = self.ctx.store.create_series(
            Series(title="Source book", variables={"hero": "Ada", "character_display_name": "Ada"})
        )
        self.asset = self.ctx.assets.put(image_bytes(), source="test")
        self.episode = self.ctx.store.create_episode(
            Episode(
                series_id=self.series.id,
                title="A chapter",
                synopsis="Resolved {hero}",
                order=0,
                panels=[
                    Panel(
                        id="first",
                        order=0,
                        dialogues=[Dialogue(kind="narration", text="First full caption")],
                        overrides=PanelOverrides(
                            raw_prompt="first positive, {hero}", raw_negative="negative-private"
                        ),
                    ),
                    Panel(
                        id="second",
                        order=1,
                        dialogues=[Dialogue(kind="narration", text="Second full caption")],
                        overrides=PanelOverrides(raw_prompt="second positive"),
                    ),
                ],
                takes=[
                    Take(panel_id=pid, asset_id=self.asset.id, status="adopted")
                    for pid in ("first", "second")
                ],
                strip=Strip(
                    width=320,
                    height=480,
                    margin=0,
                    manual=True,
                    panel_boxes={"first": (0, 20, 320, 180), "second": (0, 240, 320, 400)},
                    lettering=[
                        LetteringLayer(
                            panel_id="first",
                            kind="caption",
                            text="First full caption",
                            box=(20, 40, 300, 100),
                            font_size=16,
                        )
                    ],
                ),
            )
        )
        self.options = {
            "episode_ids": [self.episode.id],
            "image_profile": "clean",
            "deduplicate_captions": True,
            "show_captions": False,
            "show_prompts": False,
        }

    def test_large_reader_foreground_round_trips_without_becoming_a_frame(self):
        out = io.BytesIO()
        with Image.new("RGBA", (160, 160), (70, 90, 210, 130)) as foreground:
            foreground.save(out, "PNG", compress_level=0)
        self.assertGreater(out.tell(), 64 * 1024)
        layer = image_url(out.getvalue())
        book = Book("A book", [Frame(image_url(image_bytes()), width=16, height=24)])
        templates = {tpl.reader: tpl for tpl in builtin_templates()}
        for reader in ("midnight", "diorama"):
            with self.subTest(reader=reader):
                template = templates[reader].model_copy(update={"assets": {"foreground": layer}})
                document = render_album(template, [book], AlbumOptions(include_source_data=True))
                self.assertEqual(document.count(layer), 1)
                result = self.ok(
                    self.client.post(
                        "/api/imports/album-html",
                        content=document.encode("utf-8"),
                        headers={"Content-Type": "application/octet-stream"},
                    ),
                    201,
                )
                self.assertTrue(result["source_data_used"])
                self.assertEqual(result["imported_frames"], 1)
                self.assertEqual(result["imported_assets"], 1)

    def _import_album(self, document):
        imported = self.ok(
            self.client.post(
                "/api/imports/album-html",
                content=document.encode("utf-8"),
                headers={"Content-Type": "application/octet-stream"},
            ),
            201,
        )
        return self.ctx.store.get_episode(imported["episode_ids"][0])

    def _check_band_round_trip(self, *, full, remaining, displayed, replay=None, **options):
        options = {
            **self.options,
            "template_id": "mio-fit",
            "include_source_data": True,
            "show_captions": True,
            **options,
        }
        document = self.ok(self.client.post("/api/export/album", json=options)).text
        payload = metadata(document)
        (step,) = payload["books"][0]["album"]["steps"]
        self.assertEqual(step["caption"], displayed)
        available = full if replay is None else replay
        if displayed == available:
            self.assertEqual(step["captionWithLocalText"], available)
        else:
            self.assertNotIn("captionWithLocalText", step)
        self.assertEqual(
            step["captionWithoutModelText"], remaining if options["show_captions"] else ""
        )
        if options["include_source_data"]:
            (frame,) = payload["sourceData"]["books"][0]["frames"]
            self.assertEqual(frame["caption"], full)
            self.assertEqual(frame["captionWithoutModelText"], remaining)
            self.assertEqual(frame["captionWithLocalText"], available)
        episode = self._import_album(document)
        (panel,) = episode.panels
        self.assertEqual(panel.dialogues[0].text, full)
        preview = ReadingCache().get(self.ctx, episode.id, None, 320).preview
        self.assertEqual(preview.captions[panel.id], available)
        self.assertEqual(preview.display_captions[panel.id], remaining)
        options.update(episode_ids=[episode.id], show_captions=True, deduplicate_captions=True)
        again = metadata(self.ok(self.client.post("/api/export/album", json=options)).text)
        (repeated,) = again["books"][0]["album"]["steps"]
        self.assertEqual(repeated["caption"], remaining)
        if options["include_source_data"]:
            (source,) = again["sourceData"]["books"][0]["frames"]
            self.assertEqual(source["caption"], full)
            self.assertEqual(source["captionWithoutModelText"], remaining)
            self.assertEqual(source["captionWithLocalText"], available)
        options.update(deduplicate_captions=False, include_source_data=False)
        public = self.ok(self.client.post("/api/export/album", json=options)).text
        (step,) = metadata(public)["books"][0]["album"]["steps"]
        self.assertEqual(step["caption"], available)
        self.assertEqual(step["captionWithLocalText"], available)
        self.assertEqual(step["captionWithoutModelText"], remaining)
        for hidden in set(full.split("　")) - set(available.split("　")):
            self.assertNotIn(hidden, public)

    def test_merged_band_tracks_unplaced_lines_independently_of_first_display_options(self):
        def partial(episode):
            episode.panel("first").dialogues.append(Dialogue(text="Not yet placed"))

        self.ctx.store.update_episode(self.episode.id, partial)
        remaining = "Not yet placed　Second full caption"
        full = f"First full caption　{remaining}"
        for show, deduplicate, source, displayed in (
            (True, True, True, remaining),
            (True, False, True, full),
            (False, False, True, ""),
            (True, False, False, full),
        ):
            with self.subTest(show=show, deduplicate=deduplicate, source=source):
                self._check_band_round_trip(
                    full=full,
                    remaining=remaining,
                    displayed=displayed,
                    show_captions=show,
                    deduplicate_captions=deduplicate,
                    include_source_data=source,
                )

    def test_all_local_or_mixed_baked_dialogue_round_trips_with_empty_caption(self):
        def complete(episode):
            episode.strip.lettering.append(
                LetteringLayer(
                    panel_id="second",
                    kind="speech",
                    text="Second full caption",
                    box=(20, 260, 300, 320),
                    font_size=16,
                )
            )

        self.ctx.store.update_episode(self.episode.id, complete)
        full = "First full caption　Second full caption"
        self._check_band_round_trip(full=full, remaining="", displayed="")

        def mixed(episode):
            episode.strip.lettering.pop(0)
            episode.adopted("first").parameter_snapshot = {"lettering_mode": "model"}

        self.ctx.store.update_episode(self.episode.id, mixed)
        self._check_band_round_trip(
            full=full,
            remaining="",
            displayed="Second full caption",
            replay="Second full caption",
            deduplicate_captions=False,
        )

    def test_mixed_band_replays_local_and_unplaced_lines_without_model_text(self):
        def mixed(episode):
            episode.panel("first").dialogues.append(Dialogue(text="Unplaced"))
            episode.adopted("second").parameter_snapshot = {"lettering_mode": "model"}

        self.ctx.store.update_episode(self.episode.id, mixed)
        self._check_band_round_trip(
            full="First full caption　Unplaced　Second full caption",
            remaining="Unplaced",
            displayed="Unplaced",
            replay="First full caption　Unplaced",
        )

    def test_local_caption_switch_after_import_uses_only_available_text(self):
        text = "见字如面。\n明天在码头见。"

        def single(episode):
            episode.panels.pop()
            episode.takes.pop()
            del episode.strip.panel_boxes["second"]
            episode.panels[0].dialogues[0].text = text
            episode.strip.lettering[0].text = text

        def export(episode, template, expected, *, source=False, show=True, skip=False):
            options = {
                **self.options,
                "episode_ids": [episode.id],
                "template_id": template,
                "include_source_data": source,
                "show_captions": show,
                "deduplicate_captions": skip,
            }
            document = self.ok(self.client.post("/api/export/album", json=options)).text
            payload = metadata(document)
            (step,) = payload["books"][0]["album"]["steps"]
            self.assertEqual(step["caption"], expected)
            self.assertEqual(step["captionWithoutModelText"], "")
            if expected:
                self.assertIn(f"data-cc-caption>{text}<", document)
                self.assertEqual(step["captionWithLocalText"], text)
            else:
                self.assertNotIn("captionWithLocalText", step)
                if source:
                    body = document.partition('<script id="mio-album-data"')[0]
                    self.assertNotIn("见字如面", body)
                    self.assertNotIn("见字如面", json.dumps(payload["books"], ensure_ascii=False))
                else:
                    self.assertNotIn("见字如面", document)
            self.assertEqual("sourceData" in payload, source)
            if source:
                (frame,) = payload["sourceData"]["books"][0]["frames"]
                self.assertEqual(frame["caption"], text)
                self.assertEqual(frame["captionWithoutModelText"], "")
                self.assertEqual(frame["captionWithLocalText"], text)
            return document

        self.ctx.store.update_episode(self.episode.id, single)
        for template in ("mio-fit", "export-blue-hour"):
            for source, show, skip in (
                (True, True, True),
                (True, True, False),
                (True, False, False),
                (False, True, False),
                (False, True, True),
                (False, False, False),
            ):
                with self.subTest(template=template, source=source, show=show, skip=skip):
                    visible = text if show and not skip else ""
                    document = export(
                        self.episode, template, visible, source=source, show=show, skip=skip
                    )
                    imported = self._import_album(document)
                    preview = self.ok(self.client.get(f"/api/episodes/{imported.id}/reading"))
                    panel_id = imported.panels[0].id
                    self.assertEqual(preview["captions"], {panel_id: text if source else visible})
                    self.assertEqual(preview["display_captions"], {panel_id: ""})
                    export(imported, template, text if source else visible)
                    if source and show:
                        again = export(imported, template, visible, source=True, skip=skip)
                        self.assertEqual(metadata(again), metadata(document))
                        if skip:
                            export(imported, template, "", show=False)
                        else:
                            export(imported, template, "", skip=True)

    def test_originals_and_unmatched_bands_have_no_baked_dialogue_marker(self):
        def separate(episode):
            episode.strip.panel_boxes["second"] = (0, 1650, 320, 1850)
            episode.strip.lettering.append(
                LetteringLayer(
                    panel_id="second",
                    kind="sfx",
                    text="Second full caption",
                    box=(20, 1670, 300, 1730),
                    font_size=16,
                )
            )

        self.ctx.store.update_episode(self.episode.id, separate)
        for lettered in (False, True):
            with self.subTest(lettered=lettered):
                options = {**self.options, "lettered": lettered, "include_source_data": True}
                response = self.ok(self.client.post("/api/export/album", json=options))
                payload = metadata(response.text)
                first, second = payload["sourceData"]["books"][0]["frames"]
                self.assertEqual(second["caption"], "Second full caption")
                self.assertNotIn("captionWithoutModelText", second)
                self.assertNotIn("captionWithLocalText", second)
                if lettered:
                    self.assertEqual(first["captionWithoutModelText"], "")
                else:
                    self.assertNotIn("captionWithoutModelText", first)
                    self.assertNotIn("captionWithLocalText", first)

    def test_model_text_never_turns_into_a_second_caption_on_html_round_trip(self):
        def mark_model(episode):
            episode.adopted("first").parameter_snapshot = {"lettering_mode": "model"}
            episode.strip.lettering = []

        self.ctx.store.update_episode(self.episode.id, mark_model)
        for lettered, source in ((False, False), (False, True), (True, True)):
            with self.subTest(merged_band=lettered, include_source=source):
                options = {
                    **self.options,
                    "show_captions": True,
                    "include_source_data": source,
                    "lettered": lettered,
                }
                expected = "Second full caption" if lettered else ""
                document = self.ok(self.client.post("/api/export/album", json=options)).text
                data = metadata(document)
                self.assertEqual(data["books"][0]["album"]["steps"][0]["caption"], expected)
                self.assertNotIn("captionWithLocalText", document)
                if not source:
                    self.assertNotIn("First full caption", document)
                else:
                    frame = data["sourceData"]["books"][0]["frames"][0]
                    self.assertIn("First full caption", frame["caption"])
                    self.assertEqual(frame["captionWithoutModelText"], expected)
                episode = self._import_album(document)
                panel = episode.ordered_panels()[0]
                take = episode.adopted(panel.id)
                self.assertEqual(take.parameter_snapshot["lettering_mode"], "model")
                if source:
                    self.assertIn("First full caption", panel.dialogues[0].text)
                preview = ReadingCache().get(self.ctx, episode.id, None, 320).preview
                self.assertEqual(preview.captions[panel.id], expected)
                self.assertEqual(preview.display_captions[panel.id], expected)
                for skip in (True, False):
                    options.update(
                        episode_ids=[episode.id],
                        deduplicate_captions=skip,
                        include_source_data=source and skip,
                    )
                    again = self.ok(self.client.post("/api/export/album", json=options)).text
                    repeated = metadata(again)["books"][0]["album"]["steps"][0]
                    self.assertEqual(repeated["caption"], expected)
                    if source and skip:
                        frame = metadata(again)["sourceData"]["books"][0]["frames"][0]
                        self.assertIn("First full caption", frame["caption"])
                    else:
                        self.assertNotIn("First full caption", again)

    def test_local_replay_stays_bound_to_the_imported_art_and_dialogue(self):
        options = {**self.options, "include_source_data": True}
        document = self.ok(self.client.post("/api/export/album", json=options)).text
        imported = self._import_album(document)
        options.update(
            episode_ids=[imported.id],
            show_captions=True,
            deduplicate_captions=False,
            include_source_data=False,
        )
        for change in ("art", "dialogue", "remaining"):
            with self.subTest(change=change):
                episode = imported.model_copy(deep=True)
                remaining = "Second full caption"
                if change == "art":
                    replacement = self.ctx.assets.put(image_bytes("blue"), source="test")
                    episode.takes[0].asset_id = replacement.id
                elif change == "dialogue":
                    episode.panels[0].dialogues[0].text = "Revised"
                else:
                    remaining = "New subtitle"
                    episode.takes[0].parameter_snapshot["album_caption"] = remaining
                self.ctx.store.save_episode(episode)
                preview = self.ok(self.client.get(f"/api/episodes/{episode.id}/reading"))
                self.assertEqual(preview["captions"], {episode.panels[0].id: remaining})
                self.assertEqual(preview["display_captions"], preview["captions"])
                public = self.ok(self.client.post("/api/export/album", json=options)).text
                self.assertNotIn("First full caption", public)
                (step,) = metadata(public)["books"][0]["album"]["steps"]
                self.assertEqual(step["caption"], remaining)

    def test_legacy_flattened_source_with_unknown_lettering_stays_hidden(self):
        frame = Frame(
            image_url(image_bytes()),
            caption="Unplaced",
            source_caption="Unclassified baked text　Unplaced",
            embedded_lettering=True,
            caption_without_lettering="Unplaced",
        )
        document = render_album(
            TEMPLATE, [Book("Legacy", [frame])], AlbumOptions(include_source_data=True)
        )
        imported = self._import_album(document)
        preview = self.ok(self.client.get(f"/api/episodes/{imported.id}/reading"))
        self.assertEqual(preview["captions"], {imported.panels[0].id: "Unplaced"})
        self.assertEqual(preview["display_captions"], preview["captions"])
        options = {
            **self.options,
            "episode_ids": [imported.id],
            "show_captions": True,
            "deduplicate_captions": False,
        }
        public = self.ok(self.client.post("/api/export/album", json=options)).text
        self.assertNotIn("Unclassified baked text", public)
        (step,) = metadata(public)["books"][0]["album"]["steps"]
        self.assertEqual(step["caption"], "Unplaced")

    def test_show_prompts_uses_adopted_snapshot_and_ignores_broken_new_draft(self):
        published = "夜色中的街角\n对白气泡：「明天见！」"

        def revise(episode):
            episode.lettering_mode = "model"
            episode.adopted("first").parameter_snapshot = {
                "prompt": published,
                "lettering_mode": "model",
                "lettering_texts": ["明天见！"],
            }
            episode.adopted("second").parameter_snapshot = {"prompt": ""}
            episode.panel("first").dialogues = [Dialogue(text="未发布的新台词")]
            episode.panel("first").overrides.raw_prompt = "未发布的画面 refer_image(99)"
            episode.panel("second").overrides.raw_prompt = "另一份未发布草稿"
            episode.strip.lettering = []

        self.ctx.store.update_episode(self.episode.id, revise)
        with mock.patch.object(build, "compile_panel", side_effect=AssertionError("read draft")):
            for lettered in (True, False):
                with self.subTest(lettered=lettered):
                    options = {
                        **self.options,
                        "lettered": lettered,
                        "show_prompts": True,
                        "show_captions": False,
                        "include_source_data": False,
                    }
                    document = self.ok(self.client.post("/api/export/album", json=options)).text
                    self.assertNotIn("未发布", document)
                    self.assertNotIn("sourceData", document)
                    steps = metadata(document)["books"][0]["album"]["steps"]
                    self.assertEqual(steps[0]["prompt"].rstrip(), published)
                    if not lettered:
                        self.assertEqual(steps[1]["prompt"], "")
                    archive = self.ok(
                        self.client.post(
                            "/api/export/portable",
                            json={
                                "episode_ids": [self.episode.id],
                                "format": "zip",
                                "lettered": lettered,
                            },
                        )
                    )
                    self.assertTrue(archive.content.startswith(b"PK"))

    def test_plain_zip_uses_the_same_caption_setting_for_reader_and_manifest(self):
        for lettered in (False, True):
            originals = None
            for show in (None, True, False):
                with self.subTest(lettered=lettered, show=show):
                    options = {"episode_ids": [self.episode.id], "lettered": lettered}
                    if show is not None:
                        options["show_captions"] = show
                    response = self.ok(self.client.post("/api/export/portable", json=options))
                    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
                        manifest = archive.read("manifest.json").decode()
                        reader = archive.read("index.html").decode()
                        files = json.loads(manifest)["books"][0]["files"]
                        images = {f["name"]: archive.read(f["name"]) for f in files}
                    self.assertEqual(len(files), 1 if lettered else 2)
                    if originals is None:
                        originals = images
                    self.assertEqual(images, originals)
                    if show is False:
                        self.assertEqual([f["caption"] for f in files], [""] * len(files))
                        self.assertNotIn("<figcaption>", reader)
                        self.assertNotIn("full caption", manifest + reader)
                    else:
                        self.assertEqual(reader.count("<figcaption>"), len(files))
                        for doc in (reader, manifest):
                            self.assertIn("First full caption", doc)
                            self.assertIn("Second full caption", doc)

    def test_opt_in_hidden_deduplicated_projection_compiles_each_panel_once(self):
        with mock.patch.object(build, "compile_panel", wraps=build.compile_panel) as compiled:
            document = self.ok(
                self.client.post(
                    "/api/export/album", json={**self.options, "include_source_data": True}
                )
            ).text
        self.assertEqual(compiled.call_count, 2)
        payload = metadata(document)
        legacy = payload["books"][0]["album"]
        source = payload["sourceData"]["books"][0]
        self.assertEqual(len(source["frames"]), 1)
        self.assertEqual(source["frames"][0]["caption"], "First full caption　Second full caption")
        self.assertEqual(source["frames"][0]["prompt"], "first positive, Ada\nsecond positive")
        self.assertEqual(source["frames"][0]["sourceRegion"], [0, 0, 320, 620])
        self.assertEqual(source["composition"], {"width": 320, "height": 620})
        self.assertEqual(
            (source["title"], source["synopsis"], source["characterName"], source["storyTitle"]),
            ("Source book", "Resolved Ada", "Ada", "A chapter"),
        )
        self.assertEqual(legacy["steps"][0]["caption"], "")
        self.assertNotIn("prompt", legacy["steps"][0])
        self.assertNotIn("negative-private", document)
        self.assertNotIn(self.asset.id, document)

    def test_default_and_background_export_respect_the_explicit_flag(self):
        for options in (
            self.options,
            {**self.options, "include_source_data": False, "deduplicate_captions": False},
        ):
            document = self.ok(self.client.post("/api/export/album", json=options)).text
            self.assertNotIn("sourceData", document)
            self.assertNotIn("full caption", document)
            self.assertNotIn("first positive", document)
        job = self.ok(
            self.client.post(
                "/api/export/jobs/album", json={**self.options, "include_source_data": True}
            ),
            202,
        )
        self.drain(job)
        exported = self.ok(self.client.get(f"/api/export/jobs/{job['id']}/file")).text
        self.assertEqual(metadata(exported)["sourceData"]["schema"], "mio.album-source.v1")

    def test_originals_and_missing_images_keep_the_same_projection_with_source_data(self):
        self.ctx.store.update_episode(self.episode.id, lambda episode: episode.takes.pop())
        document = self.ok(
            self.client.post(
                "/api/export/album",
                json={**self.options, "lettered": False, "include_source_data": True},
            )
        ).text
        source = metadata(document)["sourceData"]["books"][0]
        self.assertNotIn("composition", source)
        self.assertEqual(len(source["frames"]), 2)
        self.assertEqual(source["frames"][1]["image"], "")
        self.assertEqual(source["frames"][1]["caption"], "Second full caption")
        self.assertEqual(source["frames"][1]["prompt"], "second positive")
