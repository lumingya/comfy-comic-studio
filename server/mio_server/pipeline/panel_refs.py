"""Freeze same-episode image references and bind their image inputs once, before sending."""

from __future__ import annotations

import copy
import re

from ..comfy.compile import asset_value
from ..jobs import ExecError
from ..models import Episode
from ..storage import NotFound
from . import variables as V
from .refs import RefChoice, select_references
from .render_history import (
    cancellation_identity,
    cancellation_sources,
    failed_draft_ids,
    pending_draft_deliveries,
)
from .story import apply_variant

PREFIX = "__panel_ref:"
DIRECTIVE = re.compile(r"refer_image\s*\(([^()]*)\)")
DIRECTIVE_START = re.compile(r"refer_image\s*\\?\(")


def panel_placeholder(panel_id: str) -> str:
    return f"{PREFIX}{panel_id}__"


def target_id(episode: Episode, token: str) -> str:
    token = token.strip()
    if len(token) >= 2 and token[0] == token[-1] and token[0] in "\"'":
        token = token[1:-1]
    if re.fullmatch(r"[0-9]+", token):
        number = int(token)
        panels = episode.ordered_panels()
        if 1 <= number <= len(panels):
            return panels[number - 1].id
    elif episode.panel(token) is not None:
        return token
    raise ValueError(f"跨幕参考不存在：refer_image({token})，请使用本话幕序或分幕 ID")


def references_in(text: str, episode: Episode) -> list[str]:
    found = [target_id(episode, match[1]) for match in DIRECTIVE.finditer(text)]
    if re.search(r"refer_image\s*\(", DIRECTIVE.sub("", text)):
        raise ValueError("跨幕参考格式不完整，请使用 refer_image(幕序或分幕ID)")
    return list(dict.fromkeys(found))


def authored_texts(series, episode, panel, variant, *, active_only=False):
    """Draft edits must track all three fields in order. Rendering uses the active ones."""
    bible = apply_variant(series.bible, variant)
    table = V.table(series, panel, bible, variant.style_id if variant else None, variant)
    authored = (panel.description, panel.overrides.raw_prompt, panel.overrides.append_prompt)
    if active_only and panel.overrides.raw_prompt is not None:
        authored = (panel.overrides.raw_prompt,)
    return [V.expand(value, table) if value else value for value in authored]


def choices(series, episode, panel, variant=None, *, selected=None):
    """Preserve manual/automatic reference order; append directive references in text order."""
    refs = select_references(
        apply_variant(series.bible, variant), panel, style_id=variant.style_id if variant else None
    )
    sources = []
    for ref in refs:
        if ref.owner.startswith("panel:"):
            sources.append(ref.owner[6:])
    for text in authored_texts(series, episode, panel, variant, active_only=True):
        for source in references_in(text or "", episode):
            if source not in sources:
                refs.append(
                    RefChoice(
                        len(refs) + 1,
                        panel_placeholder(source),
                        "reference",
                        f"panel:{source}",
                        "前幕参考",
                    )
                )
                sources.append(source)
    # reference_mode=off does not turn a written function into a literal image-model prompt.
    # An explicit directive still carries the same dependency and reference semantics.
    dependencies = []
    for ref in refs:
        if not ref.owner.startswith("panel:"):
            continue
        source = ref.owner[6:]
        if source == panel.id:
            number = next(i for i, p in enumerate(episode.ordered_panels(), 1) if p.id == source)
            raise ValueError(f"第 {number} 幕不能引用自身")
        if episode.panel(source) is None:
            raise ValueError(f"跨幕参考分幕不存在：{source}")
        adopted = episode.adopted(source, variant.id if variant else None)
        if adopted is not None:
            ref.asset_id = adopted.asset_id
            ref.reason = "提交时已采用的前幕图片（冻结）"
        else:
            if selected is not None and source not in selected:
                raise ValueError(
                    f"参考幕 {source} 不在本次出图范围且尚无已采用图片，请先生成并采用该幕"
                )
            ref.asset_id = panel_placeholder(source)
            dependencies.append(source)
    return refs, tuple(dict.fromkeys(dependencies))


def validate_graph(edges: dict[str, tuple[str, ...]]) -> None:
    # Iterative Kahn traversal supports long episodes without hitting Python's recursion limit.
    waiting = {key: set(value) & edges.keys() for key, value in edges.items()}
    children = {key: [] for key in edges}
    for child, parents in waiting.items():
        for parent in parents:
            children[parent].append(child)
    ready = [key for key, parents in waiting.items() if not parents]
    visited = 0
    while ready:
        parent = ready.pop()
        visited += 1
        for child in children[parent]:
            waiting[child].remove(parent)
            if not waiting[child]:
                ready.append(child)
    if visited != len(waiting):
        raise ValueError("跨幕参考存在循环依赖，请删除成环的 refer_image 或 panel_id 引用")


