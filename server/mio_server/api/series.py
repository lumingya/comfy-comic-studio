"""Series, episodes (paged), panels and takes."""

from __future__ import annotations

import json
from typing import Any, Literal

from fastapi import Query, status
from pydantic import BaseModel, Field, field_validator, model_validator

from ..checkpoints import Checkpoints
from ..checkpoints.models import WorkSnapshot
from ..longform.common import (
    check_reference_variables,
    panel_reference_ids,
    preserve_resequenced_references,
    remap_panel_references,
)
from ..longform.deletion import (
    list_panel_deletions,
    preview_panel_deletion,
    remove_panels,
    undo_panel_deletion,
)
from ..longform.models import PanelDeletionPreview, PanelDeletionSummary, UndoPanelDeletion
from ..longform.panel_text import PanelTextEdit, edit_panel_text, prompt_keys
from ..models import (
    Box,
    Episode,
    EpisodeCreate,
    EpisodePatch,
    LetteringLayer,
    Panel,
    Series,
    SeriesCard,
    SeriesCreate,
    SeriesPatch,
    StrictModel,
    TakeStatus,
    VariantSet,
    new_id,
)
from ..pipeline import assistant as A
from ..pipeline import variables as V
from ..pipeline.compiler import preview as prompt_preview
from ..pipeline.panel_refs import DIRECTIVE, PREFIX, choices, validate_graph
from ..pipeline.story import apply_variant
from ..storage import Conflict, NotFound
from .deps import Ctx
from .operations import Router as APIRouter

router = APIRouter(tags=["series"])


class PanelCreate(BaseModel):
    panel: dict[str, Any] = Field(default_factory=dict)
    revision: int | None = Field(default=None, ge=0)
    after: str | None = Field(
        default=None, description="Insert after this panel; null = at the end"
    )


class PanelPatch(BaseModel):
    changes: dict[str, Any]
    revision: int | None = None


class EpisodeDraftPatch(StrictModel):
    """Save a reviewed set of header fields and one panel together at an exact revision."""

    revision: int = Field(ge=0)
    title: str | None = None
    synopsis: str | None = None
    base_prompt: str | None = None
    panel_id: str | None = Field(default=None, min_length=1)
    changes: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _check_draft(self):
        if self.title is not None and not self.title.strip():
            raise ValueError("title is required")
        if (self.panel_id is not None) != bool(self.changes):
            raise ValueError("panel_id and panel changes must be specified together")
        if not self.changes and all(
            value is None for value in (self.title, self.synopsis, self.base_prompt)
        ):
            raise ValueError("no draft changes")
        if set(self.changes) - (set(Panel.model_fields) - {"id", "order"}):
            raise ValueError("draft changes must target editable panel fields")
        return self


class Reorder(BaseModel):
    order: list[str]
    revision: int | None = None


class PanelPromptEdit(StrictModel):
    """Edit the authored text used by each panel. Omitted fields stay unchanged."""

    mode: Literal["append", "replace"] = "append"
    positive: str | None = None
    negative: str | None = None

    @model_validator(mode="after")
    def check_edit(self):
        values = [v for v in (self.positive, self.negative) if v is not None]
        if not values or (self.mode == "append" and any(not v.strip() for v in values)):
            raise ValueError("provide text to append or use replace to clear the prompt")
        return self

    def fields(self, panel: Panel) -> dict[str, str]:
        ov = panel.overrides
        positive, negative = prompt_keys(panel)
        fields = {}
        for key, value in ((positive, self.positive), (negative, self.negative)):
            if value is None:
                continue
            if self.mode == "append":
                current = getattr(ov, key) or ""
                value = ", ".join(part for part in (current, value.strip()) if part)
            fields[key] = value
        return fields


class PanelBatch(BaseModel):
    """Same ``changes`` applied to several panels in one revision (``overrides`` is merged)."""

    panel_ids: list[str]
    changes: dict[str, Any]
    # Text to add after each panel's own value (comma-joined) instead of replacing it;
    # keys are override fields such as ``append_prompt`` / ``negative_prompt``.
    append_text: dict[str, str] = Field(default_factory=dict)
    prompt_edit: PanelPromptEdit | None = None
    revision: int | None = None

    @model_validator(mode="after")
    def unambiguous_prompts(self):
        if self.prompt_edit is not None:
            overrides = self.changes.get("overrides", {})
            names = {"append_prompt", "negative_prompt", "raw_prompt", "raw_negative"}
            if (
                not isinstance(overrides, dict)
                or names.intersection(overrides)
                or names.intersection(self.append_text)
            ):
                raise ValueError("use either prompt_edit or explicit prompt fields in one request")
        return self


