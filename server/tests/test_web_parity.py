"""Pin the canvas maths shared by the server and the web editor to one fixture.

``web/src/pages/canvas/parity.json`` holds server results for vertical text, SFX glyph
layout and the transition-background track.  This test checks the Python side still
produces them; ``parity.test.ts`` checks the TypeScript mirrors do.  Regenerate after an
intentional change with ``python server/tests/test_web_parity.py --write``.
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "web" / "src" / "pages" / "canvas" / "parity.json"

if __package__ in (None, ""):
    sys.path.insert(0, str(ROOT / "server"))

from PIL import Image  # noqa: E402

from mio_server.imaging import crop_box  # noqa: E402
from mio_server.models import LetteringLayer, LetterStyle  # noqa: E402
from mio_server.pipeline import backdrop, layout, vertical  # noqa: E402
from mio_server.pipeline.lettering import glyph_layout, layer_lines, text_fits  # noqa: E402
from mio_server.pipeline.strip_titles import title_lines  # noqa: E402

VERTICAL_TEXTS = [
    "你好，世界。",
    "等一下！！真的吗？！",
    "「走吧」——他说……",
    "OK2026年",
    "（小声）别出声",
]
SFX_TEXTS = ["砰！", "轰隆隆", "ドキドキ", "BANG"]
TRACK = {
    "background": "#ffffff",
    "height": 1400,
    "panels": [
        {"id": "a", "transition_background": "transparent", "box": [40, 40, 760, 400]},
        {"id": "b", "transition_background": "#1b1f2e", "box": [40, 460, 760, 800]},
        {"id": "c", "transition_background": "#1b1f2e>#ffffff", "box": [40, 900, 760, 1100]},
        {"id": "d", "transition_background": "", "box": [40, 1250, 760, 1360]},
    ],
    "rows": [0, 100, 420, 600, 820, 850, 1000, 1180, 1300, 1399],
}


def advance(ch: str, size: int) -> float:
    """Same estimate as ``advance`` in sfx.ts (CJK square, Latin 0.6 em)."""
    return size * 0.6 if ord(ch) <= 0x24F else size


def lettering_samples() -> list[dict]:
    """Use a fixed font metric so no installed font is needed on either side."""
    rows = []
    letter = "如果能在大雨停下来之前把信寄出去，你就能在春天抵达以前听见那棵树上风铃的声音。"
    for kind, text, size, upright, strip_width, box in (
        ("speech", "她听见了。", 27, False, 800, None),
        ("speech", "她的名字叫 Olivia，明天要搭 Midnight Express 去海边。", 22, False, 320, None),
        ("thought", "海报上写着：FindingTheMoonlightThroughTheLeaves。", 22, False, 320, None),
        ("speech", "今晚，不要忘了。\n第二班车，九点四十。", 27, False, 320, None),
        ("speech", letter, 18, False, 320, None),
        ("narration", letter, 27, False, 320, None),
        ("caption", "从街道的尽头，传来了欢呼声。", 22, False, 320, None),
        ("speech", letter * 2, 18, True, 320, None),
        ("thought", "\n".join("海岸灯火风雨雷电雪霜月光"), 10, True, 320, None),
        ("narration", "等一下！！真的吗？！", 27, True, 800, None),
        ("speech", "别忘了带伞。\r\n\n不用等我了。", 22, False, 800, (146, 150)),
        ("thought", "夏天" + "！" * 26, 18, False, 320, (168, 170)),
        ("narration", "一阵风吹过，车站的风铃又响了起来。", 27, True, 800, (200, 182)),
        ("caption", "天亮了。\n我们该走了。", 28, False, 320, (174, 46)),
        ("speech", "她听见风铃响了两声，轻轻推开了门。", 30, False, 320, (232, 125)),
        ("thought", "还有一场雨，明天出发。", 31, True, 320, (144, 192)),
    ):
        style = layout.Style(width=strip_width)
        font = SimpleNamespace(size=size, getlength=lambda s, z=size: sum(advance(c, z) for c in s))
        spec = {"kind": kind, "text": text, "vertical": upright}
        if box is None:
            limit = strip_width - 24 if strip_width == 320 else None
            _, w, h, _ = layout.measure_text(spec, style, font, limit)
        else:
            w, h = box
        layer = LetteringLayer(
            text=text,
            source_text=text,
            manual_text=bool(box),
            kind=kind,
            box=(3, 11, w + 3, h + 11),
            vertical=upright,
        )
        lines, _ = layer_lines(layer, font, style)
        rows.append(
            {
                "kind": kind,
                "text": text,
                "size": size,
                "vertical": upright,
                "stripWidth": strip_width,
                "generated": box is None,
                "w": w,
                "h": h,
                "lines": lines,
                "fits": text_fits(layer, font, style),
            }
        )
    return rows


def build() -> dict:
    crops = [
        {"source": [w, h], "frame": [fw, fh], "rect": crop_box((w, h), fw / fh)}
        for w, h, fw, fh in (
            (1448, 1086, 800, 240),
            (600, 1800, 800, 400),
            (1600, 900, 800, 1200),
            (832, 1109, 800, 1067),
            (923, 521, 700, 833),
            (800, 800, 600, 600),
        )
    ]
    headings = []
    for width, text in (
        (800, "雨停以后，信会抵达"),
        (320, "雨停以后，信会抵达"),
        (800, "第十二话　从山那边寄来的信，终于抵达了雨后小镇的最后一站"),
        (320, "第一封信\n来自未来的小镇。"),
        (480, "Letters from the mountains, all the way back to you"),
        (320, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"),
        (320, "海岸的彼端。" * 25),
    ):
        lines, size = title_lines(text, width, lambda s: sum(advance(c, 40) for c in s))
        headings.append({"width": width, "text": text, "lines": lines, "size": size})
    vert = []
    for text in VERTICAL_TEXTS:
        for max_chars in (3, 5):
            cols = vertical.columns(text, max_chars)
            vert.append(
                {
                    "text": text,
                    "max": max_chars,
                    "glyphs": vertical.glyphs(text),
                    "columns": [list(c) for c in cols],
                    "block": list(vertical.block_size(cols, 30, 6)),
                    "cells": [
                        [ch, x, y] for ch, x, y in vertical.cell_centers(cols, (200, 100), 30, 6)
                    ],
                }
            )
    sfx = []
    for text in SFX_TEXTS:
        for effect in ("none", "grow", "shake", "arc"):
            for vert_flag in (False, True):
                style = LetterStyle(effect=effect, letter_spacing=4)
                sfx.append(
                    {
                        "text": text,
                        "effect": effect,
                        "vertical": vert_flag,
                        "glyphs": glyph_layout(text, 48, style, vert_flag, advance),
                    }
                )
    panels = [SimpleNamespace(**p) for p in TRACK["panels"]]
    canvas = Image.new("RGB", (800, TRACK["height"]), TRACK["background"])
    backdrop.paint_track(canvas, TRACK["background"], panels, {p.id: p.box for p in panels})
    colors = [list(backdrop.color_at(canvas, y)) for y in TRACK["rows"]]
    samples = [
        {"stops": stops, "t": t, "rgb": list(backdrop.sample([tuple(s) for s in stops], t))}
        for stops in ([[0, 0, 0], [255, 255, 255]], [[255, 0, 0], [0, 0, 255], [0, 255, 0]])
        for t in (0, 0.25, 0.5, 0.8, 1)
    ]
    specs = ["", "transparent", "#fff", "#1b1f2e", "#000>#fff", "#12345", "red", "#000>"]
    return {
        "crops": crops,
        "headings": headings,
        "lettering": lettering_samples(),
        "vertical": vert,
        "sfx": sfx,
        "track": {**TRACK, "colors": colors},
        "samples": samples,
        "specs": [{"spec": s, "valid": backdrop.valid_spec(s)} for s in specs],
    }


def normalise(value):
    """JSON round-trip with floats rounded, so tiny platform differences don't matter."""
    if isinstance(value, float):
        return round(value, 4)
    if isinstance(value, list):
        return [normalise(v) for v in value]
    if isinstance(value, dict):
        return {k: normalise(v) for k, v in value.items()}
    return value


class WebParityTest(unittest.TestCase):
    def test_fixture_matches_server(self):
        expected = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual(normalise(expected), normalise(json.loads(json.dumps(build()))))


if __name__ == "__main__":
    if "--write" in sys.argv:
        data = normalise(json.loads(json.dumps(build())))
        FIXTURE.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print(f"wrote {FIXTURE}")
    else:
        unittest.main()