def rewrite_prompt(text, episode, refs):
    slots = {ref.owner[6:]: ref.slot for ref in refs if ref.owner.startswith("panel:")}

    def replace(match):
        source = target_id(episode, match[1])
        if source not in slots:
            raise ValueError(f"跨幕参考 {source} 未分配参考图槽位，请检查分幕参考配置后重新提交")
        return f"参考图{slots[source]}"

    return DIRECTIVE.sub(replace, text)


def connect_items(specs, dependencies, episode, *, approved=None):
    """Freeze existing takes and group alternative final outputs for one reference."""
    existing = {}
    for take in episode.takes:
        if take.status != "rejected":
            existing.setdefault((take.variant_id, take.panel_id), []).append(take.id)
    locked = {p.id for p in episode.panels if p.locked}
    outputs = {}
    for idx, spec in enumerate(specs):
        meta = spec.input.get("meta", {})
        key = (meta.get("variant_id"), meta.get("panel_id"))
        spec.input["_draft_guard"] = {
            "existing": existing.get(key, []),
            "locked": key[1] in locked,
        }
        if approved and (source := approved.get((key[1], key[0]))):
            spec.input["_draft_guard"]["approved_cancellation"] = cancellation_identity(source)
        if not spec.input.get("refinement_item"):
            outputs.setdefault(key, []).append(idx)
    alternatives = {}
    for spec in specs:
        meta = spec.input.get("meta", {})
        key = (meta.get("variant_id"), meta.get("panel_id"))
        if spec.input.get("mode") != "refine":
            sources = [outputs[key[0], source] for source in dependencies.get(key, ())]
            spec.depends_on = tuple(indices[0] for indices in sources)
            for indices in sources:
                if len(indices) > 1:
                    alternatives[str(indices[0])] = indices
    return alternatives


def check_before_dispatch(store, ctx):
    """A revived or queued draft must not pay again for an independently filled panel."""
    guard = ctx.input.get("_draft_guard")
    if ctx.kind not in ("comfy.render", "cloud.render") or guard is None:
        return None
    meta = ctx.input["meta"]
    episode_id, panel_id = meta["episode_id"], meta["panel_id"]
    variant_id = meta.get("variant_id")
    request = ctx.snapshot.get("render_request") or {}
    conditional = bool(
        request.get("only_missing") or panel_id in (request.get("expected_blank_ids") or ())
    )
    # The editor offers "generate more" while an earlier submission is running.
    # Keep both explicit single-panel requests, but never duplicate an unknown outcome.
    explicit = ctx.attempt == 1 and request.get("panel_ids") == [panel_id] and not conditional
    with ctx.engine.lock:
        # Another job may have failed to save after this one was queued or paused.
        # Siblings of this request are separate candidates explicitly requested together.
        retained = pending_draft_deliveries(
            ctx.engine, episode_id, panel_id=panel_id, exclude_job_id=ctx.job_id
        ).get((panel_id, variant_id))
        if retained:
            return {
                "kind": "panel_occupied",
                "message": "此幕已有结果等待保存，已跳过。请先到原任务恢复结果。",
                "review_job_id": retained["id"],
                "review_index": retained["idx"],
            }
        # A queued item can outlive another request sent and canceled after planning.
        # Its newly updated 'running' timestamp must not hide the canceled request.
        source = cancellation_sources(ctx.engine, episode_id, panel_id=panel_id).get(
            (panel_id, variant_id)
        )
        if (
            source
            and source["id"] != ctx.job_id
            and guard.get("approved_cancellation") != cancellation_identity(source)
        ):
            return {
                "kind": "panel_occupied",
                "message": "此幕有请求发出后被取消，已跳过。请先核对上游记录。",
                "review_job_id": source["id"],
                "review_index": source["idx"],
            }
        # A later request can already own this panel before it has delivered a take.
        occupied = ctx.engine.db.execute(
            """SELECT j.id, i.idx, i.state FROM jobs j JOIN job_items i ON i.job_id = j.id
               WHERE j.owner = ? AND j.id != ? AND j.kind IN ('comfy.render', 'cloud.render')
                 AND (i.state = 'uncertain' OR (NOT ? AND i.state IN ('pending', 'running') AND
                      (? OR j.created > (SELECT created FROM jobs WHERE id = ?))))
                 AND json_extract(i.input_json, '$.meta.panel_id') = ?
                 AND json_extract(i.input_json, '$.meta.variant_id') IS ?
                 AND json_extract(i.input_json, '$.meta.edit') IS NULL
               ORDER BY i.state = 'uncertain' DESC, j.created DESC, i.idx LIMIT 1""",
            (episode_id, ctx.job_id, explicit, conditional, ctx.job_id, panel_id, variant_id),
        ).fetchone()
        if (
            conditional
            and not occupied
            and panel_id
            in failed_draft_ids(
                ctx.engine, episode_id, panel_id=panel_id, exclude_job_id=ctx.job_id
            )
        ):
            return {
                "kind": "panel_occupied",
                "message": "此幕在另一任务中生成失败，已跳过。请先核对失败原因。",
            }
    if occupied:
        return {
            "kind": "panel_occupied",
            "message": (
                "此幕有待核对的结果，已跳过。"
                if occupied["state"] == "uncertain"
                else "此幕已在另一任务中排队或生成，已跳过。"
            ),
            "review_job_id": occupied["id"],
            "review_index": occupied["idx"],
        }
    try:
        episode = store.get_episode(episode_id)
    except NotFound:
        return {"kind": "panel_missing", "message": "此话已删除，已跳过。"}
    panel = episode.panel(panel_id)
    if panel is None:
        return {"kind": "panel_missing", "message": "此幕已删除，已跳过。"}
    if panel.locked and not (guard["locked"] and explicit):
        return {"kind": "panel_locked", "message": "此幕已锁定，已跳过。"}
    if not explicit and any(
        take.panel_id == panel_id
        and take.variant_id == variant_id
        and take.job_id != ctx.job_id
        and (conditional or take.id not in guard["existing"])
        and take.status != "rejected"
        for take in episode.takes
    ):
        return {"kind": "panel_filled", "message": "此幕已有其他任务的图片，已跳过。"}
    return None


