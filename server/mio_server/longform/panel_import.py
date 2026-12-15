"""Create and import editable panel drafts without copying live episode identities."""

from typing import Any

from ..models import Episode, EpisodeCreate, Panel, Series, new_id
from ..pipeline.panel_refs import DIRECTIVE
from ..storage import Conflict, SQLiteStore
from .common import check_reference_variables, panel_reference_ids, remap_panel_references


def imported_panels(series: Series, drafts: list[dict[str, Any]]) -> list[Panel]:
    """Resolve references against original positions, then assign fresh IDs in file order."""
    source = Episode(
        series_id=series.id,
        title="",
        order=0,
        panels=[Panel.model_validate({"order": index, **raw}) for index, raw in enumerate(drafts)],
    )
    panel_map = {panel.id: new_id("panel") for panel in source.panels}
    complete_order = sorted(p.order for p in source.panels) == list(range(len(source.panels)))
    fresh = []
    for index, panel in enumerate(source.panels):
        check_reference_variables(series, source, panel)
        if panel_reference_ids(source, panel) - panel_map.keys():
            raise Conflict("imported panel reference is outside the imported selection")
        if not complete_order and any(
            match[1].strip().strip("\"'").isascii() and match[1].strip().strip("\"'").isdecimal()
            for text in (
                panel.description,
                panel.overrides.raw_prompt,
                panel.overrides.append_prompt,
            )
            for match in DIRECTIVE.finditer(text or "")
        ):
            raise Conflict("imported ordinal references require the complete original order")
        clone = panel.model_copy(deep=True)
        remap_panel_references(source, clone, panel_map)
        clone.id = panel_map[panel.id]
        clone.order = index
        fresh.append(clone)
    return fresh


def create_draft_episode(store: SQLiteStore, series: Series, draft: EpisodeCreate) -> Episode:
    """Called inside the transaction that owns the series and selects the next free order."""
    order = draft.order if draft.order is not None else store.next_episode_order(series.id)
    panels = imported_panels(series, draft.panels) if draft.panels else []
    for index, panel in enumerate(panels, 1):
        if any(control.source == "take" for control in panel.controls):
            raise Conflict(
                f"第 {index} 幕使用了候选图作为控制图，分镜文件不含候选图，请改用素材后导出"
            )
    episode = Episode(
        series_id=series.id,
        title=draft.title,
        order=order,
        synopsis=draft.synopsis,
        base_prompt=draft.base_prompt,
        lettering_mode=draft.lettering_mode,
        panels=panels,
    )
    return store.create_episode(episode)
