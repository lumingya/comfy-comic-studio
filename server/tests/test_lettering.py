import io
import unittest
from contextlib import closing
from traceback import extract_tb
from unittest.mock import patch
from weakref import ref

from PIL import Image, ImageChops, ImageDraw, ImageFont

from mio_server.models import (
    Dialogue,
    DialogueKind,
    LetteringLayer,
    LetterStyle,
    PanelCharacter,
    PanelWidth,
    Series,
)
from mio_server.pipeline import backdrop as BD
from mio_server.pipeline import layout as LY
from mio_server.pipeline import lettering as LT
from mio_server.pipeline import story as ST
from mio_server.pipeline import strip as SP
from mio_server.pipeline import vertical as VT

from .story_fixture import make_story

# Shared with web/src/pages/canvas/vertical.test.ts: keep both in sync.
VERTICAL_SAMPLES = {
    "你好，世界。": ["你好︐世界︒"],
    "「真的吗？！」": ["﹁真的吗⁈﹂"],
    "等等……": ["等等︙︙"],
    "好!!": ["好‼"],
}


def project(n=4):
    series = Series(title="雨夜")
    bible, episode = ST.from_story(make_story(n), series.id)
    series.bible = bible
    images = {p.id: Image.new("RGB", (832, 1216), (140, 150, 160)) for p in episode.panels}
    return series, episode, images


class VerticalTests(unittest.TestCase):
    def test_presentation_forms_and_combined_pairs(self):
        for text, cols in VERTICAL_SAMPLES.items():
            self.assertEqual(VT.columns(text, 10), cols, text)

    def test_columns_are_balanced_and_obey_kinsoku(self):
        cols = VT.columns("一二三四五六七八九十。", 5)
        self.assertTrue(all(len(c) <= 5 for c in cols[:-1]))
        self.assertFalse(any(c[0] in VT.NO_START for c in cols))
        self.assertEqual("".join(cols), "一二三四五六七八九十︒")
        cols = VT.columns("一二三「四五六", 4)
        self.assertFalse(any(c[-1] in VT.NO_END for c in cols[:-1]))

    def test_cells_run_right_to_left(self):
        cells = VT.cell_centers(["一二", "三"], (100, 100), 20, 6)
        (_, x1, y1), (_, _, y2), (_, x3, _) = cells
        self.assertGreater(x1, x3)  # first column is the rightmost
        self.assertGreater(y2, y1)


class BackdropTests(unittest.TestCase):
    def test_stops_and_sampling(self):
        self.assertIsNone(BD.parse_stops("transparent"))
        stops = BD.parse_stops("#000>#ffffff>#000000")
        self.assertEqual(stops, [(0, 0, 0), (255, 255, 255), (0, 0, 0)])
        self.assertEqual(BD.sample(stops, 0.5), (255, 255, 255))
        self.assertFalse(BD.valid_spec("red"))
        self.assertEqual(BD.ink_for((10, 10, 20)), "white")

    def test_track_flows_behind_inset_panels(self):
        series, episode, images = project(3)
        a, b, c = episode.ordered_panels()
        a.transition_background = "#101010"
        b.width_mode = PanelWidth.inset
        b.transition_background = "#101010"
        strip, scaled = SP.layout(series, episode, images)
        image = SP.render(series, episode, strip, scaled)
        box = strip.panel_boxes[b.id]
        mid = round((box[1] + box[3]) / 2)
        self.assertEqual(image.getpixel((5, mid)), (16, 16, 16))  # margin beside the inset
        self.assertEqual(image.getpixel((5, round(box[3]) + 10)), (16, 16, 16))

    def test_frameless_mask_fades_edges(self):
        mask = BD.frameless_mask((200, 100))
        self.assertLess(mask.getpixel((0, 50)), 40)
        self.assertEqual(mask.getpixel((100, 50)), 255)


