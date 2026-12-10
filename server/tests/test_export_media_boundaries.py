"""Real-image regressions for metadata cleaning and saved-canvas export bounds."""

import base64
import io
import struct
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, ImageChops, ImageDraw

from mio_server.album import media
from mio_server.album.build import episode_book
from mio_server.assets import AssetStore
from mio_server.models import Episode, LetteringLayer, Panel, Series, Strip, Take
from mio_server.pipeline import episode_strip as ES
from mio_server.pipeline import lettering as LT
from mio_server.pipeline import strip as SP
from mio_server.pipeline.file_export import write_png
from mio_server.pipeline.regions import prepare_snapshot
from mio_server.registry import Registry
from mio_server.storage import SQLiteStore

PRIVATE_COMMENT = b"SYNTHETIC_PRIVATE_PROMPT_BETWEEN_JPEG_SCANS"


def progressive_jpeg_with_comment():
    buffer = io.BytesIO()
    with Image.new("RGB", (32, 32), (31, 105, 189)) as image:
        image.save(buffer, "JPEG", progressive=True)
    original = buffer.getvalue()
    scans = [i for i in range(len(original) - 1) if original[i : i + 2] == b"\xff\xda"]
    if len(scans) < 2:
        raise AssertionError("The fixture must have multiple progressive JPEG scans")
    comment = b"\xff\xfe" + struct.pack(">H", len(PRIVATE_COMMENT) + 2) + PRIVATE_COMMENT
    position = scans[1]
    return original[:position] + comment + original[position:], original


def decoded_pixels(data):
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        return image.size, image.mode, image.tobytes()