class PanelIds(BaseModel):
    panel_ids: list[str]
    revision: int | None = Field(default=None, ge=0)


class PanelImport(BaseModel):
    """Panels exported from this or another episode; ids are re-issued, order follows the list."""

    panels: list[dict[str, Any]]
    after: str | None = None
    revision: int | None = Field(default=None, ge=0)


class PanelRestore(BaseModel):
    revision: int
    expected_revision: int | None = Field(default=None, ge=0)


class PanelVersion(StrictModel):
    """One distinct saved panel state and the live episode revision used for comparison."""

    revision: int
    episode_revision: int
    created_at: str
    take_id: str | None
    asset_id: str | None
    lettering_count: int
    lettering: list[LetteringLayer]
    panel_box: Box | None
    shot: str
    description: str
    prompt: str
    dialogue: str
    panel: Panel


class GenerateEpisode(BaseModel):
    sentence: str
    title: str | None = None


class VariantAppend(StrictModel):
    variants: list[VariantSet] = Field(min_length=1, max_length=24)

    @field_validator("variants")
    @classmethod
    def finite_json(cls, value: list[VariantSet]) -> list[VariantSet]:
        try:
            json.dumps([variant.model_dump(mode="python") for variant in value], allow_nan=False)
        except ValueError:
            raise ValueError("variants require finite JSON values") from None
        return value


# ------------------------------------------------------------------ series
@router.get("/series", response_model=list[SeriesCard])
def list_series(ctx: Ctx, deleted: bool = False) -> list[SeriesCard]:
    """The books on the shelf (the hidden 创作工坊 series is not one)."""
    stats = ctx.store.series_stats()
    cards = []
    for series in ctx.store.list_series(deleted=deleted):
        if series.kind != "album":
            continue
        s = stats.get(series.id, {})
        data = series.model_dump()
        chosen = data.pop("cover_asset_id")
        cards.append(
            SeriesCard(
                **data,
                episode_count=s.get("episodes", 0),
                panel_count=s.get("panels", 0),
                adopted_count=s.get("adopted", 0),
                cover_asset_id=chosen or s.get("cover"),
                cover_auto=not chosen,
                synopsis=V.display(s.get("synopsis") or "", V.series_table(series)),
            )
        )
    return cards


@router.post("/series", response_model=Series, status_code=status.HTTP_201_CREATED)
def create_series(ctx: Ctx, payload: SeriesCreate) -> Series:
    return ctx.store.create_series(Series(title=payload.title, subtitle=payload.subtitle))


@router.get("/series/{series_id}", response_model=Series)
def get_series(ctx: Ctx, series_id: str) -> Series:
    return ctx.store.get_series(series_id)


@router.patch("/series/{series_id}", response_model=Series)
def patch_series(ctx: Ctx, series_id: str, payload: SeriesPatch) -> Series:
    changes = payload.model_dump(exclude_unset=True, exclude={"expected_presets"})
    if payload.expected_presets is not None and "presets" not in changes:
        raise ValueError("expected_presets requires a preset library replacement")

    def apply(series: Series) -> None:
        if payload.expected_presets is not None and series.presets != payload.expected_presets:
            raise Conflict(
                "预设已在另一处修改。本页未保存的内容仍保留，请先复制修改，再重新载入核对。"
            )
        if payload.variables is not None and series.preset_sources:
            authored = set(series.preset_input_keys)
            authored.update(
                key
                for key, value in payload.variables.items()
                if series.variables.get(key) != value
            )
            series.preset_input_keys = sorted(authored)
        for key in changes:
            setattr(series, key, getattr(payload, key))

    series = ctx.store.update_series(series_id, apply)
    if ctx.queue and series.kind == "album":
        if series.status != "draft":
            ctx.queue.forget(series.id)  # 清空已完成: the album moved to the shelf
        elif "concurrency" in changes:
            ctx.queue.retune(series)
    return series