def bind_sources(store, ctx):
    """Read only adopted assets/parent identities, never mutable panel text or workflows."""
    frozen = copy.deepcopy(ctx.input)
    if frozen.get("_panel_refs_bound"):
        return frozen
    meta = frozen.get("meta") or {}
    refs = meta.get("refs") or []
    deferred = [ref for ref in refs if ref.get("asset_id", "").startswith(PREFIX)]
    shape = frozen.get("shape_item")
    if not deferred and shape is None:
        return frozen
    try:
        episode = store.get_episode(meta["episode_id"])
    except (LookupError, FileNotFoundError, NotFound) as exc:
        raise ExecError(
            "引用话已删除，请恢复画册后重试", kind="panel_reference_missing", sent=False
        ) from exc
    replacements = {}
    if shape is not None:
        predecessor = ctx.engine.get(ctx.job_id)["items"][shape]
        shape_result = predecessor.get("result") or {}
        images = shape_result.get("images") or []
        if predecessor["state"] != "complete" or not images:
            raise ExecError(
                "云端定形结果尚未保存，无法执行本地精修", kind="panel_reference_missing", sent=False
            )
        asset_id = images[0]["asset_id"]
        replacements["__cloud_source__"] = asset_id
        # The shape's concrete references are provenance for refinement. A manual
        # selection made since shape submission must not rewrite that history.
        shape_refs = {
            ref["owner"]: ref["asset_id"]
            for ref in (shape_result.get("meta") or {}).get("refs", [])
        }
        for ref in deferred:
            if ref["owner"] in shape_refs:
                replacements[ref["asset_id"]] = shape_refs[ref["owner"]]
        parent = next(
            (
                t
                for t in episode.takes
                if t.job_id == ctx.job_id
                and t.asset_id == asset_id
                and t.panel_id == meta["panel_id"]
                and t.variant_id == meta.get("variant_id")
                and t.parameter_snapshot.get("candidate") == meta.get("candidate")
            ),
            None,
        )
        if parent is None:
            raise ExecError(
                "云端定形候选已删除，请恢复候选后重试精修",
                kind="panel_reference_missing",
                sent=False,
            )
        meta["parent_take_id"] = parent.id

    for ref in deferred:
        if ref["asset_id"] in replacements:
            continue
        source = ref["owner"][6:]
        take = episode.adopted(source, meta.get("variant_id"))
        if episode.panel(source) is None or take is None:
            raise ExecError(
                f"参考幕 {source} 已删除或尚无已采用图片；恢复分幕或修复前置项后重试",
                kind="panel_reference_missing",
                sent=False,
            )
        replacements[ref["asset_id"]] = take.asset_id

    # Replace only documented asset pointer/metadata positions, not arbitrary user strings.
    for stage in frozen.get("stages", []):
        stage["uploads"] = {
            key: replacements.get(value, value) for key, value in stage["uploads"].items()
        }
        for node in stage["graph"].values():
            for key, value in node["inputs"].items():
                if isinstance(value, dict) and set(value) == {"$asset"}:
                    node["inputs"][key] = asset_value(
                        replacements.get(value["$asset"], value["$asset"])
                    )
    for ref in refs:
        ref["asset_id"] = replacements.get(ref["asset_id"], ref["asset_id"])
    request = frozen.get("request")
    if request:
        for envelope in (request.get("requested"), request.get("effective")):
            if envelope:
                for ref in envelope.get("refs", []):
                    ref["asset_id"] = replacements.get(ref["asset_id"], ref["asset_id"])
    frozen["_panel_refs_bound"] = True
    return ctx.bind_input(frozen)
