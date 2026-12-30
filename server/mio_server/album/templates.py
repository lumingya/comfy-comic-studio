"""Album templates (画册导出模板, a secondary output next to the strip).

The format is the legacy one (``formatVersion: 1``) so old template files import unchanged:
an HTML document with ``{{variables}}``, exactly one ``{{#books}}…{{/books}}`` loop containing
exactly one ``{{#frames}}…{{/frames}}`` loop, and ``{{image}}`` inside the frame loop.
An optional pixel layout drives paged exports. Layout-only templates receive a minimal HTML shell.
The document is inert. A reader ID selects code supplied by the host or an enabled extension.
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Literal, get_args

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from .document import document_shell
from .edition import EditionSpec

HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
LAYOUTS = {
    "webtoon": "Webtoon 长卷",
    "manga": "Manga 双页",
    "artbook": "Artbook 艺术册",
    "flip": "交互画册",
    "gallery": "ATELIER 展厅",
    "folio": "FOLIO 典藏",
    "cinema": "CINEMA 放映",
    "editorial": "EDITORIAL 杂志",
    "contact": "CONTACT 印样",
    "chromatic": "CHROMATIC 长卷",
}
BUILTIN_DIR = Path(__file__).resolve().parent / "builtin"
_EDITION_SHELL = (
    '<!DOCTYPE html><html><head><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width,initial-scale=1">'
    "<title>{{collectionTitle}}</title>"
    "<style>body{margin:0;background:{{background}};color:{{textColor}}}"
    "article{margin:auto;max-width:{{contentWidth}}px}figure{margin:0}"
    "img{display:block;margin:auto;max-width:100%;height:auto}</style></head>"
    "<body>{{#books}}<article data-cc-book><main data-cc-pages>{{#frames}}"
    '<figure data-cc-frame><img class="cc-image" src="{{image}}" alt="{{name}}"></figure>'
    "{{/frames}}</main></article>{{/books}}</body></html>"
)


class TemplateError(ValueError):
    pass


class TemplateOptions(BaseModel):
    model_config = ConfigDict(extra="ignore")

    accent: str = "#b66b48"
    background: str = "#f1eee6"
    paper: str = "#faf8f2"
    text: str = "#273b34"
    width: int = Field(default=900, ge=320, le=2400)
    gap: int = Field(default=24, ge=0, le=200)
    radius: int = Field(default=8, ge=0, le=64)
    font: Literal["serif", "sans"] = "sans"
    subtitle: str = Field(default="", max_length=240)
    cover_crop: bool = False
    cover_focal_x: int = Field(default=50, ge=0, le=100)
    cover_focal_y: int = Field(default=50, ge=0, le=100)
    chapter_header: bool = True

    @field_validator("accent", "background", "paper", "text")
    @classmethod
    def hex_color(cls, value: str) -> str:
        if not HEX.match(value):
            raise ValueError("颜色必须是六位十六进制色值")
        return value


_DefaultControl = Literal["captions", "prompts", "signature", "theme_color", "border"]
ExportControl = Literal[_DefaultControl, "initial_view"]
InitialView = Literal["template", "single", "double"]


class AlbumTemplate(BaseModel):
    """Stored as a document (kind ``album_template``) when imported by the user."""

    model_config = ConfigDict(extra="ignore")

    id: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
    name: str = "album_template"
    formatVersion: Literal[1] = 1
    title: str = Field(min_length=1, max_length=80)
    description: str = ""
    author: str = ""
    version: str = ""
    layout: Literal[
        "webtoon",
        "manga",
        "artbook",
        "flip",
        "gallery",
        "folio",
        "cinema",
        "editorial",
        "contact",
        "chromatic",
    ] = "webtoon"
    options: TemplateOptions = Field(default_factory=TemplateOptions)
    controls: list[ExportControl] | None = Field(default=None, max_length=6)
    reader: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
    edition: EditionSpec | None = None
    html: str = Field(max_length=400_000)
    assets: dict[str, str] = Field(default_factory=dict, description="{{asset:key}} data URLs")

    @model_validator(mode="after")
    def check_presentation(self):
        if self.reader and self.edition:
            raise ValueError("固定出版页使用整页阅读器，不能同时指定 HTML 阅读器")
        if self.controls is not None and len(self.controls) != len(set(self.controls)):
            raise ValueError("模板导出选项不能重复声明")
        return self

    def allows(self, control: ExportControl) -> bool:
        if self.controls is None:
            return control in get_args(_DefaultControl)
        if control == "initial_view" and (self.reader or self.edition):
            return False
        return control in self.controls

    @model_validator(mode="before")
    @classmethod
    def edition_shell(cls, data):
        if isinstance(data, dict) and "html" not in data and data.get("edition") is not None:
            return {**data, "html": _EDITION_SHELL}
        return data

    @field_validator("html")
    @classmethod
    def check_html(cls, raw: str) -> str:
        for loop in ("books", "frames"):
            if raw.count("{{#" + loop + "}}") != 1 or raw.count("{{/" + loop + "}}") != 1:
                raise ValueError("模板需要且只能有一组 {{#" + loop + "}} 循环")
        bs, be = raw.find("{{#books}}"), raw.find("{{/books}}")
        fs, fe = raw.find("{{#frames}}"), raw.find("{{/frames}}")
        if not (bs < fs < fe < be):
            raise ValueError("frames 循环必须嵌套在 books 循环内")
        if not re.search(r"\{\{\s*image\s*\}\}", raw[fs:fe]):
            raise ValueError("分镜循环中缺少 {{image}}")
        if re.search(r"<\s*script\b", raw, re.IGNORECASE):
            raise ValueError("模板里不能包含 <script>，请通过 reader 选择已注册的阅读器")
        return raw

    @field_validator("assets")
    @classmethod
    def check_assets(cls, assets: dict[str, str]) -> dict[str, str]:
        for key, value in assets.items():
            if not re.match(r"^[a-zA-Z][a-zA-Z0-9_-]{0,47}$", key):
                raise ValueError(f"素材键不合法：{key}")
            if not value.startswith("data:image/"):
                raise ValueError(f"素材 {key} 必须是图片 data URL")
        return assets


def parse_template(data: dict) -> AlbumTemplate:
    try:
        template = AlbumTemplate.model_validate(data)
    except ValidationError as exc:
        first = exc.errors()[0]
        where = ".".join(str(p) for p in first["loc"])
        raise TemplateError(f"不是合法的画册模板（{where}）：{first['msg']}") from None
    # Stored templates validated by older versions can still be listed and removed.
    try:
        document_shell(template.html)
    except ValueError as exc:
        raise TemplateError(f"不是合法的画册模板（html）：{exc}") from None
    return template


@lru_cache(maxsize=1)
def builtin_templates() -> tuple[AlbumTemplate, ...]:
    out = []
    for path in sorted(BUILTIN_DIR.glob("*.json")):
        out.append(parse_template(json.loads(path.read_text(encoding="utf-8"))))
    return tuple(out)


def summary(tpl: AlbumTemplate, source: str) -> dict:
    return {
        "id": tpl.id,
        "title": tpl.title,
        "description": tpl.description,
        "author": tpl.author,
        "layout": tpl.layout,
        "layout_name": LAYOUTS[tpl.layout],
        "options": tpl.options.model_dump(),
        "controls": None if tpl.controls is None else [c for c in tpl.controls if tpl.allows(c)],
        "reader": tpl.reader,
        "edition": tpl.edition.model_dump() if tpl.edition else None,
        "source": source,
    }
