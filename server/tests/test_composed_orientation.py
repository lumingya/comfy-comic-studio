"""Local lettering and saved crops must use the same upright artwork as plain reading."""

import io
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, JpegImagePlugin, PngImagePlugin

from mio_server.album import build
from mio_server.album.edition import iter_edition_pages
from mio_server.album.templates import parse_template
from mio_server.assets import AssetStore
from mio_server.models import Dialogue, Episode, Panel, Series, Strip, Take
from mio_server.pipeline import episode_strip, strip
from mio_server.pipeline.reading import ReadingCache
from mio_server.registry import Registry
from mio_server.storage import SQLiteStore


def transparent_card(palette):
    out = io.BytesIO()
    if palette:
        with Image.new("P", (120, 80)) as image:
            image.putpalette([0, 255, 80, 0, 0, 255, 180, 60, 20])
            image.paste(1, (40, 0, 80, 80))
            image.paste(2, (80, 0, 120, 80))
            image.save(out, "PNG", transparency=bytes([0, 128, 255]))
    else:
        with Image.new("RGBA", (120, 80), (255, 0, 220, 0)) as image:
            image.paste((0, 0, 255, 128), (40, 0, 80, 80))
            image.paste((180, 60, 20, 255), (80, 0, 120, 80))
            image.save(out, "PNG")
    return out.getvalue()


