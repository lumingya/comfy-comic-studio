"""Trusted offline readers. Template documents select a registration, never a file path."""

from __future__ import annotations

import base64
import hashlib
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path


@dataclass(frozen=True)
class AlbumReader:
    """A self-contained script and stylesheet provided by code, outside the template data."""

    script: str
    style: str = ""

    def __post_init__(self):
        if not self.script.strip() or re.search(r"</script\b", self.script, re.I):
            raise ValueError("阅读脚本不能为空或包含 script 结束标签")
        if re.search(r"</style\b", self.style, re.I):
            raise ValueError("阅读样式不能包含 style 结束标签")

    @property
    def digest(self) -> str:
        return hashlib.sha256((self.script + "\0" + self.style).encode()).hexdigest()


SCENES = {
    "infinite": "无尽画境",
    "diorama": "浮世剧场",
    "constellation": "万象星馆",
    "cabinet": "记忆标本馆",
    "kaleidoscope": "镜界",
    "fleur": "花信",
    "proof": "校样台",
}
READERS = {"midnight": "永夜列车", **SCENES}


@lru_cache(maxsize=len(READERS))
def builtin_reader(name: str) -> AlbumReader:
    if name not in READERS:
        raise ValueError(f"找不到已注册的画册阅读器：{name}")
    root = Path(__file__).parent
    folder = root / name
    if name in SCENES:
        scripts = [folder / "scene.js", root / "stage.js"]
        styles = [root / "stage.css", folder / "scene.css"]
    else:
        scripts = [folder / f for f in ("station.js", "glass.js", "souvenir.js", "journey.js")]
        styles = [folder / "reader.css"]
    code = "\n".join(file.read_text(encoding="utf-8") for file in scripts)
    css = "\n".join(file.read_text(encoding="utf-8") for file in styles)
    for image in sorted(folder.glob("*.webp")):
        data = base64.b64encode(image.read_bytes()).decode("ascii")
        css = css.replace(f'url("{image.name}")', f'url("data:image/webp;base64,{data}")')
    return AlbumReader(script=f"(() => {{\n'use strict';\n{code}\n}})();", style=css)
