"""Review and apply selected updates from a live preset to an assembled album.

Preset synchronization deliberately writes only a per-panel, per-preset overlay.  It never
rewrites the source prompt, the album's frozen preset snapshot, the accepted image, or a task.
The domain models add ``Series.preset_sources``, ``Series.preset_input_keys`` and
``Panel.preset_values`` as the persistence contract for this module.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, Field

from .models import Episode, Panel, Preset, Series
from .storage import Conflict, NotFound

ProtectionReason = Literal["assembly_input", "album_edit", "later_preset", "panel_edit", "removed"]
_REASONS = {
    "assembly_input": "由装配时手动输入，保持原值",
    "album_edit": "作品中已有手动变量，保持原值",
    "later_preset": "被后续选中的预设覆盖",
    "panel_edit": "本幕有手动变量覆写，保持原值",
    "removed": "来源预设已移除此变量，保持原值",
}


class PanelVariableDiff(BaseModel):
    panel_id: str
    order: int
    title: str
    before: str | None
    after: str
    changed: bool
    applicable: bool
    reason: str | None = None
    reason_code: ProtectionReason | None = None


class PresetVariableDiff(BaseModel):
    key: str
    label: str
    before: str | None
    after: str
    changed: bool
    applicable_panel_count: int
    blocked_panel_count: int
    reason: str | None = None
    reason_code: ProtectionReason | None = None
    panels: list[PanelVariableDiff] = Field(default_factory=list)


class PresetSyncPreview(BaseModel):
    source_series_id: str
    source_revision: int
    source_title: str
    preset_id: str
    preset_title: str
    album_id: str
    album_revision: int
    album_title: str
    episode_id: str
    episode_revision: int
    episode_title: str
    preset_source_ref: str
    variables: list[PresetVariableDiff]
    panel_ids: list[str]


class PresetSyncApply(BaseModel):
    source_series_id: str
    preset_id: str
    album_id: str
    episode_id: str
    expected_source_revision: int = Field(ge=0)
    expected_album_revision: int = Field(ge=0)
    expected_episode_revision: int = Field(ge=0)
    panel_ids: list[str] = Field(min_length=1, max_length=2000)
    variable_keys: list[str] = Field(min_length=1, max_length=2000)
    skip_protected: bool = Field(
        default=False,
        description="Skip protected panel-variable pairs and apply all remaining changes atomically.",
    )


class PresetSyncResult(PresetSyncPreview):
    applied_panel_ids: list[str]
    applied_variable_keys: list[str]


@dataclass(frozen=True)
class PresetBinding:
    """The identity tying a frozen album preset to its live source."""

    ref_id: str
    source_series_id: str
    preset_id: str
    title: str
    snapshot: Preset


def _bindings(album: Series) -> list[PresetBinding]:
    refs = album.preset_sources
    if len(refs) != len(album.presets) or len({ref.id for ref in refs}) != len(refs):
        return []
    result = []
    for ref, snapshot in zip(refs, album.presets, strict=True):
        if ref.preset_id != snapshot.id:
            return []
        result.append(
            PresetBinding(
                ref_id=ref.id,
                source_series_id=ref.source_series_id,
                preset_id=ref.preset_id,
                title=ref.title,
                snapshot=snapshot,
            )
        )
    return result


def _source_preset(source: Series, preset_id: str) -> Preset:
    matches = [item for item in source.presets if item.id == preset_id]
    if not matches:
        raise NotFound(f"preset not found: {preset_id}")
    if len(matches) != 1:
        raise Conflict("来源中有多个同标识预设，无法安全同步")
    return matches[0]


def _binding(album: Series, source_series_id: str, preset_id: str) -> PresetBinding:
    matches = [
        ref
        for ref in _bindings(album)
        if ref.source_series_id == source_series_id and ref.preset_id == preset_id
    ]
    if not matches:
        raise Conflict("此作品没有记录该预设来源，无法安全同步")
    if len(matches) > 1:
        raise Conflict("作品中的预设来源不唯一，无法安全同步")
    if not matches[0].ref_id:
        raise Conflict("此作品缺少预设来源标识，请重新装配后再同步")
    return matches[0]


def _edited_keys(album: Series) -> set[str]:
    baseline: dict[str, str] = {}
    for preset in album.presets:
        baseline.update(preset.variables())
    return {key for key, value in album.variables.items() if baseline.get(key) != value}


def preset_value_layer(album: Series, panel: Panel) -> tuple[dict[str, str], set[str]]:
    """Return source-ordered preset values and album-level keys that must retain priority.

    ``Series.variables`` historically contains the already-merged preset values.  A matching
    value remains a legacy snapshot, while a value that differs from that frozen layer is a
    manual edit.  Assembly inputs are marked separately so even a value equal to its preset
    baseline remains explicitly authored.
    """
    if not album.preset_sources:
        return {}, set()
    values: dict[str, str] = {}
    for binding in _bindings(album):
        values.update(binding.snapshot.variables())
        values.update(panel.preset_values.get(binding.ref_id, {}))
    return values, set(album.preset_input_keys) | _edited_keys(album)


def _blocked_reason(
    panel: Panel,
    key: str,
    current: dict[str, str],
    inputs: set[str],
    manual: set[str],
    shadowed: set[str],
) -> ProtectionReason | None:
    if key not in current:
        return "removed"
    if key in manual:
        return "album_edit"
    if key in inputs:
        return "assembly_input"
    if key in shadowed:
        return "later_preset"
    if f"${key}" in panel.overrides.values:
        return "panel_edit"
    return None


def preview_plan(
    source: Series,
    source_preset: Preset,
    album: Series,
    episode: Episode,
) -> PresetSyncPreview:
    """Build an all-panels, all-changed-keys diff without mutating source documents."""
    if album.kind != "album" or episode.series_id != album.id:
        raise NotFound("album or episode not found")
    binding = _binding(album, source.id, source_preset.id)
    current = source_preset.variables()
    frozen = binding.snapshot.variables()
    panels = episode.ordered_panels()
    changed_keys = dict.fromkeys(
        key for key in dict.fromkeys([*frozen, *current]) if frozen.get(key) != current.get(key)
    )
    # A source may have reverted to its frozen value after an earlier partial sync.
    for panel in panels:
        for key, value in panel.preset_values.get(binding.ref_id, {}).items():
            if current.get(key) != value:
                changed_keys[key] = None
    from .pipeline.variables import table as variable_table

    inputs = set(album.preset_input_keys)
    manual = _edited_keys(album)
    bindings = _bindings(album)
    later = bindings[bindings.index(binding) + 1 :]
    later_keys = {key for ref in later for key in ref.snapshot.variables()}
    # Compute the effective table only once per panel. Later presets can also have
    # newly introduced keys in a per-panel overlay that shadows the current source.
    tables = {}
    shadowed = {}
    if changed_keys:
        for panel in panels:
            tables[panel.id] = variable_table(album, panel)
            shadowed[panel.id] = later_keys | {
                key for ref in later for key in panel.preset_values.get(ref.ref_id, {})
            }
    labels = {
        entry.key: entry.label for entry in [*binding.snapshot.entries, *source_preset.entries]
    }
    diffs: list[PresetVariableDiff] = []
    for key in changed_keys:
        per_panel: list[PanelVariableDiff] = []
        for panel in panels:
            reason = _blocked_reason(panel, key, current, inputs, manual, shadowed[panel.id])
            before = tables[panel.id].get(key)
            after = current.get(key, "")
            per_panel.append(
                PanelVariableDiff(
                    panel_id=panel.id,
                    order=panel.order,
                    title=panel.description[:80] or f"第 {panel.order + 1} 幕",
                    before=before,
                    after=after,
                    changed=before != after,
                    applicable=reason is None,
                    reason=_REASONS[reason] if reason else None,
                    reason_code=reason,
                )
            )
        applicable_count = sum(item.applicable for item in per_panel)
        reasons = {item.reason_code for item in per_panel if item.reason_code}
        common_reason = next(iter(reasons)) if len(reasons) == 1 else None
        diffs.append(
            PresetVariableDiff(
                key=key,
                label=labels.get(key) or key,
                before=frozen.get(key),
                after=current.get(key, ""),
                changed=True,
                applicable_panel_count=applicable_count,
                blocked_panel_count=len(per_panel) - applicable_count,
                reason=_REASONS[common_reason] if common_reason else None,
                reason_code=common_reason,
                panels=per_panel,
            )
        )
    return PresetSyncPreview(
        source_series_id=source.id,
        source_revision=source.revision,
        source_title=source.title,
        preset_id=source_preset.id,
        preset_title=source_preset.title,
        album_id=album.id,
        album_revision=album.revision,
        album_title=album.title,
        episode_id=episode.id,
        episode_revision=episode.revision,
        episode_title=episode.title,
        preset_source_ref=binding.ref_id,
        variables=diffs,
        panel_ids=[panel.id for panel in panels],
    )


def apply_plan(
    album: Series,
    episode: Episode,
    preview: PresetSyncPreview,
    panel_ids: list[str],
    variable_keys: list[str],
    *,
    skip_protected: bool = False,
) -> list[Panel]:
    """Apply only previewed fields to explicitly selected panels; return changed panels."""
    requested_panels = set(panel_ids)
    requested_keys = set(variable_keys)
    if len(requested_panels) != len(panel_ids) or len(requested_keys) != len(variable_keys):
        raise ValueError("所选分幕与变量不能重复")
    available_panels = set(preview.panel_ids)
    diffs = {item.key: item for item in preview.variables}
    if not requested_panels <= available_panels:
        raise ValueError("所选分幕不属于当前话")
    if not requested_keys <= set(diffs):
        raise ValueError("所选变量不在当前预览差异中")

    if album.id != preview.album_id or episode.id != preview.episode_id:
        raise Conflict("所选作品或话已变化，请重新预览")
    # Collect the whole sparse patch before touching any panel. Unknown keys, missing
    # states, and stale selections remain errors even when skipping protected cells.
    updates: dict[str, dict[str, str]] = {}
    for key in variable_keys:
        diff = diffs[key]
        states = {item.panel_id: item for item in diff.panels}
        for panel_id in panel_ids:
            state = states.get(panel_id)
            if state is None:
                raise Conflict("分幕与预览不一致，请重新预览")
            if not state.applicable:
                if skip_protected:
                    continue
                raise Conflict(f"无法安全应用变量 {key} 到分幕 {panel_id}：{state.reason}")
            if state.changed:
                updates.setdefault(panel_id, {})[key] = state.after

    changed = []
    for panel in episode.panels:
        if panel.id not in updates:
            continue
        panel.preset_values.setdefault(preview.preset_source_ref, {}).update(updates[panel.id])
        changed.append(panel)
    return changed


def preview_sync(ctx, source_series_id: str, preset_id: str, album_id: str, episode_id: str):
    with ctx.store.tx():
        source = ctx.store.get_series(source_series_id)
        if source.kind not in ("workshop", "kit"):
            raise NotFound(f"preset source not found: {source_series_id}")
        preset = _source_preset(source, preset_id)
        album = ctx.store.get_series(album_id)
        episode = ctx.store.get_episode(episode_id)
        return preview_plan(source, preset, album, episode)


def apply_sync(ctx, command: PresetSyncApply) -> PresetSyncResult:
    """Atomically apply a reviewed subset while rejecting changed documents and active jobs."""
    owners = [command.album_id, command.episode_id, command.source_series_id]
    with ctx.engine.operation_guard(owners), ctx.store.tx():
        source = ctx.store.get_series(command.source_series_id)
        if source.kind not in ("workshop", "kit"):
            raise NotFound(f"preset source not found: {command.source_series_id}")
        album = ctx.store.get_series(command.album_id)
        episode = ctx.store.get_episode(command.episode_id)
        if source.revision != command.expected_source_revision:
            raise Conflict("来源预设已变化，请重新预览")
        if album.revision != command.expected_album_revision:
            raise Conflict("作品已变化，请重新预览")
        if episode.revision != command.expected_episode_revision:
            raise Conflict("本话已变化，请重新预览")
        preset = _source_preset(source, command.preset_id)
        preview = preview_plan(source, preset, album, episode)
        updated_episode = episode.model_copy(deep=True)
        changed_panels = apply_plan(
            album,
            updated_episode,
            preview,
            command.panel_ids,
            command.variable_keys,
            skip_protected=command.skip_protected,
        )
        if not changed_panels:
            raise Conflict("没有可更新的分幕")
        ctx.store.save_episode(updated_episode, expected_revision=command.expected_episode_revision)
        applied_ids = {panel.id for panel in changed_panels}
        applied_keys = {
            diff.key
            for diff in preview.variables
            if any(
                row.panel_id in applied_ids and row.applicable and row.changed
                for row in diff.panels
            )
        }
        result = preview.model_dump()
        result["episode_revision"] = updated_episode.revision
        return PresetSyncResult(
            **result,
            applied_panel_ids=[panel.id for panel in changed_panels],
            applied_variable_keys=[key for key in command.variable_keys if key in applied_keys],
        )
