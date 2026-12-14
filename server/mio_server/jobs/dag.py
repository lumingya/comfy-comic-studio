"""Same-job prerequisites, independent from frozen extension dependencies."""

from __future__ import annotations

import json
from collections import deque

from .types import JobError, canonical


def validate(items) -> list[tuple[int, ...]]:
    """Normalize a DAG without recursion, including forward-index prerequisites."""
    dependencies = []
    children = [[] for _ in items]
    for idx, item in enumerate(items):
        if not isinstance(item.depends_on, (tuple, list)):
            raise JobError(f"item {idx}: depends_on must be an index list")
        unique = set()
        for parent in item.depends_on:
            if type(parent) is not int or not 0 <= parent < len(items):
                raise JobError(f"item {idx}: dependency index does not exist: {parent!r}")
            if parent == idx:
                raise JobError(f"item {idx}: cannot depend on itself")
            unique.add(parent)
        dependencies.append(tuple(sorted(unique)))
        for parent in unique:
            children[parent].append(idx)
    remaining = [len(parents) for parents in dependencies]
    ready = deque(idx for idx, count in enumerate(remaining) if not count)
    visited = 0
    while ready:
        visited += 1
        for child in children[ready.popleft()]:
            remaining[child] -= 1
            if not remaining[child]:
                ready.append(child)
    if visited != len(items):
        raise JobError("job item dependencies contain a cycle")
    return dependencies


# A completed item is an immutable boundary: retrying one of its ancestors does not
# invalidate a result that has already been generated from a frozen reference binding.
_UNAVAILABLE = """
WITH RECURSIVE unavailable(idx) AS (
    SELECT idx FROM job_items WHERE job_id = ?
      AND (state IN ('failed', 'uncertain', 'canceled') OR
           (state = 'skipped' AND
            COALESCE(json_extract(error_json, '$.kind'), '') != 'dependency_blocked'))
    UNION
    SELECT child.idx FROM job_items child JOIN json_each(child.depends_on) edge
      JOIN unavailable parent ON parent.idx = edge.value
    WHERE child.job_id = ? AND child.state IN ('pending', 'skipped')
)
"""


def _select_completed_candidates(engine, job_id: str) -> None:
    """A reference needs one final candidate, not necessarily candidate zero.

    Only retarget unstarted edges in the frozen alternative groups. Never rewrite a
    bound input, a running item, or a refinement's edge to its own shape.
    """
    row = engine.db.execute(
        """SELECT json_extract(snapshot_json, '$.candidate_groups') FROM jobs
           WHERE id = ? AND kind IN ('comfy.render', 'cloud.render')""",
        (job_id,),
    ).fetchone()
    if not row or not row[0]:
        return
    completed = dict(
        engine.db.execute(
            "SELECT idx, finished FROM job_items WHERE job_id = ? AND state = 'complete'",
            (job_id,),
        )
    )
    replacements = {}
    for leader, alternatives in json.loads(row[0]).items():
        winner = min(
            (index for index in alternatives if index in completed),
            key=lambda i: (completed[i], i),
            default=None,
        )
        if winner is not None and winner != int(leader):
            replacements[int(leader)] = winner
    if not replacements:
        return
    changed = []
    for idx, encoded in engine.db.execute(
        """SELECT idx, depends_on FROM job_items
           WHERE job_id = ? AND attempts = 0 AND depends_on != '[]'
             AND (state = 'pending' OR (state = 'skipped' AND
                  json_extract(error_json, '$.kind') = 'dependency_blocked'))""",
        (job_id,),
    ):
        edges = json.loads(encoded)
        if any(edge in replacements for edge in edges):
            changed.append((canonical(sorted(replacements.get(i, i) for i in edges)), job_id, idx))
    if changed:
        engine.db.executemany(
            "UPDATE job_items SET depends_on = ? WHERE job_id = ? AND idx = ?", changed
        )


def synchronize(engine, job_id: str, now: float) -> bool:
    """Skip unavailable branches or revive only skips caused by prerequisites.

    Called inside the engine database transaction after every state transition. The
    recursive query propagates through arbitrarily long chains in either index order,
    without retrying failed/uncertain items or counting skips as execution failures.
    """
    _select_completed_candidates(engine, job_id)
    skipped = engine.db.execute(
        _UNAVAILABLE
        + """UPDATE job_items SET state = 'skipped', finished = ?, updated = ?,
             error_json = json_object('kind', 'dependency_blocked',
                 'message', '前置分幕失败、取消或结果待核对；修复前置项后可继续。',
                 'depends_on', json(depends_on))
             WHERE job_id = ? AND state = 'pending' AND idx IN (SELECT idx FROM unavailable)
             RETURNING idx""",
        (job_id, job_id, now, now, job_id),
    ).fetchall()
    revived = engine.db.execute(
        _UNAVAILABLE
        + """UPDATE job_items SET state = 'pending', error_json = NULL,
             finished = NULL, updated = ?
             WHERE job_id = ? AND state = 'skipped'
               AND json_extract(error_json, '$.kind') = 'dependency_blocked'
               AND idx NOT IN (SELECT idx FROM unavailable)
             RETURNING idx""",
        (job_id, job_id, now, job_id),
    ).fetchall()
    if skipped:
        engine._event(job_id, None, "dependencies_blocked", {"items": [r[0] for r in skipped]})
    if revived:
        engine._event(job_id, None, "dependencies_resumed", {"items": [r[0] for r in revived]})
        engine.wake.set()
    return bool(skipped or revived)