@router.post("/series/{series_id}/variants", response_model=Series)
def append_variants(ctx: Ctx, series_id: str, body: VariantAppend) -> Series:
    """Append native variants atomically; an existing ID is never replaced.

    Retrying identical IDs and content adds nothing. A conflicting ID rejects the whole batch,
    including conflicts within that batch, without exposing submitted or stored field values.
    """

    def append(series: Series) -> None:
        known: dict[str, list[VariantSet]] = {}
        for variant in series.variants:
            known.setdefault(variant.id, []).append(variant)
        additions = []
        for variant in body.variants:
            existing = known.get(variant.id)
            if existing:
                if any(item != variant for item in existing):
                    raise Conflict("variant ID already exists with different content")
            else:
                if variant.style_id and series.bible.style(variant.style_id) is None:
                    raise ValueError("variant style target no longer exists")
                apply_variant(series.bible, variant)
                additions.append(variant)
                known[variant.id] = [variant]
        series.variants.extend(additions)

    return ctx.store.update_series(series_id, append)


@router.delete("/series/{series_id}", status_code=status.HTTP_204_NO_CONTENT)
def trash_series(ctx: Ctx, series_id: str) -> None:
    ctx.trash.delete_series(series_id)
    if ctx.queue:
        ctx.queue.forget(series_id)


@router.post("/series/{series_id}/restore", response_model=Series)
def restore_series(ctx: Ctx, series_id: str) -> Series:
    ctx.trash.restore_series(series_id)
    return ctx.store.get_series(series_id)


# ---------------------------------------------------------------- episodes
@router.get("/series/{series_id}/episodes")
def list_episodes(
    ctx: Ctx, series_id: str, offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=200)
) -> dict:
    items, total = ctx.store.episode_summaries(series_id, offset, limit)
    return {"items": items, "total": total, "offset": offset, "limit": limit}


@router.post(
    "/series/{series_id}/episodes", response_model=Episode, status_code=status.HTTP_201_CREATED
)
def create_episode(ctx: Ctx, series_id: str, payload: EpisodeCreate) -> Episode:
    ctx.store.get_series(series_id)
    order = payload.order if payload.order is not None else ctx.store.next_episode_order(series_id)
    episode = Episode(
        series_id=series_id,
        title=payload.title,
        order=order,
        synopsis=payload.synopsis,
        base_prompt=payload.base_prompt,
        lettering_mode=payload.lettering_mode,
    )
    return ctx.store.create_episode(episode)


@router.post(
    "/series/{series_id}/episodes/generate",
    response_model=Episode,
    status_code=status.HTTP_201_CREATED,
)
def generate_episode(ctx: Ctx, series_id: str, payload: GenerateEpisode) -> Episode:
    """One sentence → script via the LLM.  New characters / scenes are added to the bible."""
    series = ctx.store.get_series(series_id)
    bible, episode = A.generate_episode(
        series, payload.sentence, ctx.llm_factory(), ctx.store.next_episode_order(series_id)
    )

    def merge(s: Series) -> None:
        known_c = {c.id for c in s.bible.characters}
        known_l = {x.id for x in s.bible.locations}
        s.bible.characters += [c for c in bible.characters if c.id not in known_c]
        s.bible.locations += [x for x in bible.locations if x.id not in known_l]
        if not s.bible.styles:
            s.bible.styles = bible.styles

    ctx.store.update_series(series_id, merge)
    if payload.title:
        episode.title = payload.title
    filtered = ctx.hooks.filter(
        "script.generated",
        episode,
        series=ctx.store.get_series(series_id),
        sentence=payload.sentence,
    )
    if isinstance(filtered, Episode):
        episode = filtered
    return ctx.store.create_episode(episode)


@router.get("/episodes/{episode_id}", response_model=Episode)
def get_episode(ctx: Ctx, episode_id: str) -> Episode:
    return ctx.store.get_episode(episode_id)


@router.patch("/episodes/{episode_id}", response_model=Episode)
def patch_episode(ctx: Ctx, episode_id: str, payload: EpisodePatch) -> Episode:
    changes = payload.model_dump(exclude_unset=True, exclude={"revision"})

    def apply(ep: Episode) -> None:
        for key in changes:
            setattr(ep, key, getattr(payload, key))

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


