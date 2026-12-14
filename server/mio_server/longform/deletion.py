"""Delete and undo a group of panels without re-importing their artwork or drafts."""

import json
from collections import Counter

from ..models import Episode, Series
from ..storage import Conflict, NotFound, SQLiteStore
from .common import preserve_resequenced_references, sequence
from .models import DeletedPanel, PanelDeletionPreview, PanelDeletionSummary, UndoPanelDeletion


def _remove_panels(ep: Episode, panel_ids: set[str], series: Series) -> None:
    """Keep takes and manual whitespace. Disconnect only the removed canvas layers."""
    if not panel_ids:
        raise ValueError("select at least one panel")
    missing = panel_ids - {p.id for p in ep.panels}
    if missing:
        raise NotFound(f"panel not found: {min(missing)}")
    remaining = [p for p in ep.ordered_panels() if p.id not in panel_ids]
    preserve_resequenced_references(series, ep, [p.id for p in remaining])
    sequence(ep, remaining)
    strip = ep.strip
    strip.panel_boxes = {pid: box for pid, box in strip.panel_boxes.items() if pid not in panel_ids}
    strip.crops = {pid: crop for pid, crop in strip.crops.items() if pid not in panel_ids}
    strip.lettering = [layer for layer in strip.lettering if layer.panel_id not in panel_ids]
    for layer in strip.lettering:
        if layer.bridge_to in panel_ids:
            layer.bridge_to = None


def remove_panels(
    store: SQLiteStore, episode_id: str, panel_ids: set[str], revision: int | None = None
) -> Episode:
    def apply(ep: Episode) -> None:
        _remove_panels(ep, panel_ids, store.get_series(ep.series_id))

    # Plain text panels moved to another episode can look identical to a deletion.
    # Record the operation atomically. Pruning the original snapshot expires its undo.
    with store.tx(immediate=True) as db:
        saved = store.update_episode(episode_id, apply, expected_revision=revision)
        db.execute(
            "INSERT INTO panel_deletions(episode_id, prior_revision, panel_ids_json) VALUES (?,?,?)",
            (episode_id, saved.revision - 1, json.dumps(sorted(panel_ids))),
        )
        return saved


def _snapshot(store: SQLiteStore, ep: Episode, revision: int) -> Episode:
    saved = store.episode_snapshot(ep.id, revision)
    if saved is None:
        raise Conflict("删除记录已过期，当前稿已保留")
    _, state = saved
    if (state.id, state.series_id, state.revision) != (ep.id, ep.series_id, revision):
        raise Conflict("删除记录与当前话不匹配")
    return state


def list_panel_deletions(store: SQLiteStore, episode_id: str) -> list[PanelDeletionSummary]:
    """Use only receipt metadata, even for an episode with many large snapshots."""
    rows = store._rows(
        """SELECT d.prior_revision, s.created_at, json_array_length(d.panel_ids_json) AS n
           FROM episodes AS e
           LEFT JOIN panel_deletions AS d ON d.episode_id = e.id
           LEFT JOIN episode_snapshots AS s
             ON s.episode_id = e.id AND s.revision = d.prior_revision + 1
           WHERE e.id = ? AND e.deleted_at IS NULL
           ORDER BY d.prior_revision DESC""",
        (episode_id,),
    )
    if not rows:
        raise NotFound(f"episode not found: {episode_id}")
    return [
        PanelDeletionSummary(
            deletion_revision=row["prior_revision"] + 1,
            deleted_at=row["created_at"],
            count=row["n"],
        )
        for row in rows
        if row["created_at"] is not None
    ]


def _merge(ep: Episode, before: Episode, after: Episode, series: Series) -> None:
    """Keep later takes, metadata, edits on surviving panels and any appended panels."""
    current = ep.ordered_panels()
    survivors = after.ordered_panels()
    if [p.id for p in current[: len(survivors)]] != [p.id for p in survivors]:
        raise Conflict("删除后分镜顺序已改变，无法原位恢复。当前稿已保留")
    if ep.strip != after.strip:
        raise Conflict("删除后画布已改动，无法原位恢复。当前排版已保留")
    if ep.panels == after.panels:
        ep.panels = before.panels
        ep.strip = before.strip
        return
    original = before.ordered_panels()
    extra = current[len(survivors) :]
    order = [p.id for p in original + extra]
    # A survivor changed by the author may now refer to a panel by its new ordinal.
    # Stabilize those references before putting the missing panels back in the sequence.
    edited = {p.id for p, saved in zip(current, survivors) if p != saved}
    preserve_resequenced_references(series, ep, order)
    live = {p.id: p for p in current}
    restored = [live[p.id] if p.id in edited else p for p in original]
    sequence(ep, restored + extra)
    ep.strip = before.strip


