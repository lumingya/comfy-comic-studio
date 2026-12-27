"""Domain model v3 for strip-comic production.

The UI names, API names and persisted JSON names intentionally match the ROADMAP vocabulary:
Series → Bible → Episode → Panel → Take → Strip.  The models are deliberately strict so that old
"templates / rows / books / steps" terminology cannot silently leak into the new stack.
"""

from __future__ import annotations

import json
import math
import re
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Literal
from uuid import uuid4

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    field_serializer,
    field_validator,
    model_validator,
)

from .album_interchange import ImportedAlbumBook, ImportedAlbumFrame

SHOTS = ("extreme_close", "close", "medium", "cowboy", "full", "wide")
ANGLES = ("eye", "high", "low", "side", "back", "dutch")
TIMES = ("", "morning", "day", "evening", "night")
REFERENCE_ROLES = ("front", "side", "back", "expression", "outfit", "reference", "style", "sheet")

# "" = unspecified: the prompt gets no framing tags and the author's own words decide.
Shot = Literal["", "extreme_close", "close", "medium", "cowboy", "full", "wide"]
Angle = Literal["", "eye", "high", "low", "side", "back", "dutch"]
TimeOfDay = Literal["", "morning", "day", "evening", "night"]
ReferenceRole = Literal[
    "front", "side", "back", "expression", "outfit", "reference", "style", "sheet"
]
Position = Literal["left", "center", "right", "foreground", "background", "unspecified"]
LetteringMode = Literal["auto", "model", "local"]
ControlKind = Literal["pose", "depth", "canny", "lineart"]
Box = tuple[float, float, float, float]
COLOR_RE = re.compile(r"^\s*#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\s*$")


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid4().hex[:12]}"


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


class StrictModel(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        validate_assignment=True,
        hide_input_in_errors=True,
        # Response schemas mark defaulted fields as required, so generated TS types are exact.
        json_schema_serialization_defaults_required=True,
    )


def _required(value: str, label: str) -> str:
    value = value.strip()
    if not value:
        raise ValueError(f"{label} is required")
    return value


class Gender(str, Enum):
    female = "female"
    male = "male"
    nonbinary = "nonbinary"
    unknown = "unknown"


class DialogueKind(str, Enum):
    speech = "speech"
    thought = "thought"
    narration = "narration"
    sfx = "sfx"
    caption = "caption"


class PanelWidth(str, Enum):
    full = "full"
    inset = "inset"
    bleed = "bleed"
    frameless = "frameless"


class TakeStatus(str, Enum):
    candidate = "candidate"
    adopted = "adopted"
    rejected = "rejected"


class AssetRef(StrictModel):
    asset_id: str = ""
    panel_id: str | None = None
    role: ReferenceRole = "reference"
    label: str = ""
    outfit: str | None = None
    expression: str | None = None

    @model_validator(mode="after")
    def reference_source(self):
        if bool(self.asset_id.strip()) == bool((self.panel_id or "").strip()):
            raise ValueError("reference requires exactly one asset_id or panel_id")
        if self.panel_id is not None and self.panel_id != self.panel_id.strip():
            raise ValueError("panel_id must not contain surrounding whitespace")
        return self


class LoraRef(StrictModel):
    key: str = Field(default_factory=lambda: new_id("lora"), min_length=1, max_length=512)
    name: str
    enabled: bool = True
    strength_model: float = 1.0
    strength_clip: float = 1.0
    model_family: str = "sdxl"


# --------------------------------------------------------------------------- bible
class Character(StrictModel):
    id: str = Field(default_factory=lambda: new_id("char"))
    name: str
    gender: Gender = Gender.unknown
    age: int = Field(ge=18, description="Mio only generates adult characters.")
    appearance: list[str] = Field(default_factory=list, description="Checklist used by VLM QA.")
    description: str = ""
    tag_description: list[str] = Field(default_factory=list)
    signature: list[str] = Field(
        default_factory=list, description="Must-not-drop identity features."
    )
    references: list[AssetRef] = Field(default_factory=list)
    outfits: dict[str, list[str]] = Field(default_factory=dict)
    loras: list[LoraRef] = Field(default_factory=list)
    trigger: str = ""

    @field_validator("name")
    @classmethod
    def name_required(cls, value: str) -> str:
        return _required(value, "character name")


