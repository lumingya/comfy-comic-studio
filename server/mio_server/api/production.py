"""Rendering, editing, QA, the strip canvas, exports and the script assistant."""

from __future__ import annotations

import json
from collections import Counter
from typing import Any, Literal

from fastapi import Query, Response
from pydantic import BaseModel, Field, field_validator

from ..models import Strip
from ..pipeline import assistant as A
from ..pipeline import episode_strip as ES
from ..pipeline import export as X
from ..pipeline import strip as SP
from ..pipeline.render_history import latest_cancellations
from ..storage import NotFound
from .deps import Ctx
from .library import ASSET_RESPONSES, EXPORT_RESPONSES, binary_responses
from .operations import Router as APIRouter

router = APIRouter(tags=["production"])


class RenderRequest(BaseModel):
    panel_ids: list[str] | None = None
    expected_blank_ids: list[str] | None = Field(
        default=None,
        min_length=1,
        description="Base panels expected to still be empty, a distinct subset of panel_ids. "
        "A stale selection rejects the entire request before submission. If another job "
        "takes over later, that panel is skipped before dispatch.",
    )
    profile_id: str | None = None
    candidates: int | None = Field(default=None, ge=1, le=16)
    variant_ids: list[str | None] | None = None
    idempotency_key: str | None = None
    qa: bool = False
    confirm_uncertain: bool = Field(
        default=False,
        strict=True,
        description="Confirm a new generation after a previous request for these panels "
        "was canceled after send. Check provider history first, then include review_version.",
    )
    review_version: str | None = Field(
        default=None,
        description="Version from the canceled_after_send response. Repeat the same request "
        "and idempotency key with confirm_uncertain=true and this version after review.",
    )
    adopt_first: bool = Field(
        default=False,
        description="Adopt the first image of each panel that has no adopted image yet "
        "(the queue's one-click flow: images go straight into the album).",
    )
    adopt_replace: bool = Field(
        default=False,
        description="Adopt the first new image of each panel even if the panel already has one "
        "(the queue's 单幕重跑: the rerun replaces the album image; the old one stays a candidate).",
    )


class MissingRenderRequest(BaseModel, extra="forbid"):
    series_id: str = Field(min_length=1)
    panel_ids: list[str] = Field(min_length=1, max_length=512)
    idempotency_key: str = Field(min_length=1, max_length=256, pattern=r"\S")
    candidates: int | None = Field(
        default=1, ge=1, le=16, description="Set null to use the saved candidate count per panel."
    )

    @field_validator("panel_ids")
    @classmethod
    def distinct_panels(cls, ids: list[str]) -> list[str]:
        if any(not pid.strip() for pid in ids) or len(set(ids)) != len(ids):
            raise ValueError("分幕 ID 不能为空或重复")
        return ids


class MissingRenderReceipt(BaseModel):
    job_id: str | None
    panel_ids: list[str]


class RenderReceiptRequest(BaseModel, extra="forbid"):
    # Match /render verbatim. Only the empty key is not persisted by the engine.
    idempotency_key: str = Field(min_length=1)
    operation: Literal["render", "render-missing"] = "render"


class RenderReceipt(BaseModel):
    job_id: str | None


class FinalizeRequest(BaseModel):
    take_ids: list[str] | None = None
    profile_id: str | None = None
    idempotency_key: str | None = None


class EditRequest(BaseModel):
    take_id: str
    kind: Literal["inpaint", "outpaint", "edit"]
    params: dict[str, Any] = Field(default_factory=dict)
    profile_id: str | None = None
    idempotency_key: str | None = None


class QARequest(BaseModel):
    take_ids: list[str] | None = None
    votes: int | None = Field(default=None, ge=1, le=7)
    auto_adopt: bool | None = None
    idempotency_key: str | None = None


class LayoutRequest(BaseModel):
    layout_id: str = "strip.default"
    relayout_lettering: bool = True
    variant_id: str | None = None


class ProposeRequest(BaseModel):
    instruction: str


class ApplyRequest(BaseModel):
    ops: list[dict[str, Any]]
    accepted: list[str]
    base_revision: int


