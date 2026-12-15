"""Apply reviewed draft text changes to a single episode without rebuilding its strip."""

from typing import Literal

from pydantic import Field, model_validator

from ..models import Episode, Panel, Series, StrictModel
from ..pipeline.panel_refs import DIRECTIVE, DIRECTIVE_START, authored_texts
from ..pipeline.variables import PATTERN
from ..storage import Conflict, NotFound
from .common import check_locked


class PanelTextChange(StrictModel):
    panel_id: str = Field(min_length=1)
    field: Literal["description", "dialogue", "positive", "negative"]
    dialogue_index: int | None = Field(default=None, ge=0, description="Zero-based dialogue index.")
    before: str
    after: str

    @model_validator(mode="after")
    def valid_target(self):
        if (self.field == "dialogue") != (self.dialogue_index is not None):
            raise ValueError("only dialogue changes require a dialogue_index")
        if self.before == self.after:
            raise ValueError("text change must change the draft")
        if self.field == "dialogue" and (not self.after or self.after.strip() != self.after):
            raise ValueError("provide a nonempty, trimmed dialogue line")
        return self


class PanelTextEdit(StrictModel):
    revision: int = Field(ge=0, description="Episode revision reviewed by the author.")
    changes: list[PanelTextChange] = Field(min_length=1, max_length=10000)

    @model_validator(mode="after")
    def distinct_targets(self):
        keys = {(c.panel_id, c.field, c.dialogue_index) for c in self.changes}
        if len(keys) != len(self.changes):
            raise ValueError("edit each field or dialogue line at most once")
        return self


def prompt_keys(panel: Panel) -> tuple[str, str]:
    if panel.overrides.raw_prompt is not None:
        return "raw_prompt", "raw_negative"
    return "append_prompt", "negative_prompt"


def _references(text: str) -> tuple[list[str], list[str]]:
    return [m[0] for m in DIRECTIVE.finditer(text)], DIRECTIVE_START.findall(text)


def _protected(text: str):
    return [m[0] for m in PATTERN.finditer(text)], _references(text)


def _write(panel: Panel, change: PanelTextChange) -> None:
    if change.field == "description":
        owner, key = panel, "description"
    elif change.field == "dialogue":
        index = change.dialogue_index
        if index is None or index >= len(panel.dialogues):
            raise Conflict("台词行已变化，请刷新后重新预览")
        owner, key = panel.dialogues[index], "text"
    else:
        positive, negative = prompt_keys(panel)
        owner, key = panel.overrides, positive if change.field == "positive" else negative
    if (getattr(owner, key) or "") != change.before:
        raise Conflict("分镜原文已变化，请刷新后重新预览")
    if _protected(change.before) != _protected(change.after):
        raise Conflict("替换会改动变量或参考图指令，请调整替换内容")
    setattr(owner, key, change.after)


def edit_panel_text(series: Series, episode: Episode, command: PanelTextEdit) -> None:
    """Work on copies until every line, protected token and expanded reference agrees."""
    originals = {p.id: p for p in episode.panels}
    selected = {c.panel_id for c in command.changes}
    missing = selected - originals.keys()
    if missing:
        raise NotFound(f"panel not found: {min(missing)}")
    check_locked(episode, selected, include_locked=False)
    edited = {pid: originals[pid].model_copy(deep=True) for pid in selected}
    for change in command.changes:
        _write(edited[change.panel_id], change)

    # A variable can provide part of a directive, e.g. "{prefix}image(2)".
    for pid in {c.panel_id for c in command.changes if c.field in ("description", "positive")}:
        panel = edited[pid]
        if not any(
            "{" in (text or "")
            for text in (
                panel.description,
                panel.overrides.raw_prompt,
                panel.overrides.append_prompt,
            )
        ):
            continue
        for variant in [None, *series.variants]:
            old = authored_texts(series, episode, originals[pid], variant)
            new = authored_texts(series, episode, panel, variant)
            if any(
                _references(a or "") != _references(b or "") for a, b in zip(old, new, strict=True)
            ):
                raise Conflict("替换会改变变量展开后的参考图，请调整替换内容")
    episode.panels = [edited.get(panel.id, panel) for panel in episode.panels]
