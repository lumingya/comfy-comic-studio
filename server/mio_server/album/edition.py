"""Declarative, pixel-based book pages shared by HTML, PDF and image archives.

Geometry uses top-left coordinates. A page consumes its frames in declaration order.
Only the current sheet is buffered. Missing artwork consumes no slot.
"""

from __future__ import annotations

import io
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from functools import lru_cache
from itertools import cycle
from typing import TYPE_CHECKING, Annotated, Literal

from PIL import Image, ImageDraw, ImageOps
from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..album_interchange import MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS
from ..pipeline.layout import BOLD_CANDIDATES, FONT_CANDIDATES, find_font, load_font

if TYPE_CHECKING:
    from .build import Page
    from .templates import AlbumTemplate

Color = Annotated[str, Field(pattern=r"^#[a-fA-F0-9]{6}$")]
Position = Annotated[int, Field(ge=0, lt=6000)]
Length = Annotated[int, Field(gt=0, le=6000)]
Font = Literal["serif", "sans", "bold"]
MAX_PAGE_PIXELS = 16_000_000
MAX_SHEET_BYTES = 128 * 1024 * 1024


class _Spec(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Rectangle(_Spec):
    x: Position
    y: Position
    width: Length
    height: Length

    def overlaps(self, other: _Rectangle) -> bool:
        return (
            self.x < other.x + other.width
            and other.x < self.x + self.width
            and self.y < other.y + other.height
            and other.y < self.y + self.height
        )


class FrameSpec(_Rectangle):
    fit: Literal["contain", "cover"] = "contain"
    focal_x: int = Field(default=50, ge=0, le=100)
    focal_y: int = Field(default=50, ge=0, le=100)

    def image_size(self, width: int, height: int) -> tuple[int, int]:
        if self.fit == "cover":
            return self.width, self.height
        scale = min(self.width / width, self.height / height)
        return max(1, round(width * scale)), max(1, round(height * scale))


class LineSpec(_Spec):
    x1: Position
    y1: Position
    x2: Position
    y2: Position
    width: int = Field(default=1, ge=1, le=128)
    color: Color


class LabelSpec(_Rectangle):
    field: Literal["title", "episode_title", "number"]
    color: Color
    font: Font = "sans"
    size: int = Field(default=28, ge=8, le=256)
    align: Literal["left", "center", "right"] = "left"
    digits: int = Field(default=2, ge=1, le=6)


class FrameLayout(_Spec):
    frames: list[FrameSpec] = Field(min_length=1, max_length=32)


class PageSpec(FrameLayout):
    paper: Color | None = None
    lines: list[LineSpec] = Field(default_factory=list, max_length=96)
    labels: list[LabelSpec] = Field(default_factory=list, max_length=12)
    partials: list[FrameLayout] = Field(default_factory=list, max_length=31)

    def frames_for(self, count: int) -> list[FrameSpec]:
        return next((p.frames for p in self.partials if len(p.frames) == count), self.frames)

    def check_geometry(self, width: int, height: int) -> None:
        for line in self.lines:
            if max(line.x1, line.x2) >= width or max(line.y1, line.y2) >= height:
                raise ValueError("装饰线超出画布范围")
        counts = {len(layout.frames) for layout in self.partials}
        if len(counts) != len(self.partials) or any(n >= len(self.frames) for n in counts):
            raise ValueError("尾页的图框数量必须各不相同，且小于整页图框数量")
        for layout in [self, *self.partials]:
            rectangles = [*layout.frames, *self.labels]
            for index, rect in enumerate(rectangles):
                if rect.x + rect.width > width or rect.y + rect.height > height:
                    raise ValueError("图框或文字超出画布范围")
                if any(rect.overlaps(other) for other in rectangles[:index]):
                    raise ValueError("图框与文字区域必须互不重叠")


class EditionSpec(_Spec):
    width: int = Field(ge=320, le=6000)
    height: int = Field(ge=320, le=6000)
    paper: Color = "#ffffff"
    pages: list[PageSpec] = Field(min_length=1, max_length=16)
    landscape_pages: list[PageSpec] = Field(default_factory=list, max_length=16)
    orientation: Literal["episode", "page"] = "episode"
    actions: list[Literal["reorder", "zoom", "browse"]] = Field(default_factory=list, max_length=3)

    @model_validator(mode="after")
    def validate_pages(self):
        if self.width * self.height > MAX_PAGE_PIXELS:
            raise ValueError("单页面积不能超过 1600 万像素")
        if self.landscape_pages and self.width >= self.height:
            raise ValueError("仅竖向画布可声明备用横版页面")
        if self.orientation == "page" and [len(p.frames) for p in self.pages] != [
            len(p.frames) for p in self.landscape_pages
        ]:
            raise ValueError("逐页选择方向时，横竖版页型数量和对应图框数量必须一致")
        if len(set(self.actions)) != len(self.actions):
            raise ValueError("版式动作不能重复声明")
        if "browse" in self.actions and "zoom" not in self.actions:
            raise ValueError("启用单图前后浏览 browse 需要同时声明放大动作 zoom")
        for page in self.pages:
            page.check_geometry(self.width, self.height)
        for page in self.landscape_pages:
            page.check_geometry(self.height, self.width)
        return self


@dataclass(frozen=True)
class PlacedFrame:
    """The visible artwork's half-open pixel box and its original input index."""

    index: int
    source: Page
    box: tuple[int, int, int, int]


@dataclass(frozen=True)
class EditionPage:
    number: int
    image: Image.Image
    frames: tuple[PlacedFrame, ...]


_SERIF_CANDIDATES = (
    "C:/Windows/Fonts/simsun.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
    "/usr/share/fonts/noto-cjk/NotoSerifCJK-Regular.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
) + FONT_CANDIDATES


@lru_cache(maxsize=3)
def _font_path(family: Font) -> str | None:
    return find_font(
        {"serif": _SERIF_CANDIDATES, "sans": FONT_CANDIDATES, "bold": BOLD_CANDIDATES}[family]
    )


def _draw_label(draw: ImageDraw.ImageDraw, label: LabelSpec, value: str) -> None:
    # Only the title's printed projection is shortened. Metadata keeps the original.
    text = " ".join(value[:512].split())
    if not text:
        return
    font = load_font(_font_path(label.font), min(label.size, label.height))
    left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    if label.field == "number" and right - left > label.width:
        size = max(1, int(min(label.size, label.height) * label.width / (right - left)))
        font = load_font(_font_path(label.font), size)
        left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
        if right - left > label.width:
            return
    if right - left > label.width:
        low, high = 0, len(text)
        while low < high:
            mid = (low + high + 1) // 2
            x0, _, x1, _ = draw.textbbox((0, 0), text[:mid] + "…", font=font)
            if x1 - x0 <= label.width:
                low = mid
            else:
                high = mid - 1
        text = text[:low] + "…"
        left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    if right - left > label.width or bottom - top > label.height:
        return
    align = {"left": 0, "center": 0.5, "right": 1}[label.align]
    x = label.x + round((label.width - (right - left)) * align) - left
    y = label.y + (label.height - (bottom - top)) // 2 - top
    draw.text((x, y), text, fill=label.color, font=font)


def _place(canvas: Image.Image, frame: FrameSpec, index: int, source: Page) -> PlacedFrame:
    with Image.open(io.BytesIO(source.data)) as original:
        if original.width * original.height > MAX_IMAGE_PIXELS:
            raise ValueError("画册原图像素数超出限制")
        ImageOps.exif_transpose(original, in_place=True)
        fx, fy = frame.focal_x / 100, frame.focal_y / 100
        alpha = "A" in original.getbands() or "transparency" in original.info
        image = (
            original
            if original.mode in ("RGB", "RGBA") and "transparency" not in original.info
            else original.convert("RGBA" if alpha else "RGB")
        )
        if frame.fit == "cover":
            # Fit directly from a source crop. A very tall source must never allocate an
            # intermediate bitmap as tall as its scaled, uncropped dimensions.
            resized = ImageOps.fit(
                image, (frame.width, frame.height), Image.Resampling.LANCZOS, centering=(fx, fy)
            )
        else:
            resized = image.resize(frame.image_size(*image.size), Image.Resampling.LANCZOS)
        with resized:
            x = frame.x + round((frame.width - resized.width) * fx)
            y = frame.y + round((frame.height - resized.height) * fy)
            canvas.paste(resized, (x, y), resized if alpha else None)
            return PlacedFrame(index, source, (x, y, x + resized.width, y + resized.height))


def iter_edition_pages(
    pages: Iterable[Page | None],
    template: AlbumTemplate,
    *,
    title: str = "",
    episode_title: str = "",
    checkpoint: Callable[[], None] = lambda: None,
) -> Iterator[EditionPage]:
    """Render one episode in order. The caller owns and closes each yielded RGB image."""
    spec = template.edition
    if spec is None:
        raise ValueError("模板未声明画册分页版式")
    titles = {
        "title": title,
        "episode_title": episode_title if episode_title.strip() != title.strip() else "",
    }
    layouts = None
    batch = []
    byte_count = 0
    for index, source in enumerate(pages):
        if source is None:
            continue
        checkpoint()
        if layouts is None:
            size = spec.width, spec.height
            designs = spec.pages
            if (
                spec.orientation == "episode"
                and spec.landscape_pages
                and source.width > source.height
            ):
                size = spec.height, spec.width
                designs = spec.landscape_pages
            layouts = enumerate(cycle(designs), start=1)
        if not batch:
            number, layout = next(layouts)
        byte_count += len(source.data)
        if len(source.data) > MAX_IMAGE_BYTES or byte_count > MAX_SHEET_BYTES:
            raise ValueError("单幅原图或单页图组的数据量超出限制")
        batch.append((index, source))
        if len(batch) == len(layout.frames):
            yield _render_sheet(spec, layout, size, number, titles, batch, checkpoint)
            batch.clear()
            byte_count = 0
    if batch:
        yield _render_sheet(spec, layout, size, number, titles, batch, checkpoint)


def _prefer_landscape(
    portrait: PageSpec, landscape: PageSpec, batch: list[tuple[int, Page]]
) -> bool:
    """Use the current sheet's majority. For ties, prefer the larger printed image area."""
    votes = sum((p.width > p.height) - (p.width < p.height) for _, p in batch)
    if votes:
        return votes > 0

    def area(layout: PageSpec) -> int:
        total = 0
        for frame, (_, source) in zip(layout.frames_for(len(batch)), batch):
            width, height = frame.image_size(source.width, source.height)
            total += width * height
        return total

    return area(landscape) > area(portrait)


def _render_sheet(
    spec: EditionSpec,
    layout: PageSpec,
    size: tuple[int, int],
    number: int,
    titles: dict[str, str],
    batch: list[tuple[int, Page]],
    checkpoint: Callable[[], None],
) -> EditionPage:
    if spec.orientation == "page":
        landscape = spec.landscape_pages[(number - 1) % len(spec.landscape_pages)]
        if _prefer_landscape(layout, landscape, batch):
            layout = landscape
            size = spec.height, spec.width
    frames = layout.frames_for(len(batch))
    canvas = Image.new("RGB", size, layout.paper or spec.paper)
    try:
        draw = ImageDraw.Draw(canvas)
        for line in layout.lines:
            draw.line((line.x1, line.y1, line.x2, line.y2), fill=line.color, width=line.width)
        for label in layout.labels:
            value = (
                str(number).zfill(label.digits) if label.field == "number" else titles[label.field]
            )
            _draw_label(draw, label, value)
        placed = []
        for frame, (index, source) in zip(frames, batch):
            checkpoint()
            placed.append(_place(canvas, frame, index, source))
        return EditionPage(number, canvas, tuple(placed))
    except BaseException:
        canvas.close()
        raise