class Location(StrictModel):
    id: str = Field(default_factory=lambda: new_id("loc"))
    name: str
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    time: TimeOfDay = ""
    references: list[AssetRef] = Field(default_factory=list)


class Prop(StrictModel):
    id: str = Field(default_factory=lambda: new_id("prop"))
    name: str
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    references: list[AssetRef] = Field(default_factory=list)


class Style(StrictModel):
    id: str = Field(default_factory=lambda: new_id("style"))
    name: str = "默认画风"
    description: str = ""
    tag_description: list[str] = Field(default_factory=list)
    negative: list[str] = Field(default_factory=list)
    references: list[AssetRef] = Field(default_factory=list)
    loras: list[LoraRef] = Field(default_factory=list)


class Bible(StrictModel):
    characters: list[Character] = Field(default_factory=list)
    locations: list[Location] = Field(default_factory=list)
    props: list[Prop] = Field(default_factory=list)
    styles: list[Style] = Field(default_factory=list)

    @model_validator(mode="after")
    def ids_unique(self):
        for label, items in (
            ("characters", self.characters),
            ("locations", self.locations),
            ("props", self.props),
            ("styles", self.styles),
        ):
            ids = [item.id for item in items]
            if len(ids) != len(set(ids)):
                raise ValueError(f"duplicate ids in {label}")
            if any(ref.panel_id for item in items for ref in item.references):
                raise ValueError(
                    "Bible references require asset_id; panel_id belongs to Panel.references"
                )
        return self

    def character(self, character_id: str) -> Character | None:
        return next((c for c in self.characters if c.id == character_id), None)

    def location(self, location_id: str | None) -> Location | None:
        return next((x for x in self.locations if x.id == location_id), None)

    def style(self, style_id: str | None) -> Style | None:
        if style_id:
            return next((x for x in self.styles if x.id == style_id), None)
        return self.styles[0] if self.styles else None


class VariantSet(StrictModel):
    """Batch variant (the old "character matrix"): the same script rendered with another bible set.

    Character appearance, outfit slots, locations and template variables are independent.
    Omitted entries inherit the work; an empty list/string explicitly clears that value.
    """

    id: str = Field(default_factory=lambda: new_id("var"))
    name: str
    characters: dict[str, dict] = Field(default_factory=dict)
    outfits: dict[str, dict[str, list[str]]] = Field(default_factory=dict)
    locations: dict[str, dict] = Field(default_factory=dict)
    variables: dict[str, str] = Field(default_factory=dict)
    style_id: str | None = None
    profile_id: str | None = None

    @field_validator("outfits")
    @classmethod
    def outfit_slots(cls, value: dict[str, dict[str, list[str]]]):
        for character_id, slots in value.items():
            if not character_id.strip() or character_id != character_id.strip():
                raise ValueError("variant outfit requires a character ID")
            if any(not slot.strip() or slot != slot.strip() for slot in slots):
                raise ValueError("variant outfit requires a nonempty slot")
        return value

    @field_validator("locations")
    @classmethod
    def location_patches(cls, value: dict[str, dict]):
        for location_id, patch in value.items():
            if not location_id.strip() or location_id != location_id.strip() or "id" in patch:
                raise ValueError("variant location requires an unchanged location ID")
            Location.model_validate({"id": location_id, "name": "Variant location", **patch})
        return value

    @field_validator("variables")
    @classmethod
    def variable_names(cls, value: dict[str, str]):
        if any(not re.fullmatch(r"[^\s{}]{1,64}", key) for key in value):
            raise ValueError("variant variable name is invalid")
        return value

    @model_validator(mode="after")
    def finite_values(self):
        try:
            json.dumps(self.model_dump(mode="python"), allow_nan=False)
        except (TypeError, ValueError):
            raise ValueError("variants require finite JSON values") from None
        return self


# ------------------------------------------------------------------------- episode
class PanelCharacter(StrictModel):
    character_id: str
    outfit: str = "default"
    expression: str = "neutral"
    action: str = ""
    tags: list[str] = Field(default_factory=list)
    position: Position = "unspecified"