class SfxTests(unittest.TestCase):
    def test_glyph_effects(self):
        style = LetterStyle(effect="grow")
        glyphs = LT.glyph_layout("轰隆隆", 40, style, False, lambda ch, s: s)
        self.assertLess(glyphs[0]["size"], glyphs[-1]["size"])
        self.assertAlmostEqual(glyphs[0]["x"] + glyphs[-1]["x"], 0, delta=glyphs[-1]["size"])
        shake = LT.glyph_layout("咚咚", 40, LetterStyle(effect="shake"), False, lambda c, s: s)
        self.assertEqual(shake[0]["angle"], -shake[1]["angle"])
        vertical = LT.glyph_layout("啊啊", 40, LetterStyle(), True, lambda c, s: s)
        self.assertEqual(vertical[0]["x"], 0)
        self.assertLess(vertical[0]["y"], vertical[1]["y"])

    def test_rotation_expands_the_rendered_layer(self):
        flat = LT.render_sfx("轰隆隆", None, 40, LetterStyle())
        tilted = LT.render_sfx("轰隆隆", None, 40, LetterStyle(rotation=30))
        self.assertGreater(tilted.height, flat.height)
        self.assertEqual(flat.mode, "RGBA")

    def test_invalid_sfx_colours_fail_before_allocating_pixels(self):
        for field in ("fill", "stroke"):
            style = LetterStyle(**{field: "invalid-color"})
            with self.subTest(field=field), patch.object(Image, "new", wraps=Image.new) as allocate:
                try:
                    LT.render_sfx("BOOM", None, 20, style)
                except ValueError as error:
                    self.assertIn("invalid-color", str(error))
                    frames = [frame.name for frame in extract_tb(error.__traceback__)]
                    self.assertIn("getcolor", frames)
                    allocate.assert_not_called()
                else:
                    self.fail("invalid colour unexpectedly rendered")

    def test_retained_sfx_glyph_failure_releases_tile_and_preserves_borrowed_draw(self):
        tiles, draws = [], []
        init_draw = ImageDraw.ImageDraw.__init__

        def track_draw(draw, tile, *args, **kwargs):
            init_draw(draw, tile, *args, **kwargs)
            if tile.mode == "RGBA":
                tiles.append(tile)
                draws.append(ref(draw))

        failure = MemoryError("rasterize SFX")
        layer = LetteringLayer(kind="sfx", text="B", font_size=20, box=(0, 0, 64, 64))
        with closing(Image.new("RGB", (64, 64))) as canvas:
            borrowed = ImageDraw.Draw(canvas)
            with (
                patch.object(ImageDraw.ImageDraw, "__init__", new=track_draw),
                patch.object(ImageFont.FreeTypeFont, "getmask2", side_effect=failure),
            ):
                try:
                    LT.draw_layer(canvas, borrowed, layer, {}, LY.Style())
                except MemoryError as error:
                    self.assertIs(error, failure)
                    frames = [frame.name for frame in extract_tb(error.__traceback__)]
                    self.assertIn("text", frames)
                    self.assertTrue(draws)
                    self.assertTrue(all(draw() is None for draw in draws))
                    for tile in tiles:
                        with self.assertRaises(ValueError):
                            tile.getpixel((0, 0))
                    borrowed.point((0, 0), fill="red")
                    self.assertEqual(canvas.getpixel((0, 0)), (255, 0, 0))
                else:
                    self.fail("glyph failure unexpectedly ignored")

    def test_sfx_colours_match_native_text_and_ignore_disabled_stroke(self):
        for stroke, width in (("gold", 2), ("invalid-color", 0)):
            style = LetterStyle(fill="#204e94", stroke=stroke, stroke_width=width)
            with (
                self.subTest(stroke=stroke),
                closing(Image.new("RGBA", (64, 64))) as tile,
                closing(LT.render_sfx("B", None, 20, style)) as actual,
            ):
                ImageDraw.Draw(tile).text(
                    (32, 32),
                    "B",
                    font=LY.load_font(None, 20),
                    anchor="mm",
                    fill=style.fill,
                    stroke_width=width,
                    stroke_fill=stroke,
                )
                with closing(tile.crop(tile.getbbox())) as expected:
                    self.assertEqual(actual.size, expected.size)
                    self.assertEqual(actual.tobytes(), expected.tobytes())

    def test_auto_sfx_gets_a_preset_style_and_renders(self):
        series, episode, images = project(2)
        episode.panels[0].dialogues = [Dialogue(text="砰", kind=DialogueKind.sfx)]
        strip, scaled = SP.layout(series, episode, images)
        sfx = [l for l in strip.lettering if l.kind == DialogueKind.sfx]
        self.assertEqual(sfx[0].style.preset, LT.DEFAULT_SFX_PRESET)
        strip.lettering.append(
            LetteringLayer(kind=DialogueKind.sfx, text="咔", box=(10, 10, 90, 90), style=None)
        )
        SP.render(series, episode, strip, scaled)