def camera_card(orientation):
    out = io.BytesIO()
    size = (80, 128) if orientation == 6 else (128, 80)
    rotate = Image.Transpose.ROTATE_90 if orientation == 6 else Image.Transpose.ROTATE_270
    with Image.new("RGB", size, (20, 40, 190)) as upright:
        upright.paste((230, 160, 30), (upright.width // 2, 0, *size))
        exif = Image.Exif()
        exif[274] = orientation
        with upright.transpose(rotate) as stored:
            stored.save(out, "JPEG", quality=99, subsampling=0, exif=exif)
    return out.getvalue()


class ComposedOrientationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        store = SQLiteStore(":memory:")
        self.addCleanup(store.close)
        registry = Registry()
        registry.register("layout", "strip.default", strip.layout)
        assets = AssetStore(directory.name, store)
        self.ctx = SimpleNamespace(store=store, registry=registry, assets=assets)
        self.series = store.create_series(Series(title="Cards"))
        self.cards = {
            "rgba": transparent_card(False),
            "palette": transparent_card(True),
            "portrait": camera_card(6),
            "landscape": camera_card(8),
        }
        self.ep = Episode(series_id=self.series.id, title="Cards", order=0, strip=Strip(width=480))
        for index, (pid, data) in enumerate(self.cards.items()):
            asset = assets.put(data)
            self.ep.panels.append(
                Panel(
                    id=pid,
                    order=index,
                    aspect_ratio=f"{asset.width}:{asset.height}",
                    dialogues=[Dialogue(text=f"Card {index}", kind="narration")],
                )
            )
            self.ep.takes.append(
                Take(
                    panel_id=pid,
                    asset_id=asset.id,
                    width=asset.width,
                    height=asset.height,
                    status="adopted",
                    parameter_snapshot={"prompt": ""},
                )
            )

    def test_temporary_layout_reads_only_headers_and_keeps_storage_geometry(self):
        before = self.ep.model_dump()
        with (
            patch.object(self.ctx.assets, "read", side_effect=AssertionError("read full asset")),
            patch.object(PngImagePlugin.PngImageFile, "load", side_effect=AssertionError),
            patch.object(JpegImagePlugin.JpegImageFile, "load", side_effect=AssertionError),
        ):
            layout = build._edition_layout(self.ctx, self.ep, None, lambda: None)
        self.assertEqual(
            [p.aspect_ratio for p in layout.panels], ["120:80", "120:80", "80:128", "128:80"]
        )
        self.assertEqual(self.ep.model_dump(), before)

    def test_edition_with_dialogue_flattens_alpha_and_chooses_the_upright_sheet(self):
        before = self.ep.model_dump()
        pages = list(
            build.iter_episode_pages(
                self.ctx,
                self.series,
                self.ep,
                mode="edition",
                profile="clean",
                deduplicate_captions=True,
            )
        )
        for i, page in enumerate(pages):
            self.assertTrue(page.embedded_lettering)
            self.assertEqual(page.source_caption, f"Card {i}")
            self.assertEqual(page.caption, "")
            with Image.open(io.BytesIO(page.data)) as image:
                self.assertEqual(image.mode, "RGB")
                self.assertEqual(image.size, (page.width, page.height))
                y = image.height * 3 // 4
                if i < 2:
                    self.assertEqual(image.getpixel((image.width // 6, y)), (255, 255, 255))
                    self.assertEqual(image.getpixel((image.width // 2, y)), (127, 127, 255))
                    self.assertEqual(image.getpixel((image.width * 5 // 6, y)), (180, 60, 20))
                else:
                    self.assertGreater(image.getpixel((image.width // 4, y))[2], 180)
                    self.assertGreater(image.getpixel((image.width * 3 // 4, y))[0], 220)
        layout = {"frames": [{"x": 0, "y": 0, "width": 320, "height": 320}]}
        template = parse_template(
            {
                "id": "cards",
                "title": "Cards",
                "edition": {
                    "width": 320,
                    "height": 480,
                    "orientation": "page",
                    "pages": [layout],
                    "landscape_pages": [layout],
                },
            }
        )
        for sheet, size in zip(
            iter_edition_pages(pages[2:], template), [(320, 480), (480, 320)], strict=True
        ):
            with sheet.image as image:
                self.assertEqual(image.size, size)
        self.assertEqual(self.ep.model_dump(), before)
        originals = build.iter_episode_pages(
            self.ctx, self.series, self.ep, mode="edition", lettered=False, profile="archive"
        )
        for page, take in zip(originals, self.ep.takes, strict=True):
            self.assertEqual(page.data, self.cards[take.panel_id])
            asset = self.ctx.store.get_asset(take.asset_id)
            self.assertEqual((asset.width, asset.height), (take.width, take.height))

    def test_saved_crops_match_reading_full_strip_and_edition_down_to_the_edges(self):
        self.ep.strip = Strip(
            manual=True,
            width=320,
            height=1400,
            background="#204060",
            panel_boxes={
                pid: (32, 180 + i * 240, 288, 372 + i * 240) for i, pid in enumerate(self.cards)
            },
            crops={
                "rgba": (0, 0, 2 / 3, 1),
                "palette": (0, 0, 2 / 3, 1),
                "portrait": (0.5, 0, 1, 1),
                "landscape": (0.5, 0, 1, 1),
            },
        )
        ep = self.ctx.store.create_episode(self.ep)
        before = ep.model_dump()
        reading = ReadingCache().get(self.ctx, ep.id, None, 320)
        self.assertEqual(reading.preview.panel_boxes, ep.strip.panel_boxes)
        pages = build.iter_episode_pages(self.ctx, self.series, ep, mode="edition", profile="clean")
        _, _, _, full = episode_strip.render_snapshot(self.ctx, self.series, ep)
        with full, Image.new("RGB", (80, 80), "#204060") as paper:
            paper.paste((16, 32, 176), (40, 0, 80, 80))
            with paper.resize((256, 192), Image.Resampling.LANCZOS) as expected:
                for pid, page in zip(self.cards, pages, strict=True):
                    with (
                        self.subTest(pid=pid),
                        Image.open(io.BytesIO(page.data)) as frame,
                        Image.open(io.BytesIO(reading.images[pid])) as preview,
                        full.crop(ep.strip.panel_boxes[pid]) as crop,
                    ):
                        self.assertEqual(frame.size, (256, 192))
                        self.assertEqual(frame.tobytes(), preview.tobytes())
                        self.assertEqual(frame.tobytes(), crop.tobytes())
                        if pid in ("rgba", "palette"):
                            self.assertEqual(frame.tobytes(), expected.tobytes())
                        else:
                            self.assertGreater(min(frame.getextrema()[0]), 220)
        self.assertEqual(ep.model_dump(), before)
        self.assertEqual(self.ctx.store.get_episode(ep.id).model_dump(), before)
