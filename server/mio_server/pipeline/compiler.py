"""Panel → prompt (tags or natural dialect), size and seed.  Pure functions.

Every automated layer can be taken over (ROADMAP §2.1):
* ``overrides.raw_prompt`` skips the compiler entirely (raw mode);
* panel prompt overrides extend the compiled result;
* ``overrides.width/height/seed`` pin the canvas and the seed.
"""

from __future__ import annotations

import random
from dataclasses import asdict, dataclass, field
from typing import Literal

from ..models import Episode, Panel, PanelWidth, Series, VariantSet, parse_ratio
from ..render_models import RenderProfile
from . import prompts as P
from . import variables as V
from .refs import RefChoice, select_references
from .story import apply_variant, panel_view, to_story

SDXL_PIXELS = 1024 * 1024


@dataclass
class PanelPrompt:
    positive: str
    negative: str
    width: int
    height: int
    seed: int
    dialect: str
    raw: bool = False
    refs: list[str] = field(default_factory=list)  # character ids, in reference-image order
    loras: list[dict] = field(default_factory=list)
    unresolved: list[str] = field(default_factory=list)  # {变量} names nobody defines
    # Where each tag came from (tags dialect): [{"tag", "source"}], see prompts.danbooru_parts.
    # Extra sources here: "profile" (quality / negative lists), "append", "style_negative", "extra".
    sources: list[dict] = field(default_factory=list)
    negative_sources: list[dict] = field(default_factory=list)
    lettering_mode: Literal["model", "local"] = "local"
    lettering_texts: list[str] = field(default_factory=list)

    def to_json(self) -> dict:
        return asdict(self)


def lettering_mode(series, episode, panel, profile=None, channel=None):
    """Explicit panel and episode choices precede the actual image route."""
    choice = panel.lettering_mode or episode.lettering_mode
    if choice != "auto":
        return choice
    if profile is not None:
        if not profile.cloud_shape:
            return "local"
        if profile.cloud_recipe:
            channel = profile.cloud_recipe.model_dump()
        elif series.generation:
            channel = series.generation.channels.get(profile.cloud_channel, channel)
    if (
        channel
        and channel.get("kind") == "chat_image"
        and channel.get("model") == "gpt-image-2.6-flare"
    ):
        return "model"
    return "local"


def _lettering_instruction(panel, bible, texts):
    kinds = {
        "speech": "对白气泡",
        "thought": "内心气泡",
        "narration": "旁白",
        "caption": "说明框",
        "sfx": "拟声字",
    }
    lines = []
    for dialogue, text in zip(panel.dialogues, texts, strict=True):
        if not text.strip():
            continue
        kind = kinds[dialogue.kind]
        if dialogue.kind in ("speech", "thought") and dialogue.speaker_id:
            speaker = bible.character(dialogue.speaker_id)
            if speaker:
                kind += f"（{speaker.name}）"
        lines.append(f"{kind}：「{text}」")
    if not lines:
        return ""
    return "请按顺序将以下文字绘入画面，逐字保留原文和标点。只绘制「」内的文字。\n" + "\n".join(
        lines
    )


def choose_seed(panel, seed=None, rng=None):
    chosen = panel.overrides.seed if panel.overrides.seed is not None else seed
    return chosen if chosen is not None else (rng or random).randrange(0, 2**48)


def _round64(value: float) -> int:
    return max(512, int(round(value / 64.0)) * 64)


def canvas_size(
    panel: Panel, pixels: int = SDXL_PIXELS, *, base_width: int | None = None
) -> tuple[int, int]:
    """Align the profile width to 64 px; without a profile retain the ~1 MP preview default."""
    ratio = parse_ratio(panel.aspect_ratio)
    if base_width is not None:
        width = base_width * (0.8**0.5 if panel.width_mode == PanelWidth.inset else 1)
        return max(64, round(width / 64) * 64), max(64, round(width / ratio / 64) * 64)
    if panel.width_mode == PanelWidth.inset:
        pixels = int(pixels * 0.8)
    width = (pixels * ratio) ** 0.5
    return _round64(width), _round64(width / ratio)


def _join(*parts: str) -> str:
    cleaned = [p.strip().strip(",") for p in parts if p and p.strip().strip(",")]
    if sum(map(len, cleaned)) + max(0, len(cleaned) - 1) * 2 > V.MAX_EXPANSION_CHARS:
        raise ValueError("变量展开超过文本长度上限")
    return ", ".join(cleaned)


def _prompt_text(parts) -> str:
    length, retained = 0, []
    for part in parts:
        if not part:
            continue
        length += len(part) + (2 if retained else 0)
        if length > V.MAX_EXPANSION_CHARS:
            raise ValueError("变量展开超过文本长度上限")
        retained.append(part)
    return ", ".join(retained)