class PlacementTests(unittest.TestCase):
    def test_custom_size_renders_with_pillow_memory_font_without_system_fonts(self):
        with patch.object(LY, "find_font", return_value=None):
            style = LY.Style(font_path=None, bold_path=None)
        self.assertIsNone(style.font_path)
        self.assertIsNone(style.bold_path)
        fonts = {
            "text": LY.load_font(style.font_path, style.font_size),
            "caption": LY.load_font(style.bold_path or style.font_path, style.caption_size),
        }
        for font in fonts.values():
            self.assertIsInstance(font, ImageFont.FreeTypeFont)
            self.assertIsInstance(font.path, io.BytesIO)
            self.assertEqual(font.path.read(), b"")  # the failing reload used this exhausted stream
        for kind in (
            DialogueKind.speech,
            DialogueKind.thought,
            DialogueKind.narration,
            DialogueKind.caption,
        ):
            for vertical in (False, True):
                with self.subTest(kind=kind, vertical=vertical):
                    image = Image.new("RGB", (320, 240), "white")
                    blank = image.copy()
                    layer = LetteringLayer(
                        kind=kind,
                        text="Memory font",
                        box=(20, 20, 300, 220),
                        font_size=24,
                        vertical=vertical,
                    )
                    with patch.object(LY, "draw_bubble", wraps=LY.draw_bubble) as draw:
                        LT.draw_layer(image, ImageDraw.Draw(image), layer, fonts, style)
                    drawn_font = LY.font_for(kind.value, draw.call_args.args[2])
                    self.assertEqual(drawn_font.size, 24)
                    self.assertEqual(
                        drawn_font.font_bytes, LY.font_for(kind.value, fonts).font_bytes
                    )
                    self.assertIsNotNone(ImageChops.difference(image, blank).getbbox())
        self.assertEqual(fonts["text"].size, style.font_size)
        self.assertEqual(fonts["caption"].size, style.caption_size)

    def test_estimated_faces_follow_positions(self):
        series, episode, _ = project(1)
        panel = episode.panels[0]
        panel.shot = "medium"
        panel.characters = [
            PanelCharacter(character_id="a", position="left"),
            PanelCharacter(character_id="b", position="right"),
        ]
        faces = LT.estimated_faces(panel)
        self.assertLess(faces[0]["box"][0], faces[1]["box"][0])
        self.assertTrue(all(f["estimated"] for f in faces))
        detected = [{"character": "a", "box": (0.1, 0.1, 0.2, 0.2)}]
        merged = LT.faces_for(panel, detected)
        self.assertEqual([f["character"] for f in merged], ["a", "b"])
        panel.shot = "wide"
        self.assertEqual(LT.estimated_faces(panel), [])

    def test_bridge_bubble_straddles_the_gutter(self):
        series, episode, images = project(3)
        first, second, _ = episode.ordered_panels()
        first.gap_after = 40
        first.dialogues = [Dialogue(speaker_id=None, text="这句话跨过格子", bridge=True)]
        strip, _ = SP.layout(series, episode, images)
        bridge = next(l for l in strip.lettering if l.bridge_to)
        self.assertEqual(bridge.bridge_to, second.id)
        top, bottom = strip.panel_boxes[first.id][3], strip.panel_boxes[second.id][1]
        self.assertLess(bridge.box[1], top)
        self.assertGreater(bridge.box[3], bottom)

    def test_vertical_strip_sets_vertical_layers(self):
        series, episode, images = project(2)
        episode.strip.text_direction = "vertical"
        episode.panels[0].dialogues = [Dialogue(text="竖排的台词，看看效果。")]
        strip, scaled = SP.layout(series, episode, images)
        speech = [l for l in strip.lettering if l.kind == DialogueKind.speech]
        self.assertTrue(speech and all(l.vertical for l in speech))
        box = speech[0].box
        self.assertGreater(box[3] - box[1], box[2] - box[0])  # taller than wide
        SP.render(series, episode, strip, scaled)

    def test_speech_and_thought_bubbles_render_antialiased_edges(self):
        fonts = {
            "text": LY.load_font(LY.Style().font_path, 24),
            "caption": LY.load_font(LY.Style().bold_path, 20),
            "sfx": LY.load_font(LY.Style().bold_path, 40),
        }
        for kind in ("speech", "thought"):
            with self.subTest(kind=kind):
                im = Image.new("RGB", (320, 220), (120, 140, 180))
                p = LY.Placement("p", kind, "测试", ["测试"], (40, 30, 220, 120), (160, 175))
                LY.draw_bubble(ImageDraw.Draw(im), p, fonts, LY.Style(), text=False)
                border = [im.getpixel((130, y)) for y in range(25, 36)]
                intermediate = [
                    px for px in border if px not in ((120, 140, 180), (0, 0, 0), (255, 255, 255))
                ]
                self.assertTrue(intermediate, border)


if __name__ == "__main__":
    unittest.main()
