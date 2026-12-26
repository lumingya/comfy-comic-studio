"""Identify draft submissions that need review or local recovery before generating again."""

from __future__ import annotations

import hashlib
import json

from ..jobs import JobConflict, JobEngine
from ..jobs.types import JobItemChanged
from ..models import Episode


class DraftRetryConflict(JobConflict):
    """An older job cannot authorize or settle the other request on the same panel."""

    def __init__(self, index, source):
        reason = {
            "canceled": "请求发出后已取消，上游可能仍在处理",
            "failed": "已有结果等待保存",
            "uncertain": "结果尚未核对",
            "pending": "已有请求在排队",
            "running": "已有请求在执行",
        }[source["state"]]
        self.review = {
            "job_id": source["id"],
            "index": source["idx"],
            "state": source["state"],
            "retry_index": index,
        }
        super().__init__(
            f"第 {index + 1} 项对应的分幕{reason}。本次重试未提交。"
            f"请先查看任务 {source['id']} 的第 {source['idx'] + 1} 项，避免重复计费。"
        )


class DraftDeliveryConflict(JobConflict):
    """A fresh render must not replace a result awaiting local recovery."""

    def __init__(self, frame_number: int, source):
        self.review = {
            "job_id": source["id"],
            "index": source["idx"],
            "state": source["state"],
            "frame_number": frame_number,
        }
        super().__init__(
            f"第 {frame_number} 幕已有结果等待保存，本次未提交。"
            f"请先到任务 {source['id']} 的第 {source['idx'] + 1} 项恢复结果，避免重复计费。"
        )


def missing_draft_ids(episode: Episode) -> list[str]:
    """An undecided base candidate, including an older draft, awaits an author's choice."""
    populated = {t.panel_id for t in episode.takes if not t.variant_id and t.status != "rejected"}
    return [p.id for p in episode.ordered_panels() if not p.locked and p.id not in populated]


def failed_draft_ids(
    engine: JobEngine,
    episode_id: str,
    *,
    panel_id: str | None = None,
    exclude_job_id: str | None = None,
) -> set[str]:
    """Only an actual later result supersedes a failure, not an unsent cancellation or skip."""
    # The ordinary case has no failed item. Avoid decoding a chapter's completed workflows.
    if not engine.db.execute(
        """SELECT 1 FROM jobs j JOIN job_items i ON i.job_id = j.id
           WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
             AND i.state = 'failed' AND (? IS NULL OR j.id != ?)
             AND (? IS NULL OR json_extract(i.input_json, '$.meta.panel_id') = ?) LIMIT 1""",
        (episode_id, exclude_job_id, exclude_job_id, panel_id, panel_id),
    ).fetchone():
        return set()
    rows = engine.db.execute(
        """SELECT j.id, i.state, json_extract(i.input_json, '$.meta.panel_id') AS panel
           FROM jobs j JOIN job_items i ON i.job_id = j.id
           WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
             AND i.state IN ('failed', 'complete') AND (? IS NULL OR j.id != ?)
             AND (? IS NULL OR json_extract(i.input_json, '$.meta.panel_id') = ?)
             AND coalesce(json_extract(i.input_json, '$.meta.variant_id'), '') = ''
             AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
             AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft') IN ('draft', 'shape')
           ORDER BY i.updated DESC, j.created DESC, j.id, i.idx""",
        (episode_id, exclude_job_id, exclude_job_id, panel_id, panel_id),
    )
    latest = {}
    failed = set()
    for job, state, panel in rows:
        # Sibling candidates belong to one request. Keep all its explicit failures visible.
        if panel and latest.setdefault(panel, job) == job and state == "failed":
            failed.add(panel)
    return failed