@router.delete("/episodes/{episode_id}", status_code=status.HTTP_204_NO_CONTENT)
def trash_episode(ctx: Ctx, episode_id: str) -> None:
    ctx.trash.delete_episode(episode_id)


@router.post("/episodes/{episode_id}/restore")
def restore_episode(ctx: Ctx, episode_id: str) -> dict:
    return ctx.trash.restore_episode(episode_id)


# ------------------------------------------------------------------ panels
def _sequence(ep: Episode, ids: list[str]) -> None:
    by_id = {p.id: p for p in ep.panels}
    for i, pid in enumerate(ids):
        by_id[pid].order = i
    ep.panels = [by_id[pid] for pid in ids]


def _insert_position(ids: list[str], after: str | None) -> int:
    if after is None:
        return len(ids)
    if after not in ids:
        raise Conflict("插入位置的分镜已移走或删除，请重新选择位置")
    return ids.index(after) + 1


@router.post("/episodes/{episode_id}/panels", response_model=Episode, status_code=201)
def add_panel(ctx: Ctx, episode_id: str, payload: PanelCreate) -> Episode:
    def apply(ep: Episode) -> None:
        panel = Panel.model_validate({**payload.panel, "order": 0})
        ids = [p.id for p in ep.ordered_panels()]
        if panel.id in ids:
            raise ValueError(f"panel id already exists: {panel.id}")
        pos = _insert_position(ids, payload.after)
        order = ids[:pos] + [panel.id] + ids[pos:]
        preserve_resequenced_references(ctx.store.get_series(ep.series_id), ep, order)
        ep.panels.append(panel)
        _sequence(ep, order)

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


def _merged(panel: Panel, changes: dict[str, Any]) -> Panel:
    """``changes`` over ``panel``; id / order never change, ``overrides`` merges key by key."""
    data = {**panel.model_dump(), **changes, "id": panel.id, "order": panel.order}
    if isinstance(changes.get("overrides"), dict):
        data["overrides"] = {**panel.overrides.model_dump(), **changes["overrides"]}
    return Panel.model_validate(data)


@router.patch("/episodes/{episode_id}/draft", response_model=Episode)
def save_episode_draft(ctx: Ctx, episode_id: str, payload: EpisodeDraftPatch) -> Episode:
    """Apply just the reviewed fields. Preserve order, takes, layout and other authors' edits."""

    def apply(ep: Episode) -> None:
        if payload.panel_id is not None:
            panel = ep.panel(payload.panel_id)
            if panel is None:
                raise Conflict("the edited panel is no longer in this episode")
            ep.panels[ep.panels.index(panel)] = _merged(panel, payload.changes)
        for field in ("title", "synopsis", "base_prompt"):
            value = getattr(payload, field)
            if value is not None:
                setattr(ep, field, value)

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


@router.patch("/episodes/{episode_id}/panels/{panel_id}", response_model=Episode)
def patch_panel(ctx: Ctx, episode_id: str, panel_id: str, payload: PanelPatch) -> Episode:
    def apply(ep: Episode) -> None:
        panel = ep.panel(panel_id)
        if panel is None:
            raise NotFound(f"panel not found: {panel_id}")
        ep.panels[ep.panels.index(panel)] = _merged(panel, payload.changes)

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


@router.post("/episodes/{episode_id}/panels/batch", response_model=Episode)
def patch_panels(ctx: Ctx, episode_id: str, payload: PanelBatch) -> Episode:
    """Apply one edit to the selected panels, keeping each panel's prompt mode."""

    def apply(ep: Episode) -> None:
        wanted = set(payload.panel_ids)
        missing = wanted - {p.id for p in ep.panels}
        if missing:
            raise NotFound(f"panel not found: {sorted(missing)[0]}")

        def edit(panel: Panel) -> Panel:
            changes = dict(payload.changes)
            if payload.append_text or payload.prompt_edit:
                current = panel.overrides.model_dump() if payload.append_text else {}
                joined = {
                    key: ", ".join(x for x in (str(current.get(key) or ""), text) if x)
                    for key, text in payload.append_text.items()
                }
                overrides = changes.get("overrides")
                changes["overrides"] = {
                    **(overrides if isinstance(overrides, dict) else {}),
                    **joined,
                    **(payload.prompt_edit.fields(panel) if payload.prompt_edit else {}),
                }
            return _merged(panel, changes)

        ep.panels = [edit(p) if p.id in wanted else p for p in ep.panels]

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


