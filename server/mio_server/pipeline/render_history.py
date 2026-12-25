"""Identify draft submissions that need review or local recovery before generating again."""

from __future__ import annotations

import json

from ..jobs import JobConflict, JobEngine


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

    def __init__(self, frame_numbers: list[int]):
        self.frame_numbers = frame_numbers
        super().__init__(
            f"第{'、'.join(map(str, frame_numbers))}幕的请求发出后已取消。上游可能仍在处理，"
            "重新生成可能重复计费。请先核对上游记录，确认重发时设置 confirm_uncertain=true。"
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
    for row in engine.db.execute(
        """SELECT j.id, i.idx, i.state, json_extract(i.input_json, '$.meta.panel_id') AS panel,
                  nullif(json_extract(i.input_json, '$.meta.variant_id'), '') AS variant
           FROM jobs j JOIN job_items i ON i.job_id = j.id
           WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render') AND j.id != ?
             AND i.state IN ('pending', 'running', 'uncertain')
             AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
             AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft') IN ('draft', 'shape')
           ORDER BY i.state = 'uncertain', i.updated""",
        (job["owner"], job["id"]),
    ):
        sources[row["panel"], row["variant"]] = row
    sources.update(pending_draft_deliveries(engine, job["owner"], exclude_job_id=job["id"]))
    for idx, panel, variant in targets:
        source = sources.get((panel, variant))
        if source and source["id"] != job["id"]:
            raise DraftRetryConflict(idx, source)
