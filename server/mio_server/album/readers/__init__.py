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


@lru_cache(maxsize=1)
def builtin_reader(name: str) -> AlbumReader:
    if name != "midnight":
        raise ValueError(f"找不到已注册的画册阅读器：{name}")
    folder = Path(__file__).with_name("midnight")
    code = "\n".join(
        (folder / filename).read_text(encoding="utf-8")
        for filename in ("station.js", "glass.js", "souvenir.js", "journey.js")
    )
    css = (folder / "reader.css").read_text(encoding="utf-8")
    coach = base64.b64encode((folder / "coach.webp").read_bytes()).decode("ascii")
    return AlbumReader(
        script=f"(() => {{\n'use strict';\n{code}\n}})();",
        style=css.replace("coach.webp", f"data:image/webp;base64,{coach}"),
    )
