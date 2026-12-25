"""Identify current draft submissions whose upstream results were lost to cancellation."""

from __future__ import annotations

from ..jobs import JobConflict, JobEngine


class CanceledAfterSend(JobConflict):
    """A new render needs explicit consent to risk a second upstream charge."""

    def __init__(self, frame_numbers: list[int]):
        self.frame_numbers = frame_numbers
        super().__init__(
            f"第{'、'.join(map(str, frame_numbers))}幕的请求发出后已取消。上游可能仍在处理，"
            "重新生成可能重复计费。请先核对上游记录，确认重发时设置 confirm_uncertain=true。"
        )


def canceled_drafts(engine: JobEngine, episode_id: str) -> set[tuple[str, str | None]]:
    """Return (panel, variant) pairs with a sent cancellation in their latest draft job.

    Match the workshop's item-update order. A later retry can belong to an older job,
    and a successful sibling in the same job does not settle another candidate's result.
    """
    with engine.lock:
        # Most episodes have no sent cancellations. Avoid decoding large workflow inputs.
        if not engine.db.execute(
            """SELECT 1 FROM jobs j JOIN job_items i ON i.job_id = j.id
               WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
                 AND i.state = 'canceled' AND i.sent = 1 LIMIT 1""",
            (episode_id,),
        ).fetchone():
            return set()
        rows = engine.db.execute(
            """SELECT j.id, i.state, i.sent,
                      json_extract(i.input_json, '$.meta.panel_id') AS panel,
                      nullif(json_extract(i.input_json, '$.meta.variant_id'), '') AS variant
               FROM jobs j JOIN job_items i ON i.job_id = j.id
               WHERE j.owner = ? AND j.kind IN ('comfy.render', 'cloud.render')
                 AND coalesce(json_extract(i.input_json, '$.meta.edit'), 0) IN (0, '')
                 AND coalesce(json_extract(i.input_json, '$.meta.stage'), 'draft')
                     IN ('draft', 'shape')
               ORDER BY i.updated DESC, j.created DESC, j.id, i.idx""",
            (episode_id,),
        ).fetchall()
    latest = {}
    review = set()
    for job_id, state, sent, panel, variant in rows:
        key = panel, variant
        if panel and latest.setdefault(key, job_id) == job_id and state == "canceled" and sent:
            review.add(key)
    return review