class ProductionError(BaseModel):
    kind: str
    message: str


class ProductionItem(BaseModel):
    idx: int
    epoch: int = 0
    save_pending: bool = False
    panel_id: str
    state: Literal["pending", "running", "complete", "failed", "uncertain", "canceled", "skipped"]
    error: ProductionError | None
    retry_after: float | None = None
    waiting_for: list[str] = Field(default_factory=list)


class ProductionJob(BaseModel):
    id: str
    owner: str
    state: Literal["queued", "running", "paused", "completed", "failed", "canceled", "blocked"]
    paused: bool
    error: str | None
    items: list[ProductionItem]


class ProductionPanel(BaseModel):
    id: str
    order: int
    locked: bool
    description: str
    prompt: str
    tries: int
    asset_id: str | None
    has_candidate: bool


class ProductionEpisode(BaseModel):
    id: str
    series_id: str
    title: str
    order: int
    panels: list[ProductionPanel]
    jobs: list[ProductionJob]


def _production_jobs(
    ctx: Ctx, owners: list[str]
) -> tuple[dict[str, list[ProductionJob]], dict[tuple[str, int], set[str]]]:
    """Read render ownership as one snapshot, without loading any workflow or image data."""
    with ctx.engine.lock:
        rows = ctx.engine.db.execute(
            """SELECT j.id, j.owner, j.state AS job_state, j.paused, j.error, NULL AS variant,
                      i.idx, i.epoch, i.state, i.sent, i.depends_on, i.retry_after,
                      i.state = 'failed' AND j.canceled = 0 AND EXISTS (
                          SELECT 1 FROM job_deliveries d WHERE d.job_id = j.id
                            AND d.idx = i.idx AND d.attempt = i.attempts AND d.state = 'pending'
                      ) AS save_pending,
                      json_extract(i.input_json, '$.meta.panel_id') AS panel_id,
                      json_extract(i.error_json, '$.kind') AS kind,
                      json_extract(i.error_json, '$.message') AS message
               FROM jobs j JOIN job_items i ON i.job_id = j.id
               WHERE j.owner IN (SELECT value FROM json_each(?))
                 AND j.kind IN ('comfy.render', 'cloud.render')
                 AND json_extract(i.input_json, '$.meta.panel_id') IS NOT NULL
                 AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
                 AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft')
                     IN ('draft', 'shape')
                 AND coalesce(json_extract(i.input_json, '$.meta.variant_id'), '') = ''
               ORDER BY j.owner, i.updated DESC, j.created DESC, j.id, i.idx""",
            (json.dumps(owners),),
        ).fetchall()
    result: dict[str, list[ProductionJob]] = {}
    latest = {
        (owner, panel): row["id"] for (owner, panel, _), row in latest_cancellations(rows).items()
    }
    # An unsent cancellation or skip cannot clear a rejection. Keep failed siblings
    # of the latest attempt even when another candidate completed more recently.
    # A later dependency skip still matters if the previous attempt succeeded.
    attempts = {}
    unfinished = {}
    for row in rows:
        # Edges refer to job-local item indexes, even for multiple candidates of one panel.
        if row["state"] != "complete":
            unfinished[row["id"], row["idx"]] = row["panel_id"]
        if row["state"] in ("canceled", "skipped"):
            continue
        key = row["owner"], row["panel_id"]
        if attempts.setdefault(key, row["id"]) == row["id"] and row["state"] == "failed":
            latest.setdefault(key, row["id"])
    jobs: dict[str, ProductionJob] = {}
    dependencies = {}
    for row in rows:
        owner, panel, job_id = row["owner"], row["panel_id"], row["id"]
        current = latest.setdefault((owner, panel), job_id) == job_id
        # Retrying a job does not change its creation time. Compare item updates,
        # so retrying one panel cannot revive old failures on the rest of that job.
        active = row["state"] in ("pending", "running", "uncertain")
        if not current and not active and not row["save_pending"]:
            continue
        if row["kind"] == "dependency_blocked":
            dependencies[job_id, row["idx"]] = json.loads(row["depends_on"])
        if job_id not in jobs:
            jobs[job_id] = ProductionJob(
                id=job_id,
                owner=owner,
                state=row["job_state"],
                paused=bool(row["paused"]),
                error=row["error"],
                items=[],
            )
            result.setdefault(owner, []).append(jobs[job_id])
        canceled_after_send = row["state"] == "canceled" and bool(row["sent"])
        if (
            active
            or row["state"] == "failed"
            or canceled_after_send
            or (row["kind"] == "dependency_blocked" and row["job_state"] != "canceled")
        ):
            pending = row["state"] == "pending"
            waiting_for = {}
            if pending and row["depends_on"] != "[]":
                for idx in json.loads(row["depends_on"]):
                    if type(idx) is int and (parent := unfinished.get((job_id, idx))):
                        waiting_for[parent] = None
            jobs[job_id].items.append(
                ProductionItem(
                    idx=row["idx"],
                    epoch=row["epoch"],
                    save_pending=bool(row["save_pending"]),
                    panel_id=panel,
                    state=row["state"],
                    retry_after=row["retry_after"] if pending else None,
                    waiting_for=list(waiting_for),
                    error=ProductionError(
                        kind=(
                            "canceled_after_send"
                            if canceled_after_send
                            else row["kind"] or row["state"]
                        ),
                        message=row["message"] or "",
                    )
                    if canceled_after_send or row["kind"] or row["message"]
                    else None,
                )
            )
    for job in jobs.values():
        job.items.sort(key=lambda item: item.idx)
        # A mixed job can still be generating only variants or edits after the
        # base panels are finished. Do not offer to pause it from the base card.
        if job.state in ("queued", "running", "paused", "blocked") and not any(
            item.state in ("pending", "running", "uncertain") for item in job.items
        ):
            job.state = "failed" if any(i.state == "failed" for i in job.items) else "completed"
            job.paused = False
    # A successful redraw of a prerequisite lives in a different job. The old
    # job's skipped child can no longer be revived by retrying that redraw.
    # Keep parent identities even when the newer attempt hid the old failure.
    origins = {}
    if dependencies:
        panel_ids = {(r["id"], r["idx"]): r["panel_id"] for r in rows}
        for key, parents in dependencies.items():
            origins[key] = {panel_ids.get((key[0], idx), "") for idx in parents}
    return result, origins