@router.post("/episodes/{episode_id}/panels/edit-text", response_model=Episode)
def edit_text(ctx: Ctx, episode_id: str, payload: PanelTextEdit) -> Episode:
    """Apply exact, reviewed changes to draft text. Preserve variables, image references and locks."""

    def apply(ep: Episode) -> None:
        edit_panel_text(ctx.store.get_series(ep.series_id), ep, payload)

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


@router.post("/episodes/{episode_id}/panels/batch-delete", response_model=Episode)
def delete_panels(ctx: Ctx, episode_id: str, payload: PanelIds) -> Episode:
    return remove_panels(ctx.store, episode_id, set(payload.panel_ids), payload.revision)


@router.post("/episodes/{episode_id}/panels/undo-delete", response_model=Episode)
def undo_delete_panels(ctx: Ctx, episode_id: str, payload: UndoPanelDeletion) -> Episode:
    """Restore one deletion with its original panel IDs, crops, lettering and references."""
    return undo_panel_deletion(ctx.store, episode_id, payload)


@router.get("/episodes/{episode_id}/panel-deletions", response_model=list[PanelDeletionSummary])
def recent_panel_deletions(ctx: Ctx, episode_id: str):
    """List unconsumed panel deletions within the saved history, newest first."""
    return list_panel_deletions(ctx.store, episode_id)


@router.get(
    "/episodes/{episode_id}/panel-deletions/{revision}", response_model=PanelDeletionPreview
)
def deleted_panel_preview(ctx: Ctx, episode_id: str, revision: int):
    """Preview the original drafts and check whether they can be restored in place."""
    return preview_panel_deletion(ctx.store, episode_id, revision)


@router.post("/episodes/{episode_id}/panels/import", response_model=Episode, status_code=201)
def import_panels(ctx: Ctx, episode_id: str, payload: PanelImport) -> Episode:
    def apply(ep: Episode) -> None:
        ids = [p.id for p in ep.ordered_panels()]
        pos = _insert_position(ids, payload.after)
        source = Episode(
            series_id=ep.series_id,
            title=ep.title,
            order=ep.order,
            panels=[
                Panel.model_validate({"order": index, **raw})
                for index, raw in enumerate(payload.panels)
            ],
        )
        series = ctx.store.get_series(ep.series_id)
        fresh = []
        panel_map = {panel.id: new_id("panel") for panel in source.panels}
        if len(panel_map) != len(source.panels):
            raise ValueError("imported panel IDs must be unique")
        for panel in source.panels:
            check_reference_variables(series, source, panel)
            if panel_reference_ids(source, panel) - panel_map.keys():
                raise Conflict("imported panel reference is outside the imported selection")
            if any(
                match[1].strip().strip("\"'").isascii()
                and match[1].strip().strip("\"'").isdecimal()
                for text in (
                    panel.description,
                    panel.overrides.raw_prompt,
                    panel.overrides.append_prompt,
                )
                for match in DIRECTIVE.finditer(text or "")
            ) and sorted(p.order for p in source.panels) != list(range(len(source.panels))):
                raise Conflict("imported ordinal references require the complete original order")
            clone = panel.model_copy(deep=True)
            remap_panel_references(source, clone, panel_map)
            clone.id = panel_map[panel.id]
            fresh.append(clone)
        order = ids[:pos] + [p.id for p in fresh] + ids[pos:]
        preserve_resequenced_references(series, ep, order)
        ep.panels.extend(fresh)
        _sequence(ep, order)

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