class ExportMediaBoundaryTests(unittest.TestCase):
    def test_adopted_saved_canvas_keeps_expanded_sfx_in_full_and_bounded_exports(self):
        series = Series(title="Synthetic", variables={"noise": "BOOOOOOOOOOOOOOM"})
        cached = LetteringLayer(
            panel_id="p",
            kind="sfx",
            text="B",
            source_text="{noise}",
            font_size=180,
            box=(320, 450, 480, 490),
            style={"rotation": 90},
        )
        with (
            tempfile.TemporaryDirectory(prefix="mio-expanded-sfx-") as folder,
            closing(SQLiteStore(Path(folder) / "works.sqlite")) as store,
        ):
            assets = AssetStore(Path(folder) / "assets", store)
            original = io.BytesIO()
            with Image.new("RGB", (800, 330), "white") as artwork:
                artwork.save(original, "PNG")
            asset = assets.put(original.getvalue(), source="test-synthetic")
            registry = Registry()
            registry.register("layout", "strip.default", SP.layout)
            ctx = SimpleNamespace(store=store, assets=assets, registry=registry)
            # Exercise both growth from stale display text and an intentionally tall canvas.
            for saved_height in (600, 2600):
                episode = Episode(
                    series_id=series.id,
                    title="Synthetic",
                    order=0,
                    panels=[Panel(id="p", order=0)],
                    takes=[Take(panel_id="p", asset_id=asset.id, status="adopted")],
                    strip=Strip(
                        width=800,
                        height=saved_height,
                        manual=True,
                        panel_boxes={"p": (0, 170, 800, 500)},
                        lettering=[cached.model_copy(deep=True)],
                    ),
                )
                with prepare_snapshot(ctx, series, episode) as bounded:
                    # Draw the author's current text directly on a roomy canvas. Do not use
                    # either renderer's output layer/bounds/height to compute this oracle.
                    expected_layer = cached.model_copy(update={"text": series.variables["noise"]})
                    with Image.new("RGB", (800, 3200), "white") as reference:
                        LT.draw_layer(
                            reference,
                            ImageDraw.Draw(reference),
                            expected_layer,
                            bounded.fonts,
                            bounded.style,
                        )
                        with Image.new("RGB", reference.size, "white") as white:
                            with ImageChops.difference(reference, white) as ink:
                                bounds = ink.getbbox()
                        self.assertIsNotNone(bounds)
                        self.assertGreater(bounds[3], 800)
                        _, _, full_strip, full = ES.render_snapshot(ctx, series, episode)
                        with full:
                            path = Path(folder) / "bounded.png"
                            write_png(bounded, path)
                            with Image.open(path) as streamed:
                                streamed.load()
                                for name, strip, image in (
                                    ("full", full_strip, full),
                                    ("bounded", bounded.strip, streamed),
                                ):
                                    with self.subTest(path=name, saved_height=saved_height):
                                        self.assertEqual(
                                            strip.lettering[0].text, "BOOOOOOOOOOOOOOM"
                                        )
                                        self.assertEqual(image.width, 800)
                                        self.assertGreaterEqual(image.height, saved_height)
                                        self.assertGreaterEqual(
                                            image.height,
                                            bounds[3],
                                            "Expanded source SFX ink is below the export canvas",
                                        )
                                    box = (bounds[0], 800, bounds[2], bounds[3])
                                    with Image.new("RGB", reference.size, "white") as padded:
                                        padded.paste(image, (0, 0))
                                        with (
                                            padded.crop(box) as actual,
                                            reference.crop(box) as wanted,
                                        ):
                                            with ImageChops.difference(
                                                actual, wanted
                                            ) as difference:
                                                with self.subTest(
                                                    path=name,
                                                    saved_height=saved_height,
                                                    check="bottom pixels",
                                                ):
                                                    self.assertIsNone(difference.getbbox())
                self.assertEqual(episode.strip.lettering[0].text, "B")
                self.assertEqual(episode.strip.lettering[0].source_text, "{noise}")
                self.assertEqual(episode.strip.height, saved_height)

    def test_sfx_bounds_release_the_measured_sprite(self):
        measured = []
        original = LT.render_sfx

        def capture(*args, **kwargs):
            image = original(*args, **kwargs)
            measured.append(image)
            return image

        with patch.object(LT, "render_sfx", side_effect=capture):
            LT.sfx_box("BOOM", None, 32, LT.preset_style(), (100, 100))
        self.assertEqual(len(measured), 1)
        try:
            with self.assertRaises(ValueError):
                measured[0].getpixel((0, 0))
        finally:
            measured[0].close()

    def assert_clean_jpeg(self, source, original, exported):
        # Inserting/removing a legal COM segment must not affect the JPEG's decoded pixels.
        self.assertEqual(decoded_pixels(source), decoded_pixels(original))
        self.assertEqual(decoded_pixels(exported), decoded_pixels(original))
        self.assertTrue(exported.startswith(b"\xff\xd8"))
        self.assertNotIn(PRIVATE_COMMENT, exported, "clean export retained scan-between metadata")

    def test_clean_progressive_jpeg_removes_comment_between_scans_losslessly(self):
        source, original = progressive_jpeg_with_comment()
        with Image.open(io.BytesIO(source)) as image:
            image.load()
            exported, mime = media.process(
                "clean", original=source, image=image, stats=media.Stats("clean")
            )
        self.assertEqual(mime, "image/jpeg")
        self.assert_clean_jpeg(source, original, exported)

    def test_original_album_clean_removes_comment_between_scans_losslessly(self):
        source, original = progressive_jpeg_with_comment()
        with (
            tempfile.TemporaryDirectory(prefix="mio-media-boundary-") as folder,
            closing(SQLiteStore(Path(folder) / "works.sqlite")) as store,
        ):
            assets = AssetStore(Path(folder) / "assets", store)
            series = Series(title="Synthetic progressive JPEG")
            asset = assets.put(source, source="test-synthetic")
            episode = Episode(
                series_id=series.id,
                title="Original image",
                order=0,
                panels=[Panel(id="p", order=0)],
                takes=[Take(panel_id="p", asset_id=asset.id, status="adopted")],
            )
            store.create_series(series)
            store.create_episode(episode)
            book = episode_book(
                SimpleNamespace(store=store, assets=assets),
                episode.id,
                lettered=False,
                profile="clean",
            )
            self.assertEqual(len(book.frames), 1)
            header, encoded = book.frames[0].image.split(",", 1)
            self.assertEqual(header, "data:image/jpeg;base64")
            exported = base64.b64decode(encoded, validate=True)
            self.assert_clean_jpeg(source, original, exported)

    def test_png_includes_actual_rotated_sfx_ink_below_nominal_bottom(self):
        layer = LetteringLayer(
            panel_id="p",
            kind="sfx",
            text="BOOOOOOM",
            font_size=180,
            box=(320, 450, 480, 490),
            style={"rotation": 90},
        )
        series = Series(title="Synthetic SFX")
        episode = Episode(
            series_id=series.id,
            title="Bottom SFX",
            order=0,
            panels=[Panel(id="p", order=0)],
            strip=Strip(
                width=800,
                panel_boxes={"p": (0, 170, 800, 500)},
                lettering=[layer],
            ),
        )
        with tempfile.TemporaryDirectory(prefix="mio-sfx-boundary-") as folder:
            with prepare_snapshot(SimpleNamespace(), series, episode) as snapshot:
                path = Path(folder) / "strip.png"
                write_png(snapshot, path)
                # A roomy independent Pillow canvas is the oracle, not content_height/bounds.
                with Image.new("RGB", (800, 1600), "white") as reference:
                    LT.draw_layer(
                        reference,
                        ImageDraw.Draw(reference),
                        layer,
                        snapshot.fonts,
                        snapshot.style,
                    )
                    with Image.new("RGB", reference.size, "white") as white:
                        with ImageChops.difference(reference, white) as ink:
                            bounds = ink.getbbox()
                    self.assertIsNotNone(bounds, "The synthetic SFX must produce visible ink")
                    self.assertGreater(bounds[3], 730, "The fixture must overhang the ending")
                    with Image.open(path) as exported:
                        exported.load()
                        self.assertEqual(exported.width, reference.width)
                        with self.subTest(boundary="height"):
                            self.assertGreaterEqual(
                                exported.height,
                                bounds[3],
                                "PNG height clips actual rotated SFX pixels",
                            )
                        # Exclude title/ending decorations; inspect actual bottom SFX pixels.
                        box = (bounds[0], 730, bounds[2], bounds[3])
                        with Image.new("RGB", reference.size, "white") as padded:
                            padded.paste(exported, (0, 0))
                            with padded.crop(box) as actual, reference.crop(box) as expected:
                                with ImageChops.difference(actual, expected) as difference:
                                    with self.subTest(boundary="pixels"):
                                        self.assertIsNone(
                                            difference.getbbox(),
                                            "Bottom SFX ink differs from uncropped Pillow rendering",
                                        )