class Dialogue(StrictModel):
    speaker_id: str | None = None
    text: str
    kind: DialogueKind = DialogueKind.speech
    bridge: bool = Field(
        default=False, description="Cross-panel bubble: straddles the gutter to the next panel."
    )

    @field_validator("text")
    @classmethod
    def text_required(cls, value: str) -> str:
        return _required(value, "dialogue text")


class PanelOverrides(StrictModel):
    raw_prompt: str | None = Field(
        default=None, description="Raw mode: skip the compiler entirely."
    )
    raw_negative: str | None = None
    append_prompt: str = ""
    negative_prompt: str = ""
    seed: int | None = None
    width: int | None = Field(default=None, ge=64, le=4096)
    height: int | None = Field(default=None, ge=64, le=4096)
    values: dict[str, object] = Field(default_factory=dict, description="Extra [mio:*] values.")
    node_overrides: dict[str, object] = Field(
        default_factory=dict, description="JSON Pointer → value."
    )
    slot_overrides: dict[str, object] = Field(
        default_factory=dict, description="Panel-scoped model and LoRA slot overrides."
    )
    profile_id: str | None = None


class ControlInput(StrictModel):
    """One ControlNet input, bound to ``[mio:control:<kind>]`` (+ ``[mio:strength:<kind>]``)."""

    kind: ControlKind = "pose"
    source: Literal["auto", "asset", "take"] = Field(
        default="auto",
        description="auto = skeleton drawn from character positions (pose only); "
        "asset = uploaded image; take = an existing take of this panel.",
    )
    asset_id: str | None = None
    take_id: str | None = None
    strength: float = Field(default=0.8, ge=0, le=2)


MotionMove = Literal[
    "auto", "still", "push_in", "pull_out", "pan_left", "pan_right", "pan_up", "pan_down", "shake"
]
MotionTransition = Literal["cut", "fade", "slide"]


class PanelMotion(StrictModel):
    """Dynamic-comic camera and transition for this panel (``auto`` move uses shot context)."""

    move: MotionMove = "auto"
    transition: MotionTransition = Field(
        default="fade",
        description="Transition into this panel; fade preserves the existing default.",
    )
    hold: float | None = Field(
        default=None, ge=0.5, le=30, description="Seconds on screen; None = from reading time"
    )


class Panel(StrictModel):
    id: str = Field(default_factory=lambda: new_id("panel"))
    order: int = Field(ge=0)
    shot: Shot = ""
    angle: Angle = ""
    characters: list[PanelCharacter] = Field(default_factory=list)
    location_id: str | None = None
    props: list[str] = Field(default_factory=list)
    time: TimeOfDay = ""
    lighting: str = ""
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    dialogues: list[Dialogue] = Field(default_factory=list)
    lettering_mode: Literal["model", "local"] | None = Field(
        default=None,
        description="How this panel handles dialogue lettering; None inherits the episode.",
    )
    width_mode: PanelWidth = PanelWidth.full
    inset_align: Literal["left", "center", "right"] = "center"
    inset_scale: float = Field(default=0.78, ge=0.4, le=0.95, description="Inset width / strip.")
    aspect_ratio: str = "2:3"
    gap_after: int = Field(default=48, ge=0, le=1200)
    transition_background: str = "transparent"
    reference_mode: Literal["auto", "manual", "off"] = "auto"
    references: list[AssetRef] = Field(default_factory=list, description="Manual references.")
    controls: list[ControlInput] = Field(default_factory=list)
    regional: bool = Field(
        default=False, description="Per-character regional prompts ([mio:region:N] slots)."
    )
    locked: bool = Field(
        default=False, description="Automation (assistant, auto-pick) may not touch it."
    )
    overrides: PanelOverrides = Field(default_factory=PanelOverrides)
    preset_values: dict[str, dict[str, str]] = Field(
        default_factory=dict,
        description="Reviewed per-panel overlays keyed by stable preset source reference.",
    )
    motion: PanelMotion | None = Field(default=None, description="Dynamic comic; None = auto")
    album_source: ImportedAlbumFrame | None = Field(
        default=None, description="Inert exact projection retained from an offline HTML album."
    )

    @field_validator("aspect_ratio")
    @classmethod
    def ratio_valid(cls, value: str) -> str:
        parse_ratio(value)
        return value

    @field_validator("transition_background")
    @classmethod
    def background_valid(cls, value: str) -> str:
        value = value.strip() or "transparent"
        if value != "transparent" and not all(COLOR_RE.match(c) for c in value.split(">")):
            raise ValueError(f"过渡背景须为 transparent、#rrggbb 或 #a>#b>#c：{value!r}")
        return value