def _check_prompt_budget(positive: str, negative: str) -> None:
    if len(positive) + len(negative) > V.MAX_EXPANSION_CHARS:
        raise ValueError("变量展开超过文本长度上限")


def _split(text: str | None) -> list[str]:
    """Comma-separated tags -> list; commas inside (...) / [...] stay with their group."""
    out, buf, depth = [], [], 0
    for ch in text or "":
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        if ch == "," and depth == 0:
            out.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    out.append("".join(buf))
    return [t.strip() for t in out if t.strip()]


def _story_text_fields(story, panel):
    """Only prompt-bearing text of the current cast/scene; never rewrite identifiers."""
    cast = {character["id"] for character in panel["characters"]}
    selected = [
        (character, ("name", "label", "description", "tags", "signature"))
        for character in story["characters"]
        if character["id"] in cast
    ]
    selected.extend(
        (scene, ("location", "description", "tags"))
        for scene in story["scenes"]
        if scene["id"] == panel["scene"]
    )
    selected.append((panel, ("tags",)))
    selected.extend(
        (character, ("action", "expression", "tags")) for character in panel["characters"]
    )
    fields = []
    for record, keys in selected:
        for key in keys:
            value = record.get(key)
            if isinstance(value, str):
                fields.append((record, key))
            elif isinstance(value, list):
                fields.extend((value, i) for i, item in enumerate(value) if isinstance(item, str))
    return fields


def panel_loras(bible, panel, style):
    loras = [l.model_dump() for l in (style.loras if style else [])]
    for pc in panel.characters:
        ch = bible.character(pc.character_id)
        if ch:
            loras.extend(l.model_dump() for l in ch.loras)
    return loras


def _compile_panel(
    series: Series,
    episode: Episode,
    panel: Panel,
    *,
    dialect: str = "tags",
    variant: VariantSet | None = None,
    quality: list[str] | None = None,
    negative: list[str] | None = None,
    seed: int | None = None,
    rng: random.Random | None = None,
    base_width: int | None = None,
    references: list[RefChoice] | None = None,
    model_lettering: bool = False,
) -> PanelPrompt:
    from .panel_refs import rewrite_prompt

    ov = panel.overrides
    width, height = canvas_size(panel, base_width=base_width)
    if series.generation:
        width = series.generation.width or width
        height = series.generation.height or height
    width, height = ov.width or width, ov.height or height
    chosen_seed = choose_seed(panel, seed, rng)
    bible = apply_variant(series.bible, variant)
    style = bible.style(variant.style_id if variant and variant.style_id else None)
    loras = panel_loras(bible, panel, style)
    table = V.table(series, panel, bible, style.id if style else None, variant)
    raw_mode = ov.raw_prompt is not None
    authored = (
        (ov.raw_prompt, ov.raw_negative)
        if raw_mode
        else (
            panel.description,
            ov.append_prompt,
            ov.negative_prompt,
        )
    )
    story = None if raw_mode else to_story(series, episode, variant)
    pv = None if raw_mode else next(p for p in story["panels"] if p["id"] == panel.id)
    fields = [] if raw_mode else _story_text_fields(story, pv)
    structured = tuple(record[key] for record, key in fields)
    texts = [*authored, *structured]
    unresolved = sorted({name for t in texts for name in V.unknown(t, table)})
    expanded_all = V.expand_fields((*authored, *structured), table)
    expanded = expanded_all[: len(authored)]
    for (record, key), value in zip(fields, expanded_all[len(authored) :], strict=True):
        record[key] = value
    if raw_mode:
        raw, raw_neg = expanded
        append, extra_neg = "", ""
    else:
        description, append, extra_neg = expanded
        raw, raw_neg = None, None
    # Interpret directives in supported authored fields only. Each field retains its
    # single variable-expansion budget before image numbers replace function text.
    raw = rewrite_prompt(raw, episode, references) if raw is not None else None
    append = rewrite_prompt(append, episode, references)
    if raw is not None:
        _check_prompt_budget(raw, raw_neg or "")
        return PanelPrompt(
            raw,
            raw_neg or "",
            width,
            height,
            chosen_seed,
            dialect,
            raw=True,
            loras=loras,
            unresolved=unresolved,
        )
    style_negative = _prompt_text(style.negative) if style else ""
    pv["description"] = rewrite_prompt(description, episode, references)
    if dialect == "natural":
        selected = (
            references
            if references is not None
            else select_references(bible, panel, style_id=style.id if style else None)
        )
        slots = {
            ref.owner: ref.slot
            for ref in selected
            if ref.owner != "manual" and bible.character(ref.owner) is not None
        }
        text, refs = P.natural(
            story,
            pv,
            with_refs=True,
            reference_slots=slots,
            style_description=style.description if style else "",
            model_lettering=model_lettering,
        )
        positive = _join(text, append, _prompt_text(quality or []))
        neg = _join(_prompt_text(negative or []), style_negative, extra_neg)
        _check_prompt_budget(positive, neg)
        return PanelPrompt(
            positive,
            neg,
            width,
            height,
            chosen_seed,
            dialect,
            refs=refs,
            loras=loras,
            unresolved=unresolved,
        )
    style_tags = tuple(style.tag_description) if style and style.tag_description else P.STYLE_TAGS
    pos_parts, neg_parts = P.danbooru_parts(story, pv, extra_style=style_tags)
    pos_parts = [(P.escape_tag(t), s) for t, s in pos_parts]
    # Only explicitly configured quality / negative fragments are sent.
    rest = [(t, s) for t, s in pos_parts if s != "quality"]
    pos_parts = P.sourced([(P.escape_tag(t), "profile") for t in quality or []] + rest)
    neg_parts = [(t, "profile") for t in P.dedupe(negative or [])]
    # The author's own text is appended verbatim (never deduped against generated tags).
    pos_parts += [(t, "append") for t in _split(append)]
    neg_parts += [(t, "style_negative") for t in _split(style_negative)]
    neg_parts += [(t, "extra") for t in _split(extra_neg)]
    refs = [c["id"] for c in pv["characters"]]
    positive = _prompt_text(t for t, _ in pos_parts)
    neg = _prompt_text(t for t, _ in neg_parts)
    _check_prompt_budget(positive, neg)
    return PanelPrompt(
        positive,
        neg,
        width,
        height,
        chosen_seed,
        dialect,
        refs=refs,
        loras=loras,
        unresolved=unresolved,
        sources=[{"tag": t, "source": s} for t, s in pos_parts],
        negative_sources=[{"tag": t, "source": s} for t, s in neg_parts],
    )