@router.get("/episodes/{episode_id}/panels/{panel_id}/history", response_model=list[PanelVersion])
def panel_history(ctx: Ctx, episode_id: str, panel_id: str) -> list[PanelVersion]:
    """Earlier saved versions of one panel (newest first, unchanged saves collapsed)."""
    with ctx.store.tx():
        head = ctx.store.episode_revision(episode_id)
        snapshots = list(ctx.store.panel_snapshots(episode_id, panel_id))
    out: list[PanelVersion] = []
    last = None
    for snapshot in snapshots:
        panel = snapshot.panel
        fingerprint = (
            panel.model_dump(exclude={"order"}),
            snapshot.take_id,
            snapshot.asset_id,
            snapshot.lettering,
            snapshot.panel_box[:2] if snapshot.lettering and snapshot.panel_box else None,
        )
        if fingerprint == last:
            # Report the earliest save of this state, with its own timestamp and panel order.
            out[-1].revision = snapshot.revision
            out[-1].created_at = snapshot.created_at
            out[-1].panel = panel
            out[-1].panel_box = snapshot.panel_box
            continue
        last = fingerprint
        out.append(
            PanelVersion(
                revision=snapshot.revision,
                episode_revision=head,
                created_at=snapshot.created_at,
                asset_id=snapshot.asset_id,
                take_id=snapshot.take_id,
                lettering_count=len(snapshot.lettering),
                lettering=snapshot.lettering,
                panel_box=snapshot.panel_box,
                shot=panel.shot,
                description=panel.description,
                prompt=(
                    panel.overrides.raw_prompt
                    if panel.overrides.raw_prompt is not None
                    else panel.overrides.append_prompt
                ),
                dialogue=panel.dialogues[0].text if panel.dialogues else "",
                panel=panel,
            )
        )
    return out


def _restore_selection(ep: Episode, older: Episode, panel_id: str) -> None:
    """Only the primary selection is shown in history. Keep variants and later takes intact."""
    saved = older.adopted(panel_id)
    if saved:
        existing = ep.take(saved.id)
        if not saved.asset_id or (
            existing
            and (
                existing.asset_id != saved.asset_id
                or existing.panel_id != panel_id
                or existing.variant_id is not None
            )
        ):
            raise Conflict("历史采用图与当前素材冲突")
        if existing is None:
            ep.takes.append(saved)
        else:
            existing.status = TakeStatus.adopted
    for take in ep.takes:
        if (
            take.panel_id == panel_id
            and take.variant_id is None
            and take.status == TakeStatus.adopted
            and (saved is None or take.id != saved.id)
        ):
            take.status = TakeStatus.candidate


def _restore_lettering(ep: Episode, older: Episode, panel_id: str) -> None:
    saved = [layer for layer in older.strip.lettering if layer.panel_id == panel_id]
    current = ep.strip.lettering
    taken = {layer.id for layer in current if layer.panel_id != panel_id}
    for layer in saved:
        if layer.id in taken:
            raise Conflict("历史文字图层标识与当前排版冲突")
        taken.add(layer.id)

    # Letter positions are absolute canvas coordinates. Follow the current panel on the strip.
    before = older.strip.panel_boxes.get(panel_id)
    after = ep.strip.panel_boxes.get(panel_id)
    if before and after:
        dx, dy = after[0] - before[0], after[1] - before[1]
        for layer in saved:
            x0, y0, x1, y1 = layer.box
            layer.box = (x0 + dx, y0 + dy, x1 + dx, y1 + dy)
            if layer.tail_to:
                layer.tail_to = (layer.tail_to[0] + dx, layer.tail_to[1] + dy)

    # Reuse the panel's layer slots, preserving the stacking order of unrelated layers.
    replacements = iter(saved)
    layers = []
    insert_at = len(current)
    for layer in current:
        if layer.panel_id != panel_id:
            layers.append(layer)
            continue
        replacement = next(replacements, None)
        if replacement:
            layers.append(replacement)
        insert_at = len(layers)
    layers[insert_at:insert_at] = replacements
    ep.strip.lettering = layers


def _check_restored_references(series: Series, ep: Episode, restored: Panel) -> None:
    """Check the restored panel's reachable graph, including already adopted references."""
    panels = {p.id: p for p in ep.panels}
    try:
        for variant in [None, *series.variants]:
            pending = [restored.id]
            edges = {}
            while pending:
                pid = pending.pop()
                if pid in edges:
                    continue
                refs, _ = choices(series, ep, panels[pid], variant)
                edges[pid] = tuple(ref.owner[6:] for ref in refs if ref.owner.startswith("panel:"))
                pending.extend(edges[pid])
            validate_graph(edges)
    except ValueError as exc:
        raise Conflict(str(exc)) from None


