"""Page geometry, source correspondence and bounded processing for book editions."""

from __future__ import annotations

import io
import tempfile
import unittest
import weakref
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from mio_server.album.build import Page
from mio_server.album.edition import iter_edition_pages
from mio_server.album.edition_html import write_html
from mio_server.album.media import Stats
from mio_server.album.render import Book, Frame
from mio_server.album.templates import TemplateError, builtin_templates, parse_template, summary


def artwork(size=(48, 24), color="red") -> Page:
    output = io.BytesIO()
    with Image.new("RGBA", size, color) as image:
        image.paste("blue", (image.width // 2, 0, image.width, image.height))
        image.save(output, "PNG")
    return Page(output.getvalue(), "image/png", "画面", "台词", "prompt", *size, [])


def frame(x=0, y=0, width=160, height=160, **extra):
    return dict(x=x, y=y, width=width, height=height, **extra)


def template(**overrides):
    edition = {"width": 320, "height": 320, "pages": [{"frames": [frame()]}], **overrides}
    return parse_template({"id": "custom", "title": "册", "edition": edition})


class EditionTests(unittest.TestCase):
    def test_layout_only_shell_roundtrip_and_legacy_validation(self):
        tpl = template(actions=["reorder"])
        self.assertIn("{{image}}", tpl.html)
        self.assertEqual(parse_template(tpl.model_dump()), tpl)
        self.assertEqual(summary(tpl, "user")["edition"], tpl.edition.model_dump())
        for invalid in [
            {"id": "custom", "title": "册"},
            {**tpl.model_dump(), "html": ""},
            {**tpl.model_dump(), "html": tpl.html + "<script></script>"},
        ]:
            with self.assertRaises(TemplateError):
                parse_template(invalid)

    def test_invalid_or_expensive_layouts_fail_before_rendering(self):
        for changes in [
            {"width": 6000, "height": 6000},
            {"actions": ["arbitrary-code"]},
            {"actions": ["browse"]},
            {"actions": ["zoom", "zoom"]},
            {"orientation": "page"},
            {
                "orientation": "page",
                "height": 640,
                "landscape_pages": [{"frames": [frame(), frame(x=160)]}],
            },
            {"pages": []},
            {"pages": [{"frames": [frame()]}] * 17},
            {"pages": [{"frames": [frame()] * 33}]},
            {"pages": [{"frames": [frame(width=321)]}]},
            {"pages": [{"frames": [frame(focal_y=101)]}]},
            {"pages": [{"frames": [frame(), frame(x=159)]}]},
            {"pages": [{"frames": [frame()], "partials": [{"frames": [frame()]}]}]},
            {"pages": [{"frames": [frame()], "labels": [frame(field="title", color="#000000")]}]},
            {
                "pages": [
                    {"frames": [frame()], "labels": [frame(y=160, field="prompt", color="#000000")]}
                ]
            },
            {
                "pages": [
                    {
                        "frames": [frame()],
                        "lines": [dict(x1=0, x2=320, y1=0, y2=0, color="#000000")],
                    }
                ]
            },
            {"paper": "url(http://example.org)"},
        ]:
            with self.subTest(changes=changes), self.assertRaises(TemplateError):
                template(**changes)

    def test_laziness_source_positions_cycle_and_final_partial(self):
        sources = [artwork(), None, artwork(), artwork(), artwork()]
        seen = []

        def stream():
            for i, source in enumerate(sources):
                seen.append(i)
                yield source

        tpl = template(
            pages=[
                {"frames": [frame(), frame(x=160)], "partials": [{"frames": [frame(width=320)]}]},
                {"frames": [frame(y=160)], "paper": "#102030"},
            ]
        )
        results = iter_edition_pages(stream(), tpl)
        self.assertFalse(seen)
        first = next(results)
        with first.image as image:
            self.assertEqual(image.mode, "RGB")
            self.assertEqual(seen, [0, 1, 2])
            self.assertEqual([f.index for f in first.frames], [0, 2])
            self.assertIs(first.frames[1].source, sources[2])
            self.assertEqual(first.frames[1].box, (160, 40, 320, 120))
        second = next(results)
        with second.image as image:
            self.assertEqual(image.getpixel((0, 0)), (16, 32, 48))
            self.assertEqual(second.frames[0].box, (0, 200, 160, 280))
        final = next(results)
        with final.image:
            self.assertEqual(final.number, 3)
            self.assertEqual(final.frames[0].box, (0, 0, 320, 160))
        self.assertEqual(list(results), [])
        self.assertEqual(list(iter_edition_pages([None], tpl)), [])

    def test_focal_cover_and_contain_with_transparency(self):
        tpl = template(
            pages=[
                {
                    "frames": [
                        frame(fit="cover", focal_x=0),
                        frame(x=160, fit="cover", focal_x=100),
                        frame(y=160, focal_y=100),
                    ]
                }
            ]
        )
        page = next(iter_edition_pages([artwork(), artwork(), artwork(color=(0, 0, 0, 0))], tpl))
        with page.image as image:
            self.assertEqual(image.getpixel((80, 80)), (255, 0, 0))
            self.assertEqual(image.getpixel((240, 80)), (0, 0, 255))
            self.assertEqual(image.getpixel((5, 300)), (255, 255, 255))
            self.assertEqual(page.frames[2].box, (0, 240, 160, 320))

    def test_each_sheet_can_reevaluate_direction_by_majority_including_partial(self):
        portrait = {"frames": [frame(), frame(x=160), frame(y=160)]}
        landscape = {
            "frames": [frame(), frame(x=160), frame(x=320)],
            "partials": [{"frames": [frame(width=480, height=320)]}],
        }
        wide, tall = artwork(), artwork((24, 48))
        sources = [wide, tall, tall, None, tall, wide, wide, tall]
        for orientation, sizes in [
            ("page", [(320, 480), (480, 320), (320, 480)]),
            ("episode", [(480, 320)] * 3),
        ]:
            tpl = template(
                height=480, orientation=orientation, pages=[portrait], landscape_pages=[landscape]
            )
            positions = []
            for sheet, size in zip(iter_edition_pages(sources, tpl), sizes, strict=True):
                with sheet.image as image:
                    self.assertEqual(image.size, size)
                    positions.extend(f.index for f in sheet.frames)
                    if sheet.number == 3:
                        expected = (
                            (40, 0, 120, 160) if orientation == "page" else (160, 0, 320, 320)
                        )
                        self.assertEqual(sheet.frames[0].box, expected)
            self.assertEqual(positions, [0, 1, 2, 4, 5, 6, 7])

    def test_even_split_uses_printed_area_of_the_matching_tail(self):
        frames = [frame(), frame(x=160), frame(y=160)]
        missing = {"frames": frames}
        large = {
            "frames": frames,
            "partials": [
                {"frames": [frame(width=310, height=160), frame(y=160, width=310, height=160)]}
            ],
        }
        for portrait, landscape, expected in [
            (missing, large, (480, 320)),
            (large, missing, (320, 480)),
            (large, large, (320, 480)),
        ]:
            tpl = template(
                height=480, orientation="page", pages=[portrait], landscape_pages=[landscape]
            )
            first = next(iter_edition_pages([artwork(), artwork((24, 48))], tpl))
            with first.image as image:
                self.assertEqual(image.size, expected)

    def test_click_areas_and_lightbox_actions_are_explicit_without_losing_image_references(self):
        page = artwork()
        with tempfile.TemporaryDirectory() as folder:
            source, output = Path(folder) / "art.png", Path(folder) / "album.html"
            source.write_bytes(page.data)
            token = "mio-spooled-art"
            book = Book("画", [Frame(token, name="图一", width=page.width, height=page.height)])
            for actions in ([], ["zoom"], ["zoom", "browse"], ["reorder"]):
                tpl = template(actions=actions)
                sheet = next(iter_edition_pages([page], tpl))
                write_html(
                    tpl,
                    "画",
                    [book],
                    [(0, sheet)],
                    output,
                    folder,
                    {token: (page.mime, source)},
                    Stats("clean"),
                    {},
                    lambda: None,
                )
                content = output.read_text(encoding="utf-8")
                self.assertIn('data-mio-asset="asset_0"', content)
                self.assertEqual(
                    '<button type="button" data-ag-view data-mio-zoom' in content, "zoom" in actions
                )
                self.assertEqual("<span data-mio-art style=" in content, "zoom" in actions)
                for name in ("zoom", "browse"):
                    self.assertIn(
                        f'data-mio-{name}-enabled="{str(name in actions).lower()}"', content
                    )

    def test_iterator_releases_previous_sheet_and_its_sources(self):
        sheets = iter_edition_pages((artwork() for _ in range(3)), template())
        first = next(sheets)
        source = weakref.ref(first.frames[0].source)
        image = weakref.ref(first.image)
        first.image.close()
        del first
        second = next(sheets)
        with second.image:
            self.assertIsNone(source())
            self.assertIsNone(image())
        sheets.close()

    def test_titles_lines_and_number_use_only_their_own_space(self):
        tpl = template(
            pages=[
                {
                    "frames": [frame()],
                    "labels": [
                        frame(y=160, height=40, field="title", color="#000000"),
                        frame(y=200, height=40, field="episode_title", color="#000000"),
                        frame(y=240, height=40, field="number", color="#000000"),
                    ],
                    "lines": [dict(x1=0, x2=319, y1=290, y2=290, color="#102030", width=3)],
                }
            ]
        )
        title = "Long title " * 100
        page = next(iter_edition_pages([artwork()], tpl, title=title, episode_title=title))
        with page.image as image:
            self.assertEqual(image.getpixel((1, 290)), (16, 32, 48))
            self.assertEqual(image.crop((160, 160, 320, 280)).getextrema(), ((255, 255),) * 3)
            self.assertEqual(image.crop((0, 200, 160, 240)).getextrema(), ((255, 255),) * 3)
            self.assertLess(image.crop((0, 160, 160, 200)).getextrema()[0][0], 255)
            self.assertLess(image.crop((0, 240, 160, 280)).getextrema()[0][0], 255)

    def test_resource_limits_and_cancellation(self):
        for name in ("MAX_IMAGE_PIXELS", "MAX_IMAGE_BYTES", "MAX_SHEET_BYTES"):
            with patch("mio_server.album.edition." + name, 5), self.assertRaises(ValueError):
                next(iter_edition_pages([artwork()], template()))

        def cancel():
            raise InterruptedError

        with self.assertRaises(InterruptedError):
            next(iter_edition_pages([artwork()], template(), checkpoint=cancel))

    def test_curated_templates_keep_each_picture_complete_and_place_tail_pages(self):
        builtins = {tpl.id: tpl for tpl in builtin_templates()}
        self.assertIsNone(summary(builtins["mio-fit"], "builtin")["edition"])
        for name, count in [("tideline", 1), ("color-issue", 4), ("blue-hour", 3)]:
            tpl = builtins["export-" + name]
            spec = tpl.edition
            self.assertEqual(
                spec.actions, ["zoom", "browse"] if count == 1 else ["reorder", "zoom", "browse"]
            )
            self.assertEqual(spec.orientation, "episode" if count == 3 else "page")
            for layout in spec.pages + spec.landscape_pages:
                self.assertEqual(len(layout.frames), count)
                self.assertEqual({len(p.frames) for p in layout.partials}, set(range(1, count)))
                for group in [layout, *layout.partials]:
                    self.assertTrue(all(f.fit == "contain" for f in group.frames))
            with self.subTest(name=name):
                sheets = iter_edition_pages([None] + [artwork()] * (count + 1), tpl)
                first = next(sheets)
                with first.image as image:
                    self.assertGreater(image.width, image.height)
                    self.assertEqual(len(first.frames), count)
                    self.assertEqual([f.index for f in first.frames], list(range(1, count + 1)))
                final = next(sheets)
                with final.image:
                    self.assertEqual(len(final.frames), 1)
                    self.assertEqual(final.frames[0].index, count + 1)
                self.assertEqual(list(sheets), [])
