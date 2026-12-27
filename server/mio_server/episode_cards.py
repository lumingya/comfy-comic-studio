"""Small, transaction-aware card projections shared by the shelf and paged episode list."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator

from pydantic_core import from_json

# Private to this store connection. Temp objects never go into the project or backup.
# Changes made here invalidate just that episode, including inside nested savepoints.
# A commit from another connection changes main.data_version, expiring earlier projections.
CARD_CACHE = """
CREATE TEMP TABLE episode_cards (
    episode_id TEXT PRIMARY KEY, source_version INTEGER NOT NULL,
    revision INTEGER, adopted_count INTEGER NOT NULL, cover TEXT, adopted_cover TEXT,
    synopsis TEXT, album_import INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TEMP TRIGGER card_on_update AFTER UPDATE OF payload_json, id ON main.episodes
BEGIN
    DELETE FROM episode_cards WHERE episode_id IN (OLD.id, NEW.id);
END;
CREATE TEMP TRIGGER card_on_insert AFTER INSERT ON main.episodes
BEGIN
    DELETE FROM episode_cards WHERE episode_id = NEW.id;
END;
CREATE TEMP TRIGGER card_on_delete AFTER DELETE ON main.episodes
BEGIN
    DELETE FROM episode_cards WHERE episode_id = OLD.id;
END;
"""


def _episode_summary(payload_json: bytes) -> dict:
    """Read card fields in O(panels + takes), without validating the full episode model."""
    payload = from_json(payload_json)
    panel_orders = {panel["id"]: panel["order"] for panel in payload.get("panels", [])}
    adopted_panels: set[str] = set()
    cover = adopted_cover = None
    cover_key: tuple[bool, int, str] | None = None
    adopted_order: int | None = None
    for take in payload.get("takes", []):
        panel_id = take["panel_id"]
        if take.get("variant_id") is not None or panel_id not in panel_orders:
            continue
        status = take.get("status")
        order = panel_orders[panel_id]
        if status == "adopted":
            adopted_panels.add(panel_id)
            # The shelf historically uses take order to break ties, without created_at.
            if adopted_order is None or order < adopted_order:
                adopted_cover = take["asset_id"]
                adopted_order = order
        if status is None or status == "rejected":
            continue
        key = (status != "adopted", order, take["created_at"])
        if cover_key is None or key < cover_key:
            cover = take["asset_id"]
            cover_key = key
    return {
        "adopted_count": len(adopted_panels),
        "cover": cover,
        "adopted_cover": adopted_cover,
        "revision": payload.get("revision"),
        "synopsis": payload.get("synopsis"),
        "album_import": int(payload.get("album_source") is not None),
    }


def episode_cards(
    db: sqlite3.Connection, series_id: str | None = None, offset: int = 0, limit: int = 50
) -> Iterator[tuple[sqlite3.Row, sqlite3.Row | dict]]:
    """Stream at most one full document at a time inside the caller's read transaction."""
    sql = """
        SELECT e.id, e.series_id, e.title, e.episode_order, e.panel_count, e.created_at, e.updated_at,
               c.adopted_count, c.cover, c.adopted_cover, c.revision, c.synopsis, c.album_import,
               CASE WHEN c.episode_id IS NULL THEN CAST(e.payload_json AS BLOB) END AS payload_json
          FROM main.episodes AS e
          LEFT JOIN temp.episode_cards AS c ON c.episode_id = e.id
             AND c.source_version = (SELECT data_version FROM pragma_data_version)
         WHERE e.deleted_at IS NULL
    """
    if series_id is None:
        rows = db.execute(sql + " ORDER BY e.series_id, e.episode_order, e.id")
    else:
        rows = db.execute(
            sql + " AND e.series_id = ? ORDER BY e.episode_order, e.id LIMIT ? OFFSET ?",
            (series_id, limit, offset),
        )
    missing = []
    for row in rows:
        if row["payload_json"] is None:
            yield row, row
            continue
        card = _episode_summary(row["payload_json"])
        missing.append({"id": row["id"], **card})
        yield row, card
    # Finish the cursor before modifying the joined table. The main read snapshot stays
    # pinned until the enclosing savepoint is released, including across external commits.
    if missing:
        db.executemany(
            """INSERT OR REPLACE INTO temp.episode_cards
               (episode_id, source_version, revision, adopted_count, cover, adopted_cover, synopsis,
                album_import)
               VALUES (:id, (SELECT data_version FROM pragma_data_version), :revision,
                       :adopted_count, :cover, :adopted_cover, :synopsis, :album_import)""",
            missing,
        )