def pending_draft_deliveries(
    engine: JobEngine,
    episode_id: str,
    *,
    panel_id: str | None = None,
    exclude_job_id: str | None = None,
):
    """A later sibling or a different job cannot settle a retained result."""
    with engine.lock:
        rows = engine.db.execute(
            """SELECT j.id, i.idx, i.state,
                      json_extract(i.input_json, '$.meta.panel_id') AS panel,
                      nullif(json_extract(i.input_json, '$.meta.variant_id'), '') AS variant
               FROM jobs j JOIN job_items i ON i.job_id = j.id
               JOIN job_deliveries d ON d.job_id = j.id AND d.idx = i.idx AND d.attempt = i.attempts
               WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
                 AND j.canceled = 0 AND (? IS NULL OR j.id != ?)
                 AND i.state IN ('failed', 'uncertain')
                 AND (d.state = 'pending' OR
                      (d.state = 'publishing' AND json_extract(d.result_json, '$.terminal') = 1))
                 AND (? IS NULL OR json_extract(i.input_json, '$.meta.panel_id') = ?)
                 AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
                 AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft')
                     IN ('draft', 'shape')
               ORDER BY i.updated DESC, j.created DESC, j.id, i.idx""",
            (episode_id, exclude_job_id, exclude_job_id, panel_id, panel_id),
        ).fetchall()
    sources = {}
    for row in rows:
        if row["panel"]:
            sources.setdefault((row["panel"], row["variant"]), row)
    return sources


class CanceledAfterSend(JobConflict):
    """A new render needs explicit consent to risk a second upstream charge."""

    def __init__(self, frame_numbers: list[int], review_version: str):
        self.frame_numbers = frame_numbers
        self.review_version = review_version
        super().__init__(
            f"第{'、'.join(map(str, frame_numbers))}幕的请求发出后已取消。上游可能仍在处理，"
            "重新生成可能重复计费。请先核对上游记录，确认重发时在原请求中加入 "
            "confirm_uncertain=true 和本次返回的 review_version。"
        )


def latest_cancellations(rows):
    """Read newest item updates first. A skip or unsent cancellation settles nothing."""
    latest = {}
    review = {}
    for row in rows:
        sent_cancel = row["state"] == "canceled" and row["sent"]
        if not sent_cancel and row["state"] not in ("complete", "failed"):
            continue
        key = row["owner"], row["panel_id"], row["variant"]
        # One completed candidate cannot settle its sibling's unknown outcome.
        if latest.setdefault(key, row["id"]) == row["id"] and sent_cancel:
            review.setdefault(key, row)
    return review


def cancellation_sources(engine: JobEngine, episode_id: str, *, panel_id: str | None = None):
    """Keep the exact item and epoch so confirmation cannot cover a future cancellation."""
    with engine.lock:
        # Most episodes have no sent cancellations. Avoid decoding large workflow inputs.
        if not engine.db.execute(
            """SELECT 1 FROM jobs j JOIN job_items i ON i.job_id = j.id
               WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
                 AND i.state = 'canceled' AND i.sent = 1
                 AND (? IS NULL OR json_extract(i.input_json, '$.meta.panel_id') = ?) LIMIT 1""",
            (episode_id, panel_id, panel_id),
        ).fetchone():
            return {}
        rows = engine.db.execute(
            """SELECT j.id, j.owner, i.idx, i.epoch, i.state, i.sent,
                      json_extract(i.input_json, '$.meta.panel_id') AS panel_id,
                      nullif(json_extract(i.input_json, '$.meta.variant_id'), '') AS variant
               FROM jobs j JOIN job_items i ON i.job_id = j.id
               WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
                 AND (i.state IN ('complete','failed') OR (i.state = 'canceled' AND i.sent = 1))
                 AND (? IS NULL OR json_extract(i.input_json, '$.meta.panel_id') = ?)
                 AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
                 AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft')
                     IN ('draft', 'shape')
               ORDER BY i.updated DESC, j.created DESC, j.id, i.idx""",
            (episode_id, panel_id, panel_id),
        ).fetchall()
    return {
        (panel, variant): row
        for (_, panel, variant), row in latest_cancellations(rows).items()
        if panel
    }


def canceled_drafts(engine: JobEngine, episode_id: str) -> set[tuple[str, str | None]]:
    return set(cancellation_sources(engine, episode_id))


def cancellation_identity(row) -> list:
    return [row["id"], row["idx"], row["epoch"]]