def parse_ratio(value: str) -> float:
    try:
        w, h = (float(x) for x in value.split(":"))
    except ValueError as exc:
        raise ValueError(f"aspect ratio must look like 2:3, got {value!r}") from exc
    if w <= 0 or h <= 0 or not (0.1 <= w / h <= 10):
        raise ValueError(f"aspect ratio out of range: {value!r}")
    return w / h


class IdentityCheck(StrictModel):
    character_id: str
    score: int = Field(ge=0, le=5)
    missing: list[str] = Field(default_factory=list)


class QAResult(StrictModel):
    passed: bool
    score: float = Field(ge=0, le=1)
    identity: list[IdentityCheck] = Field(default_factory=list)
    shot_ok: bool | None = None
    characters_ok: bool | None = None
    action_ok: bool | None = None
    dialogue_score: int | None = Field(default=None, ge=1, le=5, strict=True)
    dialogue_note: str = ""
    dialogue_status: Literal["assessed", "not_assessed", "unknown"] = "unknown"
    dialogue_votes: int = Field(default=0, ge=0)
    issues: list[str] = Field(default_factory=list)
    votes: int = 1
    model: str = ""
    checked_at: str = Field(default_factory=now_iso)


class TakeEdit(StrictModel):
    kind: Literal["inpaint", "edit", "outpaint", "refine", "upscale", "final"]
    from_take_id: str
    params: dict[str, object] = Field(default_factory=dict)
    created_at: str = Field(default_factory=now_iso)


class Face(StrictModel):
    box: Box
    character_id: str | None = None


class CloudReference(StrictModel):
    slot: int
    asset_id: str
    role: str
    owner: str
    reason: str


class CloudRequestedParameters(StrictModel):
    prompt: str = ""
    negative: str = ""
    width: int | None = None
    height: int | None = None
    seed: int | None = None
    reference_mode: Literal["auto", "manual", "off"] = "off"
    refs: list[CloudReference] = Field(default_factory=list)


class CloudEffectiveParameters(StrictModel):
    prompt: str = ""
    negative: str = ""
    width: int | None = None
    height: int | None = None
    size: str | None = None
    seed: int | None = None
    reference_mode: Literal["none", "images", "lineup", "vibe", "unknown"] = "none"
    refs: list[CloudReference] = Field(default_factory=list)
    options: dict[str, object] = Field(
        default_factory=dict, description="Applied generation options; excludes connection secrets"
    )


class CloudParameterModes(StrictModel):
    negative: Literal["native", "prompt", "unsupported", "unknown"] = "unknown"
    size: Literal["native", "prompt", "unsupported", "unknown"] = "unknown"
    seed: Literal["native", "unsupported", "unknown"] = "unknown"


class CloudRequestSnapshot(StrictModel):
    """Cloud request provenance, without credentials; output dimensions belong to Take."""

    channel_id: str = ""
    kind: str = ""
    model: str = ""
    requested: CloudRequestedParameters = Field(default_factory=CloudRequestedParameters)
    effective: CloudEffectiveParameters = Field(default_factory=CloudEffectiveParameters)
    parameter_modes: CloudParameterModes = Field(default_factory=CloudParameterModes)
    adjustments: list[str] = Field(default_factory=list)


class Take(StrictModel):
    id: str = Field(default_factory=lambda: new_id("take"))
    panel_id: str
    asset_id: str
    status: TakeStatus = TakeStatus.candidate
    score: float | None = Field(default=None, ge=0, le=1)
    stage: str = "draft"
    variant_id: str | None = None
    job_id: str | None = None
    parent_take_id: str | None = None
    width: int | None = None
    height: int | None = None
    seed: int | None = None
    parameter_snapshot: dict[str, object] = Field(default_factory=dict)
    cloud_request: CloudRequestSnapshot | None = Field(
        default=None, description="Actual cloud request and parameter support; no credentials"
    )
    qa: QAResult | None = None
    faces: list[Face] = Field(default_factory=list)
    edits: list[TakeEdit] = Field(default_factory=list)
    created_at: str = Field(default_factory=now_iso)