def _mark_recoverable(
    jobs: list[ProductionJob],
    origins: dict[tuple[str, int], set[str]],
    adopted: dict[str, str],
) -> None:
    """Allow a fresh submission from current images, never replay an old paid job."""
    occupied = {
        item.panel_id
        for job in jobs
        for item in job.items
        if item.state in ("pending", "running", "uncertain") or item.save_pending
    }
    available = adopted.keys() - occupied
    for job in jobs:
        for item in job.items:
            parents = origins.get((job.id, item.idx))
            if parents and parents <= available:
                item.error = ProductionError(
                    kind="dependency_ready", message="前置分幕已采用，可以从当前画面继续生成。"
                )


@router.get("/workshop/production")
def workshop_production(
    ctx: Ctx, series_ids: list[str] = Query(min_length=1, max_length=100)
) -> list[ProductionEpisode]:
    """Per-episode draft progress. Page by groups of up to 100 selected album IDs."""
    owners = ctx.store._rows(
        """SELECT e.id FROM episodes e JOIN series s ON s.id = e.series_id
           WHERE s.id IN (SELECT value FROM json_each(?))
             AND e.deleted_at IS NULL AND s.deleted_at IS NULL
             AND json_extract(s.payload_json, '$.kind') = 'album'""",
        (json.dumps(series_ids),),
    )
    if not owners:
        return []
    ids = [row["id"] for row in owners]
    jobs, origins = _production_jobs(ctx, ids)
    # Read adopted images last: if an item has just completed, its delivered
    # image must not look like a missing panel that can be submitted again.
    episodes = ctx.store._rows(
        """SELECT e.id, e.series_id, e.title, e.episode_order, e.payload_json
           FROM episodes e JOIN series s ON s.id = e.series_id
           WHERE e.id IN (SELECT value FROM json_each(?))
             AND e.deleted_at IS NULL AND s.deleted_at IS NULL
           ORDER BY e.series_id, e.episode_order, e.id""",
        (json.dumps(ids),),
    )
    summaries = []
    for row in episodes:
        document = json.loads(row["payload_json"])
        tries: Counter[str] = Counter()
        adopted = {}
        candidates = set()
        for take in document.get("takes", []):
            if take.get("variant_id"):
                continue
            tries[take["panel_id"]] += 1
            if take.get("status") == "adopted":
                adopted[take["panel_id"]] = take["asset_id"]
            elif take.get("status") == "candidate":
                candidates.add(take["panel_id"])
        panels = []
        for panel in document.get("panels", []):
            pid = panel["id"]
            prompt = panel.get("overrides", {}).get("raw_prompt")
            panels.append(
                ProductionPanel(
                    id=pid,
                    order=panel["order"],
                    locked=panel.get("locked", False),
                    description=panel.get("description", "")[:160],
                    prompt=(prompt if prompt is not None else ", ".join(panel.get("tags", [])))[
                        :80
                    ],
                    tries=tries[pid],
                    asset_id=adopted.get(pid),
                    has_candidate=pid in candidates,
                )
            )
        episode_jobs = jobs.get(row["id"], [])
        if origins:
            _mark_recoverable(episode_jobs, origins, adopted)
        summaries.append(
            ProductionEpisode(
                id=row["id"],
                series_id=row["series_id"],
                title=row["title"],
                order=row["episode_order"],
                panels=panels,
                jobs=episode_jobs,
            )
        )
    return summaries