@router.post("/episodes/{episode_id}/panels/{panel_id}/restore", response_model=Episode)
def restore_panel(ctx: Ctx, episode_id: str, panel_id: str, payload: PanelRestore) -> Episode:
    """Restore a draft, its selected image and text layers at the panel's current position."""
    with ctx.engine.operation_guard({episode_id}), ctx.store.tx(immediate=True):
        ep = ctx.store.get_episode(episode_id)
        if payload.expected_revision is not None and ep.revision != payload.expected_revision:
            raise Conflict("本话已修改，请重新查看历史版本再回退")
        panel = ep.panel(panel_id)
        if panel is None:
            raise NotFound(f"panel not found: {panel_id}")
        snapshot = ctx.store.episode_snapshot(episode_id, payload.revision)
        if snapshot is None:
            raise NotFound(f"no saved version {payload.revision} of panel {panel_id}")
        _, older = snapshot
        if (
            older.id != ep.id
            or older.series_id != ep.series_id
            or older.revision != payload.revision
        ):
            raise Conflict("历史版本不属于当前话或版本号不匹配")
        restored = older.panel(panel_id)
        if restored is None:
            raise NotFound(f"no saved version {payload.revision} of panel {panel_id}")
        series = ctx.store.get_series(ep.series_id)
        check_reference_variables(series, older, restored)
        sources = panel_reference_ids(older, restored)
        original_ids = {p.id: p.id for p in older.panels}
        if sources - original_ids.keys() or sources - {p.id for p in ep.panels}:
            raise Conflict("historical panel references a panel that no longer exists")
        remap_panel_references(older, restored, original_ids)
        checkpoints = Checkpoints(ctx, episode_id)
        checkpoints.protect_episode(ep.series_id, f"回退第 {panel.order + 1} 幕前")
        restored.order = panel.order
        ep.panels[ep.panels.index(panel)] = restored
        _restore_selection(ep, older, panel_id)
        _restore_lettering(ep, older, panel_id)
        if sources:
            _check_restored_references(series, ep, restored)
        checkpoints.validate(WorkSnapshot(series=series, episodes=[ep], episode_id=episode_id))
        return ctx.store.save_episode(ep, expected_revision=ep.revision)


@router.delete("/episodes/{episode_id}/panels/{panel_id}", response_model=Episode)
def delete_panel(ctx: Ctx, episode_id: str, panel_id: str) -> Episode:
    """Removes the panel; its takes stay in the episode (orphaned takes are hidden, not lost)."""
    return remove_panels(ctx.store, episode_id, {panel_id})


@router.post("/episodes/{episode_id}/panels/reorder", response_model=Episode)
def reorder_panels(ctx: Ctx, episode_id: str, payload: Reorder) -> Episode:
    def apply(ep: Episode) -> None:
        if sorted(payload.order) != sorted(p.id for p in ep.panels):
            raise ValueError("order must list every panel exactly once")
        preserve_resequenced_references(ctx.store.get_series(ep.series_id), ep, payload.order)
        _sequence(ep, payload.order)

    return ctx.store.update_episode(episode_id, apply, expected_revision=payload.revision)


def _duplicate_panels(
    ctx: Ctx, episode_id: str, panel_ids: list[str], revision: int | None
) -> Episode:
    selected = set(panel_ids)
    if not selected or len(selected) != len(panel_ids):
        raise ValueError("select distinct panels to duplicate")

    def apply(ep: Episode) -> None:
        ordered = ep.ordered_panels()
        ids = [p.id for p in ordered]
        missing = selected.difference(ids)
        if missing:
            raise NotFound(f"panel not found: {min(missing)}")
        sources = [panel for panel in ordered if panel.id in selected]
        copies = [new_id("panel") for _ in sources]
        pos = ids.index(sources[-1].id) + 1
        order = ids[:pos] + copies + ids[pos:]
        preserve_resequenced_references(ctx.store.get_series(ep.series_id), ep, order)
        # Copy after stabilising ordinal references so every draft keeps its original targets.
        ep.panels.extend(
            source.model_copy(deep=True, update={"id": pid, "locked": False})
            for source, pid in zip(sources, copies, strict=True)
        )
        _sequence(ep, order)

    return ctx.store.update_episode(episode_id, apply, expected_revision=revision)