class LetterStyle(StrictModel):
    """Free styling for SFX (拟声字) and any other layer."""

    fill: str = "#111111"
    stroke: str = "#ffffff"
    stroke_width: int = Field(default=4, ge=0, le=40)
    rotation: float = Field(default=0, ge=-180, le=180)
    effect: Literal["none", "grow", "shake", "arc"] = "none"
    letter_spacing: int = Field(default=0, ge=-40, le=200)
    preset: str = ""


class LetteringLayer(StrictModel):
    manual_text: bool = False
    id: str = Field(default_factory=lambda: new_id("letter"))
    panel_id: str | None = None
    kind: DialogueKind = DialogueKind.speech
    text: str
    source_text: str | None = Field(
        default=None,
        description="Original variable template for generated lettering; text is its preview.",
    )
    source_location_id: str | None = Field(
        default=None, description="Location identity for an automatically generated label."
    )
    speaker_id: str | None = None
    box: Box
    tail_to: tuple[float, float] | None = None
    vertical: bool = False
    font_size: int | None = None
    locked: bool = False
    bridge_to: str | None = Field(
        default=None, description="Next panel id of a cross-panel bubble."
    )
    style: LetterStyle | None = None


class Strip(StrictModel):
    width: int = Field(default=800, ge=320, le=2400)
    background: str = "#ffffff"
    margin: int = Field(default=24, ge=0, le=400)
    text_direction: Literal["horizontal", "vertical"] = "horizontal"
    panel_boxes: dict[str, Box] = Field(default_factory=dict)
    crops: dict[str, Box] = Field(default_factory=dict, description="Normalized crop per panel.")
    lettering: list[LetteringLayer] = Field(default_factory=list)
    height: int = Field(default=0, ge=0)
    manual: bool = Field(
        default=False, description="Boxes were dragged by hand; relayout keeps them."
    )
    rasterized: bool = Field(
        default=False,
        description="Imported complete canvas bands already contain title and ending decoration.",
    )

    @field_validator("panel_boxes", "crops")
    @classmethod
    def valid_geometry(cls, value: dict[str, Box], info) -> dict[str, Box]:
        for box in value.values():
            x0, y0, x1, y1 = box
            if not all(math.isfinite(v) for v in box) or x1 <= x0 or y1 <= y0:
                raise ValueError("Boxes must be finite rectangles with positive width and height")
            if info.field_name == "crops":
                if min(box) < 0 or max(box) > 1:
                    raise ValueError("Crop coordinates must be between 0 and 1")
            elif x1 - x0 < 1 or y1 - y0 < 1:
                raise ValueError("Panel boxes must be at least one pixel wide and high")
        return value


class Episode(StrictModel):
    id: str = Field(default_factory=lambda: new_id("episode"))
    series_id: str
    title: str
    order: int = Field(ge=0)
    synopsis: str = ""
    base_prompt: str = Field(
        default="",
        description="Starting template (起手模板) copied into the prompt of new blank panels; "
        "never resolved at render time.",
    )
    lettering_mode: LetteringMode = Field(
        default="auto",
        description="auto uses model lettering for image models that support it, else local typesetting.",
    )
    panels: list[Panel] = Field(default_factory=list)
    takes: list[Take] = Field(default_factory=list)
    strip: Strip = Field(default_factory=Strip)
    album_source: ImportedAlbumBook | None = Field(
        default=None, description="Inert exact book metadata from an offline HTML album."
    )
    created_at: str = Field(default_factory=now_iso)
    updated_at: str = Field(default_factory=now_iso)
    deleted_at: str | None = None
    revision: int = 0

    @model_validator(mode="after")
    def panel_orders_unique(self):
        orders = [panel.order for panel in self.panels]
        if len(orders) != len(set(orders)):
            raise ValueError("duplicate panel order")
        ids = [panel.id for panel in self.panels]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate panel id")
        return self

    def panel(self, panel_id: str) -> Panel | None:
        return next((p for p in self.panels if p.id == panel_id), None)

    def ordered_panels(self) -> list[Panel]:
        return sorted(self.panels, key=lambda p: p.order)

    def take(self, take_id: str) -> Take | None:
        return next((t for t in self.takes if t.id == take_id), None)

    def adopted(self, panel_id: str, variant_id: str | None = None) -> Take | None:
        return next(
            (
                t
                for t in self.takes
                if t.panel_id == panel_id
                and t.status == TakeStatus.adopted
                and t.variant_id == variant_id
            ),
            None,
        )