# ------------------------------------------------------------------ render
@router.get("/episodes/{episode_id}/render-status")
def render_status(ctx: Ctx, episode_id: str) -> list[ProductionJob]:
    """Base panel requests in progress or needing attention, without workflow or image data."""
    jobs, _ = _production_jobs(ctx, [episode_id])
    return [job for job in jobs.get(episode_id, []) if job.items]


@router.post("/episodes/{episode_id}/render-receipt")
def render_receipt(ctx: Ctx, episode_id: str, body: RenderReceiptRequest) -> RenderReceipt:
    """Look up an existing render without dispatch. A null ID means no matching job was found."""
    missing = body.operation == "render-missing"
    key = f"missing:{body.idempotency_key}" if missing else body.idempotency_key
    # Wait for in-progress planning to commit. A lookup can still precede an in-flight
    # HTTP request or follow deletion, so a miss must never trigger a submission.
    with ctx.engine.hold_operation(), ctx.engine.lock:
        row = ctx.engine.db.execute(
            """SELECT id FROM jobs
               WHERE idempotency_key = ? AND owner = ? AND kind IN ('comfy.render', 'cloud.render')
                 AND json_extract(snapshot_json, '$.render_request.episode_id') = owner
                 AND json_type(snapshot_json, '$.render_request.only_missing') = ?""",
            (key, episode_id, "true" if missing else "false"),
        ).fetchone()
    return RenderReceipt(job_id=row["id"] if row else None)


@router.post("/episodes/{episode_id}/render")
def render(ctx: Ctx, episode_id: str, body: RenderRequest) -> dict:
    return ctx.render.render(
        episode_id,
        body.panel_ids,
        body.profile_id,
        body.candidates,
        body.variant_ids,
        idempotency_key=body.idempotency_key,
        qa=body.qa,
        confirm_uncertain=body.confirm_uncertain,
        review_version=body.review_version,
        expected_blank_ids=body.expected_blank_ids,
        adopt_first=body.adopt_first,
        adopt_replace=body.adopt_replace,
    )


@router.post("/episodes/{episode_id}/render-missing")
def render_missing_panels(
    ctx: Ctx, episode_id: str, body: MissingRenderRequest
) -> MissingRenderReceipt:
    """Fill selected empty base panels once, returning only the panels actually queued."""
    job = ctx.queue.render_missing(
        body.series_id, episode_id, body.panel_ids, body.idempotency_key, candidates=body.candidates
    )
    if job is None:
        return MissingRenderReceipt(job_id=None, panel_ids=[])
    # A cloud draft and its local refinement describe the same panel.
    ids = dict.fromkeys(item["input"]["meta"]["panel_id"] for item in job["items"])
    return MissingRenderReceipt(job_id=job["id"], panel_ids=list(ids))