def _apply(
    store: SQLiteStore, ep: Episode, before: Episode, revision: int, removed: set[str]
) -> None:
    if revision > ep.revision or removed.intersection(p.id for p in ep.panels):
        raise Conflict("当前稿与删除记录不匹配，请检查分镜列表")
    after = ep if ep.revision == revision else _snapshot(store, ep, revision)
    remaining = [p.id for p in before.ordered_panels() if p.id not in removed]
    if remaining != [p.id for p in after.ordered_panels()] or len(before.panels) != len(
        remaining
    ) + len(removed):
        raise Conflict("所选分镜与删除记录不匹配")
    # Reject an earlier receipt after a checkpoint restored, then removed the same ID.
    if ep.revision > revision + 1 and store._rows(
        """SELECT 1 FROM episode_snapshots AS s, json_each(s.payload_json, '$.panels') AS p
           WHERE s.episode_id = ? AND s.revision > ? AND s.revision < ?
             AND json_extract(p.value, '$.id') IN (SELECT value FROM json_each(?))
           LIMIT 1""",
        (ep.id, revision, ep.revision, json.dumps(sorted(removed))),
    ):
        raise Conflict("这些分镜已经恢复过，请使用最近一次删除后的撤销操作")
    _merge(ep, before, after, store.get_series(ep.series_id))


def preview_panel_deletion(
    store: SQLiteStore, episode_id: str, revision: int
) -> PanelDeletionPreview:
    with store.tx() as db:
        ep = store.get_episode(episode_id)
        row = db.execute(
            "SELECT panel_ids_json FROM panel_deletions WHERE episode_id = ? AND prior_revision = ?",
            (ep.id, revision - 1),
        ).fetchone()
        if not row:
            raise NotFound("删除记录已过期或已恢复")
        removed = set(json.loads(row["panel_ids_json"]))
        before = _snapshot(store, ep, revision - 1)
        assets = {}
        for take in before.takes:
            if take.variant_id is None and take.status == "adopted":
                assets.setdefault(take.panel_id, take.asset_id)
        letters = Counter(layer.panel_id for layer in before.strip.lettering)
        panels = []
        for position, panel in enumerate(before.ordered_panels(), 1):
            if panel.id not in removed:
                continue
            ov = panel.overrides
            raw = ov.raw_prompt is not None
            panels.append(
                DeletedPanel(
                    id=panel.id,
                    position=position,
                    description=panel.description,
                    prompt=ov.raw_prompt if raw else ov.append_prompt,
                    negative=(ov.raw_negative or "") if raw else ov.negative_prompt,
                    dialogues=[line.text for line in panel.dialogues],
                    asset_id=assets.get(panel.id),
                    lettering_count=letters[panel.id],
                )
            )
        # Run the same checks on these private objects as the write, without saving them.
        conflict = None
        try:
            _apply(store, ep, before, revision, removed)
        except Conflict as exc:
            conflict = str(exc)
        return PanelDeletionPreview(
            deletion_revision=revision,
            current_revision=ep.revision,
            panels=panels,
            conflict=conflict,
        )


def undo_panel_deletion(store: SQLiteStore, episode_id: str, command: UndoPanelDeletion) -> Episode:
    removed = set(command.panel_ids)
    revision = command.deletion_revision
    with store.tx(immediate=True) as db:
        ep = store.get_episode(episode_id)
        if command.expected_revision is not None and command.expected_revision != ep.revision:
            raise Conflict("本话有新改动，请重新预览后再恢复")
        # Any later conflict rolls back consumption of the receipt, too.
        receipt = db.execute(
            "DELETE FROM panel_deletions WHERE episode_id = ? AND prior_revision = ? "
            "AND panel_ids_json = ?",
            (ep.id, revision - 1, json.dumps(sorted(removed))),
        )
        if not receipt.rowcount:
            raise Conflict("找不到对应的删除记录，当前稿已保留")
        before = _snapshot(store, ep, revision - 1)
        _apply(store, ep, before, revision, removed)
        return store.save_episode(ep, expected_revision=ep.revision)