class PresetGroup(StrictModel):
    id: str = Field(default_factory=lambda: new_id("group"))
    title: str


class PresetEntry(StrictModel):
    """One ``{key}`` variable of a preset (legacy 预设工坊)."""

    id: str = Field(default_factory=lambda: new_id("var"))
    key: str = Field(pattern=r"^[^\s{}]{1,64}$")
    label: str = ""
    value: str = ""
    hint: str = ""
    group_id: str | None = None


BindingType = Literal["auto", "text", "number", "boolean", "json"]
_TRUE, _FALSE = ("true", "1", "yes", "on"), ("false", "0", "no", "off")


def coerce_binding(raw: str, kind: str):
    """A binding's text as the node input value.  ``auto`` reads ``true``/``false`` and finite
    numbers as such and keeps everything else as text.  Raises ``ValueError`` in Chinese."""
    if kind == "text":
        return raw
    text = raw.strip()
    if kind == "boolean" or (kind == "auto" and text.lower() in _TRUE[:1] + _FALSE[:1]):
        if text.lower() in _TRUE:
            return True
        if text.lower() in _FALSE:
            return False
        raise ValueError(f"「{raw}」不是布尔值（true/false 或 1/0）")
    if kind in ("number", "auto"):
        try:
            number = float(text) if text else math.nan
        except ValueError:
            number = math.nan
        if math.isfinite(number):
            return int(number) if number.is_integer() else number
        if kind == "number":
            raise ValueError(f"「{raw}」不是有限数字")
        return raw
    try:
        return json.loads(text)
    except ValueError:
        raise ValueError(f"「{raw}」不是合法的 JSON") from None


class PresetBinding(StrictModel):
    """LoRA / 节点输入绑定 (legacy preset ``bindings``): the preset writes one workflow node input
    whenever an album assembled from it renders — a LoRA name, its strength, a switch.

    ``source="variable"`` takes the value of the preset variable named in ``value`` (an empty
    variable keeps the workflow's value); ``literal`` writes ``value`` itself, with ``{变量}``
    expanded.  Nodes the workflow does not have are skipped; the frame's own node override wins."""

    node_id: str = Field(min_length=1, max_length=64, pattern=r"^[^/\s]+$")
    path: str = Field(min_length=1, max_length=256, description="Input name; nested: a/b/0")
    source: Literal["literal", "variable"] = "literal"
    type: BindingType = "text"
    value: str = ""
    enabled: bool = True

    @field_validator("path")
    @classmethod
    def _path(cls, v: str) -> str:
        v = v.strip().strip("/")
        if not v or "*" in v:
            raise ValueError("输入路径不能为空，也不能用通配符")
        return v

    @model_validator(mode="before")
    @classmethod
    def _variable_name(cls, data):
        # 「{lora}」 and 「lora」 name the same variable.
        if isinstance(data, dict) and data.get("source") == "variable":
            data = {**data, "value": str(data.get("value") or "").strip().strip("{}").strip()}
        return data

    @model_validator(mode="after")
    def _check(self) -> PresetBinding:
        if self.source == "variable":
            if not self.value:
                raise ValueError("请填写要取值的变量标识符")
        elif self.type == "json" or "{" not in self.value:
            # A literal with {变量} is typed at render time; JSON (which has braces) is checked now.
            coerce_binding(self.value, self.type)
        return self

    @property
    def pointer(self) -> str:
        return f"/{self.node_id}/inputs/{self.path}"