@router.post("/episodes/{episode_id}/finalize")
def finalize(ctx: Ctx, episode_id: str, body: FinalizeRequest) -> dict:
    return ctx.render.finalize(
        episode_id, body.take_ids, body.profile_id, idempotency_key=body.idempotency_key
    )


@router.post("/episodes/{episode_id}/edit")
def edit(ctx: Ctx, episode_id: str, body: EditRequest) -> dict:
    return ctx.render.edit(
        episode_id,
        body.take_id,
        body.kind,
        body.params,
        body.profile_id,
        idempotency_key=body.idempotency_key,
    )


@router.post("/episodes/{episode_id}/qa")
def qa(ctx: Ctx, episode_id: str, body: QARequest) -> dict:
    cfg = ctx.settings().qa
    return ctx.qa.submit(
        episode_id,
        body.take_ids,
        votes=body.votes or cfg.votes,
        faces=cfg.faces,
        auto_adopt=cfg.auto_adopt if body.auto_adopt is None else body.auto_adopt,
        idempotency_key=body.idempotency_key,
    )


# ------------------------------------------------------------------- strip
_adopted_images = ES.adopted_images
_render_strip = ES.render_episode_strip


@router.post("/episodes/{episode_id}/strip/layout", response_model=Strip)
def layout_strip(
    ctx: Ctx, episode_id: str, body: LayoutRequest, base_revision: int | None = Query(None, ge=0)
) -> Strip:
    ep = ctx.store.get_episode(episode_id)
    series = ctx.store.get_series(ep.series_id)
    from ..pipeline.story import variant_series

    series = variant_series(series, body.variant_id)
    images, faces = _adopted_images(ctx, ep, body.variant_id)
    if not images:
        raise ValueError("还没有采用任何一格的图片")
    scaled = {}
    try:
        rendering = SP.for_layout(ep, body.variant_id)
        strip, scaled = ctx.registry.invoke(
            "layout",
            body.layout_id,
            series,
            rendering,
            images,
            faces,
            relayout_lettering=body.relayout_lettering,
        )
        strip = Strip.model_validate(strip)
        if body.relayout_lettering:
            layers = ctx.hooks.filter("strip.lettering", strip.lettering, series=series, episode=ep)
            if isinstance(layers, list):
                strip.lettering = layers
        from ..pipeline.lettering_text import resolve_lettering

        resolve_lettering(series, ep, strip, body.variant_id, preserve_hidden=True)
        ctx.store.update_episode(
            episode_id, lambda e: setattr(e, "strip", strip), expected_revision=base_revision
        )
        return strip
    finally:
        owned = {id(image): image for image in (*images.values(), *scaled.values())}
        for image in owned.values():
            image.close()


@router.put("/episodes/{episode_id}/strip", response_model=Strip)
def save_strip(
    ctx: Ctx, episode_id: str, strip: Strip, base_revision: int | None = Query(None, ge=0)
) -> Strip:
    """Save canvas geometry and text edits.

    Editing a preview while retaining its sources takes manual ownership of the text.
    Without base_revision, an unchanged preview retains the persisted sources so replaying
    the same PUT cannot restore stale provenance. Source-only edits require base_revision.
    """
    strip = strip.model_copy(deep=True)

    def update(ep):
        known = {p.id for p in ep.panels}
        unknown = (set(strip.panel_boxes) | set(strip.crops)) - known
        if unknown:
            raise ValueError(f"未知的格：{', '.join(sorted(unknown))}")
        saved = {layer.id: layer for layer in ep.strip.lettering}
        for layer in strip.lettering:
            previous = saved.get(layer.id)
            if previous is None:
                continue
            if layer.text == previous.text and base_revision is None:
                layer.source_text = previous.source_text
                layer.source_location_id = previous.source_location_id
            elif (
                layer.text != previous.text
                and layer.source_text == previous.source_text
                and layer.source_location_id == previous.source_location_id
            ):
                layer.source_text = None
                layer.source_location_id = None
        strip.height = SP.content_height(strip)
        ep.strip = strip

    ctx.store.update_episode(episode_id, update, expected_revision=base_revision)
    return strip