@router.post("/episodes/{episode_id}/panels/{panel_id}/duplicate", response_model=Episode)
def duplicate_panel(
    ctx: Ctx, episode_id: str, panel_id: str, revision: int | None = Query(default=None, ge=0)
) -> Episode:
    return _duplicate_panels(ctx, episode_id, [panel_id], revision)


@router.post("/episodes/{episode_id}/panels/batch-duplicate", response_model=Episode)
def duplicate_panels(ctx: Ctx, episode_id: str, payload: PanelIds) -> Episode:
    """Copy drafts in story order immediately after the last selected panel, in one revision."""
    return _duplicate_panels(ctx, episode_id, payload.panel_ids, payload.revision)


@router.get("/episodes/{episode_id}/panels/{panel_id}/prompt")
def panel_prompt(ctx: Ctx, episode_id: str, panel_id: str, variant_id: str | None = None) -> dict:
    """Compiled prompt in both dialects and ordered reference slots.

    Pending references have an empty asset_id and a panel:<id> owner.
    """
    ep = ctx.store.get_episode(episode_id)
    series = ctx.store.get_series(ep.series_id)
    panel = ep.panel(panel_id)
    if panel is None:
        raise NotFound(f"panel not found: {panel_id}")
    variant = next((v for v in series.variants if v.id == variant_id), None)
    refs, _ = choices(series, ep, panel, variant)
    profile = ctx.render.profile(
        panel.overrides.profile_id or (variant.profile_id if variant else None), series
    )
    channel = None
    if profile.cloud_shape and not profile.cloud_recipe:
        from ..pipeline.cloud_request import freeze_request

        try:
            choice = freeze_request(ctx.render.cloud_backend(profile.cloud_channel), {})
            channel = {k: choice[k] for k in ("kind", "model")}
        except LookupError:
            pass
    preview = prompt_preview(
        series, ep, panel, variant, profile=profile, references=refs, channel=channel
    )
    preview["dialect"] = profile.dialect
    preview["references"] = [ref.to_json() for ref in refs]
    for ref in preview["references"]:
        # Binding placeholders belong to queued tasks, never to the HTTP asset endpoint.
        if ref["asset_id"].startswith(PREFIX):
            ref.update(asset_id="", reason="等待参考幕采用图片")
    return preview


# ------------------------------------------------------------------- takes
def _set_status(ctx, episode_id: str, take_id: str, status_: TakeStatus) -> Episode:
    def apply(ep: Episode) -> None:
        take = ep.take(take_id)
        if take is None:
            raise NotFound(f"take not found: {take_id}")
        if status_ == TakeStatus.adopted:
            for t in ep.takes:
                same = t.panel_id == take.panel_id and t.variant_id == take.variant_id
                if same and t.status == TakeStatus.adopted:
                    t.status = TakeStatus.candidate
            take.parameter_snapshot = {**take.parameter_snapshot, "adopted_by": "user"}
        take.status = status_

    episode = ctx.store.update_episode(episode_id, apply)
    ctx.hooks.action(
        "take.status", {"episode_id": episode_id, "take_id": take_id, "status": status_.value}
    )
    return episode


@router.post("/episodes/{episode_id}/takes/{take_id}/adopt", response_model=Episode)
def adopt_take(ctx: Ctx, episode_id: str, take_id: str) -> Episode:
    return _set_status(ctx, episode_id, take_id, TakeStatus.adopted)


@router.post("/episodes/{episode_id}/takes/{take_id}/reject", response_model=Episode)
def reject_take(ctx: Ctx, episode_id: str, take_id: str) -> Episode:
    return _set_status(ctx, episode_id, take_id, TakeStatus.rejected)


@router.post("/episodes/{episode_id}/takes/{take_id}/restore", response_model=Episode)
def restore_take(ctx: Ctx, episode_id: str, take_id: str) -> Episode:
    return _set_status(ctx, episode_id, take_id, TakeStatus.candidate)