def _active_drafts(engine: JobEngine, episode_id: str, *, exclude_job_id: str | None = None):
    """Read under the same engine lock as the associated cancellation history."""
    rows = engine.db.execute(
        """SELECT j.id, i.idx, i.state, json_extract(i.input_json, '$.meta.panel_id') AS panel,
                  nullif(json_extract(i.input_json, '$.meta.variant_id'), '') AS variant
           FROM jobs j JOIN job_items i ON i.job_id = j.id
           WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
             AND (? IS NULL OR j.id != ?) AND i.state IN ('pending', 'running', 'uncertain')
             AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
             AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft') IN ('draft', 'shape')
           ORDER BY i.state = 'uncertain', i.updated""",
        (episode_id, exclude_job_id, exclude_job_id),
    )
    return {(row["panel"], row["variant"]): row for row in rows}


def check_draft_submission(
    engine: JobEngine,
    series,
    episode,
    selected,
    *,
    intent: dict,
    idempotency_key: str | None,
    confirm_uncertain: bool,
    review_version: str | None,
):
    """Bind consent to the entire reviewed request, including its ordinary sibling panels."""
    expected = set(intent.get("expected_blank_ids") or ())
    with engine.lock:
        retained = pending_draft_deliveries(engine, episode.id)
        canceled = cancellation_sources(engine, episode.id)
        # A second window may have already requeued this panel. Until that job finishes
        # the previous cancellation can still be the latest terminal event.
        active = (
            _active_drafts(engine, episode.id) if expected or review_version is not None else {}
        )
        failed = failed_draft_ids(engine, episode.id) if expected else set()
    if (
        not expected
        and not retained
        and not canceled
        and not confirm_uncertain
        and review_version is None
    ):
        return {}
    positions = {p.id: n for n, p in enumerate(episode.ordered_panels(), 1)}
    affected = set()
    selection = []
    for variant, panel, profile in selected:
        key = panel.id, variant.id if variant else None
        position = positions[panel.id]
        if result := retained.get(key):
            raise DraftDeliveryConflict(position, result)
        if key in active and (review_version is not None or panel.id in expected):
            raise JobItemChanged()
        source = canceled.get(key)
        if source:
            affected.add(position)
        selection.append(
            (
                position,
                key,
                profile.id,
                profile.updated_at,
                profile.candidates,
                cancellation_identity(source) if source else None,
            )
        )
    # A mixed tail is one dependency graph. Never silently shorten it, or let a newly
    # occupied blank become part of an explicit resend confirmation for another panel.
    if expected and (
        not expected.issubset(missing_draft_ids(episode))
        or expected & failed
        or any((panel_id, None) in canceled for panel_id in expected)
    ):
        raise JobItemChanged()
    if not affected:
        # A delivered, retried or resolved request can make the warning disappear entirely.
        if confirm_uncertain or review_version is not None:
            raise JobItemChanged()
        return {}
    payload = [intent, idempotency_key, series.id, series.revision, episode.revision, selection]
    version = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    if review_version is not None and review_version != version:
        raise JobItemChanged()
    if not confirm_uncertain or review_version is None or intent["only_missing"]:
        raise CanceledAfterSend(sorted(affected), version)
    return canceled


def check_draft_retry(engine: JobEngine, job: dict, indexes: list[int]) -> None:
    """Check the entire selection before any reset can change which job appears newest."""
    if job["kind"] not in ("comfy.render", "cloud.render") or not job["owner"]:
        return
    # Called under the same engine lock as the reset. Never acquire a store lock here.
    targets = engine.db.execute(
        """SELECT idx, json_extract(input_json, '$.meta.panel_id') AS panel,
                  nullif(json_extract(input_json, '$.meta.variant_id'), '') AS variant
           FROM job_items WHERE job_id = ? AND idx IN (SELECT value FROM json_each(?))
             AND coalesce(json_extract(input_json, '$.meta.edit'), 0) IN (0, '')
             AND coalesce(json_extract(input_json, '$.meta.stage'), 'draft') IN ('draft', 'shape')
             AND json_extract(input_json, '$.meta.panel_id') IS NOT NULL ORDER BY idx""",
        (job["id"], json.dumps(indexes)),
    ).fetchall()
    if not targets:
        return
    sources = cancellation_sources(engine, job["owner"])
    sources.update(_active_drafts(engine, job["owner"], exclude_job_id=job["id"]))
    sources.update(pending_draft_deliveries(engine, job["owner"], exclude_job_id=job["id"]))
    for idx, panel, variant in targets:
        source = sources.get((panel, variant))
        if source and source["id"] != job["id"]:
            raise DraftRetryConflict(idx, source)