def compile_panel(
    series, episode, panel, *, references=None, profile=None, channel=None, **options
) -> PanelPrompt:
    from .panel_refs import DIRECTIVE_START, choices

    variant = options.get("variant")
    if references is None:
        references, _ = choices(series, episode, panel, variant)
    mode = lettering_mode(series, episode, panel, profile, channel)
    bible = apply_variant(series.bible, variant)
    table = V.table(series, panel, bible, variant.style_id if variant else None, variant)
    texts = list(V.expand_fields(tuple(d.text for d in panel.dialogues), table))
    instruction = _lettering_instruction(panel, bible, texts) if mode == "model" else ""
    compiled = _compile_panel(
        series, episode, panel, references=references, model_lettering=bool(instruction), **options
    )
    compiled.lettering_mode = mode
    compiled.lettering_texts = texts
    if instruction:
        compiled.positive = (compiled.positive + "\n" if compiled.positive else "") + instruction
        _check_prompt_budget(compiled.positive, compiled.negative)
        compiled.unresolved = sorted(
            set(compiled.unresolved)
            | {key for d in panel.dialogues for key in V.unknown(d.text, table)}
        )
        if compiled.sources:
            compiled.sources.append({"tag": instruction, "source": "lettering"})
    # Contributions from profiles/Bible data do not declare dependencies. Reject any
    # function text from them rather than guessing a slot or leaking raw instructions.
    if DIRECTIVE_START.search(compiled.positive) or DIRECTIVE_START.search(compiled.negative):
        raise ValueError(
            "refer_image 跨幕引用仅支持分幕画面描述、raw_prompt 和 append_prompt；"
            "请将预设、设定集或负向提示词中的引用移至这些分幕字段"
        )
    return compiled


def preview(
    series: Series,
    episode: Episode,
    panel: Panel,
    variant: VariantSet | None = None,
    *,
    profile: RenderProfile | None = None,
    references: list[RefChoice] | None = None,
    channel: dict | None = None,
) -> dict:
    """Both dialects side by side, using the same profile defaults as generation."""
    options = {
        "references": references,
        "profile": profile,
        "channel": channel,
        "base_width": profile.base_width if profile and not profile.cloud_shape else None,
        "quality": profile.quality_tags if profile else None,
        "negative": profile.negative_tags if profile else None,
    }
    tags = compile_panel(series, episode, panel, dialect="tags", variant=variant, seed=0, **options)
    natural = compile_panel(
        series, episode, panel, dialect="natural", variant=variant, seed=0, **options
    )
    return {
        "lettering_mode": tags.lettering_mode,
        "lettering_texts": tags.lettering_texts,
        "tags": tags.to_json(),
        "natural": natural.to_json(),
        "panel": panel_view(apply_variant(series.bible, variant), panel),
    }