class Preset(StrictModel):
    """A reusable visual asset: a named set of ``{变量}`` values (character, outfit, style…).

    Presets live in the workshop; assembling copies their values into the new album, so later
    edits never change an album that was already assembled."""

    id: str = Field(default_factory=lambda: new_id("preset"))
    title: str
    groups: list[PresetGroup] = Field(default_factory=list)
    entries: list[PresetEntry] = Field(default_factory=list)
    bindings: list[PresetBinding] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _discard_retired_prompt_fragments(cls, value):
        # Existing workspace records include these retired fields, even when empty.
        # They no longer affect prompts or appear in saved/exported presets.
        if isinstance(value, dict):
            return {
                key: item
                for key, item in value.items()
                if key not in {"positive_prompt", "negative_prompt"}
            }
        return value

    @model_validator(mode="after")
    def _one_binding_per_input(self) -> Preset:
        seen: set[str] = set()
        for b in self.bindings:
            if b.enabled and b.pointer in seen:
                raise ValueError(f"节点 {b.node_id} 的输入 {b.path} 已有启用的绑定")
            if b.enabled:
                seen.add(b.pointer)
        return self

    def variables(self) -> dict[str, str]:
        return {e.key: e.value for e in self.entries}


class PresetSource(StrictModel):
    """Stable lineage from an assembled preset snapshot back to its editable source."""

    id: str = Field(default_factory=lambda: new_id("preset_source"))
    source_series_id: str
    preset_id: str
    title: str = ""


class SeriesStatus(str, Enum):
    draft = "draft"
    active = "active"
    archived = "archived"


class GenerationDefaults(StrictModel):
    """Reusable task parameters without a workflow, service binding or credentials."""

    candidates: int = Field(default=1, ge=1, le=16)
    width: int | None = Field(default=None, ge=64, le=8192)
    height: int | None = Field(default=None, ge=64, le=8192)


class GenerationOptions(StrictModel):
    """The source and parameters chosen for one generation task."""

    workflow_id: str | None = None
    cloud_channel_id: str | None = None
    profile_id: str | None = None
    candidates: int | None = Field(default=None, ge=1, le=16)
    width: int | None = Field(default=None, ge=64, le=8192)
    height: int | None = Field(default=None, ge=64, le=8192)

    @model_validator(mode="after")
    def one_source(self):
        if (
            sum(
                value is not None
                for value in (self.workflow_id, self.cloud_channel_id, self.profile_id)
            )
            > 1
        ):
            raise ValueError("请选择一个工作流、云端渠道或出图配置")
        return self


class GenerationSnapshot(GenerationOptions):
    """Captured render documents; changes to preferences never rewrite an existing task."""

    candidates: int = Field(default=1, ge=1, le=16)
    profile: dict[str, object] = Field(default_factory=dict)
    profiles: dict[str, dict[str, object]] = Field(default_factory=dict)
    workflows: dict[str, dict[str, object]] = Field(default_factory=dict)
    channels: dict[str, dict[str, object]] = Field(default_factory=dict)


class Series(StrictModel):
    edition_orders: dict[str, dict[str, list[str]]] = Field(default_factory=dict)
    id: str = Field(default_factory=lambda: new_id("series"))
    revision: int = Field(default=0, ge=0, description="Monotonic persisted commit revision.")
    title: str
    subtitle: str = ""
    status: SeriesStatus = SeriesStatus.draft
    kind: Literal["album", "workshop", "kit"] = Field(
        default="album",
        description="album = a book on the shelf; workshop = the storyboards and presets of the "
        "创作工坊; kit = a reusable creation kit (neither is listed as a book).",
    )
    presets: list[Preset] = Field(default_factory=list, description="Workshop presets.")
    preset_sources: list[PresetSource] = Field(
        default_factory=list,
        description="Ordered source lineage for the frozen preset snapshots in this series.",
    )
    preset_input_keys: list[str] = Field(
        default_factory=list,
        description="Variables explicitly supplied by the author during assembly.",
    )
    bible: Bible = Field(default_factory=Bible)
    variants: list[VariantSet] = Field(default_factory=list)
    variables: dict[str, str] = Field(
        default_factory=dict, description="{变量} values (advanced layer)."
    )
    default_profile_id: str | None = None
    generation_defaults: GenerationDefaults | None = None
    generation: GenerationSnapshot | None = None
    cover_asset_id: str | None = Field(
        default=None, description="Chosen cover image; None = automatic (the first image)."
    )
    concurrency: int | None = Field(
        default=None,
        ge=1,
        le=128,
        description="Panels this album renders at once (装配队列「并发」); None = the queue "
        "default.  A change applies to the running job from its next panel.",
    )
    created_at: str = Field(default_factory=now_iso)
    updated_at: str = Field(default_factory=now_iso)
    deleted_at: str | None = None

    @field_validator("title")
    @classmethod
    def title_required(cls, value: str) -> str:
        return _required(value, "series title")


class SeriesCard(Series):
    """A series as listed on the works page: episode / panel counts and the effective cover
    (the chosen one, else the first adopted image, else the first image drawn)."""

    episode_count: int = 0
    imported_episode_count: int = Field(
        default=0, ge=0, description="Live episodes imported from an HTML album."
    )
    panel_count: int = 0
    adopted_count: int = 0
    cover_auto: bool = True
    generating: bool = Field(
        default=False,
        description="Waiting in the generation queue or has an active render in any live episode.",
    )
    synopsis: str = Field(
        default="",
        description="The first episode's synopsis with the album variables applied (the shelf's 简介)",
    )

    @field_serializer("generation")
    def generation_summary(self, value: GenerationSnapshot | None):
        if value is None:
            return None
        data = value.model_dump(exclude={"profiles", "workflows", "channels"})
        data["profile"] = {
            key: value.profile[key]
            for key in (
                "id",
                "name",
                "dialect",
                "cloud_shape",
                "cloud_refine",
                "cloud_channel",
                "binding_required",
                "candidates",
            )
            if key in value.profile
        }
        data["profile"]["draft"] = [
            {key: stage[key] for key in ("id", "kind", "workflow_id", "enabled") if key in stage}
            for stage in value.profile.get("draft", [])
        ]
        return data


class SeriesCreate(StrictModel):
    title: str
    subtitle: str = ""


class SeriesPatch(StrictModel):
    title: str | None = None
    subtitle: str | None = None
    status: SeriesStatus | None = None
    bible: Bible | None = None
    variants: list[VariantSet] | None = None
    variables: dict[str, str] | None = None
    default_profile_id: str | None = None
    cover_asset_id: str | None = None
    presets: list[Preset] | None = None
    expected_presets: list[Preset] | None = Field(
        default=None, description="Preset library read by the editor; reject a stale replacement."
    )
    concurrency: int | None = Field(default=None, ge=1, le=128)


class WorkshopQueue(StrictModel):
    """装配队列 state kept by the server (legacy production queue): the order of the task cards,
    the sequential lane of 「按顺序开始生成」, and the default panel concurrency."""

    id: str = "queue"
    order: list[str] = Field(
        default_factory=list, description="Album ids in card order; unlisted albums follow."
    )
    lane: list[str] = Field(
        default_factory=list, description="Albums waiting to start one after another."
    )
    lane_tokens: dict[str, str] = Field(
        default_factory=dict, description="Album id → durable identity of this lane submission."
    )
    paused: bool = Field(default=False, description="The lane is held (全局暂停).")
    active: str | None = Field(default=None, description="Album the lane started last.")
    active_job: str | None = None
    concurrency: int | None = Field(
        default=None, ge=1, le=128, description="Default panels per album; None = automatic."
    )
    notices: dict[str, str] = Field(
        default_factory=dict, description="Album id → why the lane could not start it."
    )
    updated_at: str = Field(default_factory=now_iso)


class EpisodeCreate(StrictModel):
    lettering_mode: LetteringMode = "auto"
    title: str
    order: int | None = Field(default=None, ge=0)
    synopsis: str = ""
    base_prompt: str = ""
    panels: list[dict[str, Any]] = Field(
        default_factory=list,
        description="Initial drafts in reading order. Internal panel references are remapped.",
    )


class EpisodePatch(StrictModel):
    lettering_mode: LetteringMode = "auto"
    title: str | None = None
    order: int | None = Field(default=None, ge=0)
    synopsis: str | None = None
    base_prompt: str | None = None
    strip: Strip | None = None
    revision: int | None = Field(default=None, description="Optimistic concurrency check.")