@router.get(
    "/episodes/{episode_id}/strip.png",
    response_class=Response,
    responses=binary_responses("image/png"),
)
def strip_png(
    ctx: Ctx,
    episode_id: str,
    variant_id: str | None = None,
    width: int = Query(default=0, ge=0, le=4000),
) -> Response:
    return ctx.exports.response(
        "strip",
        {"episode_id": episode_id, "fmt": "long", "variant_id": variant_id, "preview_width": width},
    )


@router.get(
    "/episodes/{episode_id}/export",
    response_class=Response,
    responses=EXPORT_RESPONSES,
)
def export(
    ctx: Ctx,
    episode_id: str,
    fmt: str = "slices",
    preset: str = "webtoon",
    variant_id: str | None = None,
    quality: int | None = Query(
        default=None, ge=0, le=100, description="0 = lossless PNG; else JPEG / WebP quality"
    ),
) -> Response:
    return ctx.exports.response(
        "strip",
        {
            "episode_id": episode_id,
            "fmt": fmt,
            "preset": preset,
            "variant_id": variant_id,
            "quality": quality,
        },
    )


@router.get("/export/formats")
def export_formats(ctx: Ctx) -> list[dict]:
    return [
        {"id": c.id, "title": c.title, "interface": c.meta.get("interface"), "source": c.source}
        for c in ctx.registry.all("exporter")
    ]


@router.get("/episodes/{episode_id}/slices")
def slice_plan(
    ctx: Ctx, episode_id: str, preset: str = "webtoon", variant_id: str | None = None
) -> dict:
    """Where a platform preset would cut the strip — drives the slice preview in the reader."""
    from ..pipeline.file_export import plan_slices
    from ..pipeline.regions import prepare_snapshot

    p = X.preset(ctx.registry.get("slice_preset", preset))
    ep = ctx.store.get_episode(episode_id)
    series = ctx.store.get_series(ep.series_id)
    with prepare_snapshot(ctx, series, ep, variant_id) as snapshot:
        width, height, ranges = plan_slices(snapshot.strip, p)
        return {
            "preset": p.id,
            "width": width,
            "height": height,
            "heights": [b - a for a, b in ranges],
            "format": p.fmt,
            "quality": p.quality,
        }


@router.get("/export/presets")
def export_presets(ctx: Ctx) -> list[dict]:
    return [
        {
            "id": p.id,
            "label": p.label,
            "width": p.width,
            "max_height": p.max_height,
            "format": p.fmt,
            "quality": p.quality,
        }
        for p in (c.value for c in ctx.registry.all("slice_preset"))
    ]


# --------------------------------------------------------------- assistant
@router.post("/episodes/{episode_id}/assistant/propose")
def propose(ctx: Ctx, episode_id: str, body: ProposeRequest) -> dict:
    ep = ctx.store.get_episode(episode_id)
    series = ctx.store.get_series(ep.series_id)
    return A.propose(series, ep, body.instruction, ctx.llm_factory())


@router.post("/episodes/{episode_id}/assistant/apply")
def apply(ctx: Ctx, episode_id: str, body: ApplyRequest) -> dict:
    return A.apply(ctx.store, episode_id, body.ops, body.accepted, body.base_revision)


@router.get(
    "/episodes/{episode_id}/takes/{take_id}/image",
    response_class=Response,
    responses=ASSET_RESPONSES,
)
def take_image(ctx: Ctx, episode_id: str, take_id: str) -> Response:
    take = ctx.store.get_episode(episode_id).take(take_id)
    if take is None:
        raise NotFound(f"take not found: {take_id}")
    asset = ctx.store.get_asset(take.asset_id)
    return Response(
        ctx.assets.read(asset.id),
        media_type=asset.mime,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )
