"""SQLite persistence for the v3 domain model.

Series / episodes are canonical JSON documents with a few indexed columns; workflows, render
profiles and ComfyUI instances share a typed ``documents`` table; binary assets are content
addressed on disk (see :mod:`mio_server.assets`) with metadata here.

Every write goes through one re-entrant lock so API threads and job-engine threads can share a
store.  ``update_episode`` is the only way background work mutates an episode: it re-reads the
latest document inside the lock, so a finishing job never overwrites a concurrent user edit.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Iterator, NamedTuple, TypeVar

from pydantic import BaseModel

from .album.templates import AlbumTemplate
from .auth import ApiToken
from .collection_models import CollectionLibrary
from .models import Box, Episode, Panel, Series, WorkshopQueue, now_iso
from .render_models import Asset, ComfyInstance, RenderProfile, WorkflowDoc
from .settings import AppSettings
from .themes import Theme
from .webhooks import Webhook

SCHEMA_VERSION = 2
DOC_KINDS: dict[str, type[BaseModel]] = {
    "workflow": WorkflowDoc,
    "profile": RenderProfile,
    "instance": ComfyInstance,
    "settings": AppSettings,
    "theme": Theme,
    "album_template": AlbumTemplate,
    "api_token": ApiToken,
    "webhook": Webhook,
    "workshop_queue": WorkshopQueue,
    "collection_library": CollectionLibrary,
}
T = TypeVar("T", bound=BaseModel)


class StoreError(RuntimeError):
    pass


class NotFound(StoreError):
    pass


class Conflict(StoreError):
    pass


SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS series (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_series_updated ON series(updated_at DESC);
CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY, series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    title TEXT NOT NULL, episode_order INTEGER NOT NULL, panel_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, payload_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_episodes_series ON episodes(series_id, episode_order);
CREATE TABLE IF NOT EXISTS documents (
    kind TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
    payload_json TEXT NOT NULL, PRIMARY KEY(kind, id));
CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL, width INTEGER, height INTEGER,
    source TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS episode_snapshots (
    episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
    created_at TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(episode_id, revision));
CREATE TABLE IF NOT EXISTS panel_deletions (
    episode_id TEXT NOT NULL, prior_revision INTEGER NOT NULL, panel_ids_json TEXT NOT NULL,
    PRIMARY KEY(episode_id, prior_revision),
    FOREIGN KEY(episode_id, prior_revision) REFERENCES episode_snapshots(episode_id, revision)
    ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS assembly_receipts (
    idempotency_key TEXT PRIMARY KEY, request_sha TEXT NOT NULL,
    series_id TEXT NOT NULL, episode_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workshop_launch_receipts (
    episode_id TEXT PRIMARY KEY, job_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS delivery_receipts (
    delivery_id TEXT PRIMARY KEY, episode_id TEXT NOT NULL, result_sha TEXT NOT NULL,
    value_json TEXT NOT NULL, created_at TEXT NOT NULL);
"""

# Saved states kept per episode for "restore this panel to how it was" (oldest pruned).
SNAPSHOT_LIMIT = 60


def _episode_summary(payload_json: str) -> dict:
    """Read card fields in O(panels + takes), without validating the full episode model."""
    payload = json.loads(payload_json)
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
    }


class PanelSnapshot(NamedTuple):
    revision: int
    created_at: str
    panel: Panel
    take_id: str | None
    asset_id: str | None
    lettering: list[dict]
    panel_box: Box | None


class SQLiteStore:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self.lock = threading.RLock()
        self._savepoint_seq = 0
        self._tx_broken = False
        if str(self.path) != ":memory:":
            self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.path), check_same_thread=False)
        try:
            self._conn.row_factory = sqlite3.Row
            self._conn.execute("PRAGMA foreign_keys = ON")
            if str(self.path) != ":memory:":
                self._conn.execute("PRAGMA journal_mode = WAL")
            self.migrate()
        except BaseException:
            self._conn.close()
            raise

    def close(self) -> None:
        with self.lock:
            self._conn.close()

    @property
    def in_transaction(self) -> bool:
        """Whether file-system side effects would outlive a caller's rollback."""
        with self.lock:
            return self._conn.in_transaction

    @contextmanager
    def tx(self, *, immediate: bool = False) -> Iterator[sqlite3.Connection]:
        """Composable atomic writes; nested store methods never commit their caller's work.

        An immediate outer transaction takes the writer slot before a read-modify-write.
        Nested calls always use a savepoint and obey the outer transaction's isolation.
        Use execute, not executescript, inside this context: SQLite's executescript commits
        the active transaction before running its script. Schema bootstrap is separate below.
        """
        with self.lock:
            if self._tx_broken:
                raise StoreError("Storage connection invalidated by transaction cleanup failure")
            if immediate and not self._conn.in_transaction:
                self._conn.execute("BEGIN IMMEDIATE")
                finish, rollback = "COMMIT", ("ROLLBACK",)
            else:
                self._savepoint_seq += 1
                name = f"mio_tx_{self._savepoint_seq}"
                self._conn.execute(f"SAVEPOINT {name}")
                finish = f"RELEASE SAVEPOINT {name}"
                rollback = (f"ROLLBACK TO SAVEPOINT {name}", finish)
            try:
                yield self._conn
                if self._tx_broken:
                    raise StoreError(
                        "Storage connection invalidated by transaction cleanup failure"
                    )
                self._conn.execute(finish)
            except BaseException:
                try:
                    for statement in rollback:
                        self._conn.execute(statement)
                except BaseException:
                    # Losing a savepoint makes the whole connection unsafe, including any
                    # caller's outer transaction. Never let its remaining writes commit.
                    self._tx_broken = True
                    try:
                        self._conn.close()
                    except BaseException:
                        pass  # Preserve the original body/commit error even if close fails.
                raise

    def _rows(self, sql: str, args: tuple = ()) -> list[sqlite3.Row]:
        with self.lock:
            if self._tx_broken:
                raise StoreError("Storage connection invalidated by transaction cleanup failure")
            return self._conn.execute(sql, args).fetchall()

    def migrate(self) -> None:
        # executescript is only used during bootstrap, before callers can open transactions.
        with self.lock, self._conn as db:
            db.executescript(SCHEMA)
            for table, column, ddl in (
                ("series", "deleted_at", "TEXT"),
                ("episodes", "deleted_at", "TEXT"),
                ("episodes", "panel_count", "INTEGER NOT NULL DEFAULT 0"),
            ):
                existing = {r[1] for r in db.execute(f"PRAGMA table_info({table})")}
                if column not in existing:
                    db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")
            # v1 had UNIQUE(series_id, episode_order); ordering is now validated in code so that
            # soft-deleted episodes do not block reuse of their slot.
            ddl = db.execute("SELECT sql FROM sqlite_master WHERE name = 'episodes'").fetchone()[0]
            if "UNIQUE(series_id, episode_order)" in ddl.replace("\n", " ").replace("  ", " "):
                db.execute("ALTER TABLE episodes RENAME TO episodes_v1")
                db.executescript(SCHEMA)
                db.execute("""INSERT INTO episodes(id, series_id, title, episode_order, panel_count, created_at,
                              updated_at, deleted_at, payload_json)
                              SELECT id, series_id, title, episode_order, panel_count, created_at, updated_at,
                              deleted_at, payload_json FROM episodes_v1""")
                db.execute("DROP TABLE episodes_v1")
            db.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)",
                (str(SCHEMA_VERSION),),
            )

    # ------------------------------------------------------------------ series
    def create_series(self, series: Series) -> Series:
        with self.tx() as db:
            self._insert_series(db, series)
        return series

    @staticmethod
    def _insert_series(db, series: Series) -> None:
        series.revision = 0
        db.execute(
            """INSERT INTO series(id, title, subtitle, status, created_at, updated_at, deleted_at, payload_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                series.id,
                series.title,
                series.subtitle,
                series.status.value,
                series.created_at,
                series.updated_at,
                series.deleted_at,
                series.model_dump_json(),
            ),
        )

    def assembly_receipt(self, key: str, request_sha: str) -> tuple[Series, Episode] | None:
        """Return the original album before callers read mutable storyboard sources."""
        with self.lock:
            rows = self._rows("SELECT * FROM assembly_receipts WHERE idempotency_key = ?", (key,))
            if not rows:
                return None
            receipt = rows[0]
            if receipt["request_sha"] != request_sha:
                raise Conflict("idempotency key reused with a different assembly request")
            # Receipts intentionally survive deletion: a retry must not recreate a purged album.
            return self.get_series(receipt["series_id"]), self.get_episode(receipt["episode_id"])

    def create_assembly(
        self,
        series: Series,
        episode: Episode,
        *,
        idempotency_key: str | None = None,
        request_sha: str = "",
    ) -> tuple[Series, Episode]:
        """Persist both snapshots and their receipt with a single commit."""
        if episode.series_id != series.id:
            raise ValueError("assembled episode does not belong to the album")
        with self.tx() as db:
            if idempotency_key:
                previous = self.assembly_receipt(idempotency_key, request_sha)
                if previous:
                    return previous
            self._insert_series(db, series)
            self._insert_episode(db, episode)
            if idempotency_key:
                db.execute(
                    "INSERT INTO assembly_receipts(idempotency_key, request_sha, series_id, episode_id) "
                    "VALUES (?, ?, ?, ?)",
                    (idempotency_key, request_sha, series.id, episode.id),
                )
        return series, episode

    def workshop_launch(self, episode_id: str) -> str | None:
        rows = self._rows(
            "SELECT job_id FROM workshop_launch_receipts WHERE episode_id = ?", (episode_id,)
        )
        return rows[0]["job_id"] if rows else None

    def record_workshop_launch(self, episode_id: str, job_id: str) -> None:
        with self.tx() as db:
            db.execute(
                "INSERT INTO workshop_launch_receipts(episode_id, job_id) VALUES (?, ?)",
                (episode_id, job_id),
            )

    def get_series(self, series_id: str, include_deleted: bool = False) -> Series:
        rows = self._rows("SELECT payload_json FROM series WHERE id = ?", (series_id,))
        if not rows:
            raise NotFound(f"series not found: {series_id}")
        series = Series.model_validate_json(rows[0]["payload_json"])
        if series.deleted_at and not include_deleted:
            raise NotFound(f"series is in the trash: {series_id}")
        return series

    def list_series(self, deleted: bool = False) -> list[Series]:
        cond = "deleted_at IS NOT NULL" if deleted else "deleted_at IS NULL"
        rows = self._rows(
            f"SELECT payload_json FROM series WHERE {cond} ORDER BY updated_at DESC, id"
        )
        return [Series.model_validate_json(row["payload_json"]) for row in rows]

    def series_stats(self) -> dict[str, dict]:
        """``series_id → {episodes, panels, adopted, cover, synopsis}`` over live episodes; the
        cover is the first adopted panel of the earliest episode that has one, else the first
        image; the synopsis is the first episode's that has one (the shelf's 简介)."""
        stats: dict[str, dict] = {}
        # Keep one read snapshot without retaining every episode's full payload in memory.
        with self.lock:
            if self._tx_broken:
                raise StoreError("Storage connection invalidated by transaction cleanup failure")
            rows = self._conn.execute(
                """SELECT e.series_id AS sid, e.panel_count AS panels, e.payload_json
                   FROM episodes e
                   WHERE e.deleted_at IS NULL ORDER BY e.series_id, e.episode_order, e.id"""
            )
            for r in rows:
                summary = _episode_summary(r["payload_json"])
                s = stats.setdefault(
                    r["sid"],
                    {
                        "episodes": 0,
                        "panels": 0,
                        "adopted": 0,
                        "cover": None,
                        "any": None,
                        "synopsis": "",
                    },
                )
                s["episodes"] += 1
                s["panels"] += r["panels"] or 0
                s["adopted"] += summary["adopted_count"]
                s["cover"] = s["cover"] or summary["adopted_cover"]
                s["any"] = s["any"] or summary["cover"]
                s["synopsis"] = s["synopsis"] or (summary["synopsis"] or "").strip()
        for s in stats.values():
            s["cover"] = s["cover"] or s.pop("any")
            s.pop("any", None)
        return stats

    def save_series(self, series: Series, *, include_deleted: bool = False) -> Series:
        series.updated_at = now_iso()
        with self.tx() as db:
            # Acquire the SQLite writer before reading a revision; independent
            # store connections must not both upgrade an older read snapshot.
            db.execute("UPDATE series SET id = id WHERE id = ?", (series.id,))
            row = db.execute(
                "SELECT payload_json, deleted_at FROM series WHERE id = ?", (series.id,)
            ).fetchone()
            if row is None or (row["deleted_at"] is not None and not include_deleted):
                raise NotFound(f"series not found: {series.id}")
            # Restored historical documents and competing connections must be
            # ordered by committed storage state, independently of wall time.
            series.revision = json.loads(row["payload_json"]).get("revision", 0) + 1
            cur = db.execute(
                """UPDATE series SET title = ?, subtitle = ?, status = ?, updated_at = ?, deleted_at = ?,
                   payload_json = ? WHERE id = ?""",
                (
                    series.title,
                    series.subtitle,
                    series.status.value,
                    series.updated_at,
                    series.deleted_at,
                    series.model_dump_json(),
                    series.id,
                ),
            )
        if cur.rowcount != 1:
            raise NotFound(f"series not found: {series.id}")
        return series

    def update_series(
        self, series_id: str, fn: Callable[[Series], None], *, include_deleted: bool = False
    ) -> Series:
        with self.tx() as db:
            db.execute("UPDATE series SET id = id WHERE id = ?", (series_id,))
            series = self.get_series(series_id, include_deleted=include_deleted)
            fn(series)
            return self.save_series(
                Series.model_validate(series.model_dump()), include_deleted=include_deleted
            )

    def delete_series(self, series_id: str) -> None:
        """Hard delete (purge).  The API moves things to the trash first, see :mod:`trash`."""
        with self.tx() as db:
            cur = db.execute("DELETE FROM series WHERE id = ?", (series_id,))
        if cur.rowcount != 1:
            raise NotFound(f"series not found: {series_id}")

    # ---------------------------------------------------------------- episodes
    def _check_order(self, db, episode: Episode) -> None:
        clash = db.execute(
            "SELECT id FROM episodes WHERE series_id = ? AND episode_order = ? AND id != ? AND deleted_at IS NULL",
            (episode.series_id, episode.order, episode.id),
        ).fetchone()
        if clash and not episode.deleted_at:
            raise Conflict(f"episode order {episode.order} already used by {clash['id']}")

    def create_episode(self, episode: Episode) -> Episode:
        with self.tx() as db:
            self.get_series(episode.series_id)
            self._check_order(db, episode)
            self._insert_episode(db, episode)
        return episode

    @staticmethod
    def _insert_episode(db, episode: Episode) -> None:
        db.execute(
            """INSERT INTO episodes(id, series_id, title, episode_order, panel_count, created_at, updated_at,
               deleted_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                episode.id,
                episode.series_id,
                episode.title,
                episode.order,
                len(episode.panels),
                episode.created_at,
                episode.updated_at,
                episode.deleted_at,
                episode.model_dump_json(),
            ),
        )

    def next_episode_order(self, series_id: str) -> int:
        rows = self._rows(
            "SELECT MAX(episode_order) AS m FROM episodes WHERE series_id = ? AND deleted_at IS NULL",
            (series_id,),
        )
        return 0 if rows[0]["m"] is None else rows[0]["m"] + 1

    def get_episode(self, episode_id: str, include_deleted: bool = False) -> Episode:
        rows = self._rows("SELECT payload_json FROM episodes WHERE id = ?", (episode_id,))
        if not rows:
            raise NotFound(f"episode not found: {episode_id}")
        episode = Episode.model_validate_json(rows[0]["payload_json"])
        if episode.deleted_at and not include_deleted:
            raise NotFound(f"episode is in the trash: {episode_id}")
        return episode

    def list_episodes(self, series_id: str, deleted: bool = False) -> list[Episode]:
        self.get_series(series_id, include_deleted=deleted)
        cond = "deleted_at IS NOT NULL" if deleted else "deleted_at IS NULL"
        rows = self._rows(
            f"SELECT payload_json FROM episodes WHERE series_id = ? AND {cond} "
            "ORDER BY episode_order, id",
            (series_id,),
        )
        return [Episode.model_validate_json(row["payload_json"]) for row in rows]

    def episode_summaries(
        self, series_id: str, offset: int = 0, limit: int = 50
    ) -> tuple[list[dict], int]:
        """Paged, payload-free listing: a series can hold any number of episodes."""
        self.get_series(series_id)
        total = self._rows(
            "SELECT COUNT(*) AS n FROM episodes WHERE series_id = ? AND deleted_at IS NULL",
            (series_id,),
        )[0]["n"]
        rows = self._rows(
            """SELECT e.id, e.series_id, e.title, e.episode_order, e.panel_count, e.created_at,
                   e.updated_at, e.payload_json
               FROM episodes e WHERE e.series_id = ? AND e.deleted_at IS NULL
               ORDER BY e.episode_order, e.id LIMIT ? OFFSET ?""",
            (series_id, limit, offset),
        )
        items = []
        for r in rows:
            summary = _episode_summary(r["payload_json"])
            items.append(
                {
                    "id": r["id"],
                    "series_id": r["series_id"],
                    "title": r["title"],
                    "order": r["episode_order"],
                    "panel_count": r["panel_count"],
                    "revision": summary["revision"],
                    "adopted_count": summary["adopted_count"],
                    "cover_asset_id": summary["cover"],
                    "created_at": r["created_at"],
                    "updated_at": r["updated_at"],
                }
            )
        return items, total

    def save_episode(self, episode: Episode, expected_revision: int | None = None) -> Episode:
        with self.tx(immediate=True) as db:
            # An episode may carry hundreds of takes. Keep its old payload in SQLite
            # while checking the committed revision and capturing the initial snapshot.
            row = db.execute(
                "SELECT json_extract(payload_json, '$.revision') AS revision "
                "FROM episodes WHERE id = ?",
                (episode.id,),
            ).fetchone()
            if not row:
                raise NotFound(f"episode not found: {episode.id}")
            current = row["revision"] if row["revision"] is not None else 0
            if expected_revision is not None and current != expected_revision:
                raise Conflict(
                    f"episode changed (revision {current}, expected {expected_revision})"
                )
            self._check_order(db, episode)
            if not db.execute(
                "SELECT 1 FROM episode_snapshots WHERE episode_id = ? AND revision = ?",
                (episode.id, current),
            ).fetchone():
                # First save since the snapshot table exists: keep the state we are replacing too.
                db.execute(
                    "INSERT INTO episode_snapshots(episode_id, revision, created_at, payload_json) "
                    "SELECT id, ?, ?, payload_json FROM episodes WHERE id = ?",
                    (current, now_iso(), episode.id),
                )
            episode.updated_at = now_iso()
            episode.revision = current + 1
            payload = episode.model_dump_json()
            db.execute(
                """UPDATE episodes SET title = ?, episode_order = ?, panel_count = ?, updated_at = ?, deleted_at = ?,
                   payload_json = ? WHERE id = ?""",
                (
                    episode.title,
                    episode.order,
                    len(episode.panels),
                    episode.updated_at,
                    episode.deleted_at,
                    payload,
                    episode.id,
                ),
            )
            db.execute(
                "INSERT OR REPLACE INTO episode_snapshots(episode_id, revision, created_at, payload_json) "
                "VALUES (?, ?, ?, ?)",
                (episode.id, episode.revision, episode.updated_at, payload),
            )
            db.execute(
                "DELETE FROM episode_snapshots WHERE episode_id = ? AND revision NOT IN "
                "(SELECT revision FROM episode_snapshots WHERE episode_id = ? "
                "ORDER BY revision DESC LIMIT ?)",
                (episode.id, episode.id, SNAPSHOT_LIMIT),
            )
        return episode

    def apply_episode_delivery(self, episode_id, delivery_id, result_sha, fn):
        """Save a result and its receipt together; replay returns the original value unchanged."""
        with self.tx(immediate=True) as db:
            row = db.execute(
                "SELECT * FROM delivery_receipts WHERE delivery_id = ?", (delivery_id,)
            ).fetchone()
            if row:
                if row["result_sha"] != result_sha or row["episode_id"] != episode_id:
                    raise Conflict("delivery id reused with a different result")
                return json.loads(row["value_json"]), False
            episode = self.get_episode(episode_id)
            value = fn(episode)
            payload = json.dumps(value, ensure_ascii=False, allow_nan=False)
            self.save_episode(Episode.model_validate(episode.model_dump()))
            db.execute(
                "INSERT INTO delivery_receipts VALUES (?, ?, ?, ?, ?)",
                (delivery_id, episode_id, result_sha, payload, now_iso()),
            )
            return value, True

    def episode_snapshots(self, episode_id: str) -> list[tuple[int, str, Episode]]:
        """Saved states, newest first: ``(revision, created_at, episode)``."""
        rows = self._rows(
            "SELECT revision, created_at, payload_json FROM episode_snapshots "
            "WHERE episode_id = ? ORDER BY revision DESC",
            (episode_id,),
        )
        return [
            (r["revision"], r["created_at"], Episode.model_validate_json(r["payload_json"]))
            for r in rows
        ]

    def episode_snapshot(self, episode_id: str, revision: int) -> tuple[str, Episode] | None:
        """Read one saved episode state by its composite key without decoding its history."""
        rows = self._rows(
            "SELECT created_at, payload_json FROM episode_snapshots "
            "WHERE episode_id = ? AND revision = ?",
            (episode_id, revision),
        )
        if not rows:
            return None
        row = rows[0]
        return row["created_at"], Episode.model_validate_json(row["payload_json"])

    def episode_revision(self, episode_id: str) -> int:
        """The live revision without decoding the episode's artwork and take metadata."""
        rows = self._rows(
            "SELECT json_extract(payload_json, '$.revision') AS revision "
            "FROM episodes WHERE id = ? AND deleted_at IS NULL",
            (episode_id,),
        )
        if not rows:
            raise NotFound(f"episode not found: {episode_id}")
        return rows[0]["revision"] or 0

    def panel_snapshots(self, episode_id: str, panel_id: str) -> Iterator[PanelSnapshot]:
        """Project one panel, its primary selection and its layers before decoding in Python."""
        rows = self._rows(
            """
            SELECT s.revision, s.created_at, p.value AS panel,
                   (SELECT json_extract(t.value, '$.id', '$.asset_id')
                      FROM json_each(s.payload_json, '$.takes') AS t
                     WHERE json_extract(t.value, '$.panel_id') = ?2
                       AND json_extract(t.value, '$.variant_id') IS NULL
                       AND json_extract(t.value, '$.status') = 'adopted'
                     LIMIT 1) AS selection,
                   (SELECT b.value FROM json_each(s.payload_json, '$.strip.panel_boxes') AS b
                     WHERE b.key = ?2 LIMIT 1) AS panel_box,
                   (SELECT json_group_array(json(l.value))
                      FROM json_each(s.payload_json, '$.strip.lettering') AS l
                     WHERE json_extract(l.value, '$.panel_id') = ?2) AS lettering
              FROM episode_snapshots AS s
              JOIN episodes AS e ON e.id = s.episode_id
              JOIN json_each(s.payload_json, '$.panels') AS p
             WHERE s.episode_id = ?1 AND json_extract(p.value, '$.id') = ?2
               AND json_extract(s.payload_json, '$.id') = e.id
               AND json_extract(s.payload_json, '$.series_id') = e.series_id
               AND json_extract(s.payload_json, '$.revision') = s.revision
             ORDER BY s.revision DESC
            """,
            (episode_id, panel_id),
        )
        for row in rows:
            take_id, asset_id = json.loads(row["selection"]) if row["selection"] else (None, None)
            yield PanelSnapshot(
                row["revision"],
                row["created_at"],
                Panel.model_validate_json(row["panel"]),
                take_id,
                asset_id,
                json.loads(row["lettering"]),
                tuple(json.loads(row["panel_box"])) if row["panel_box"] else None,
            )

    def update_episode(
        self,
        episode_id: str,
        fn: Callable[[Episode], object],
        expected_revision: int | None = None,
        include_deleted: bool = False,
    ) -> Episode:
        """Atomic read-modify-write.  ``fn`` mutates the episode in place; the result is re-validated."""
        with self.tx(immediate=True):
            episode = self.get_episode(episode_id, include_deleted=include_deleted)
            base_revision = episode.revision
            if expected_revision is not None and base_revision != expected_revision:
                raise Conflict(
                    f"episode changed (revision {base_revision}, expected {expected_revision})"
                )
            fn(episode)
            episode = Episode.model_validate(episode.model_dump())
            return self.save_episode(episode, base_revision)

    def delete_episode(self, episode_id: str) -> None:
        with self.tx() as db:
            cur = db.execute("DELETE FROM episodes WHERE id = ?", (episode_id,))
        if cur.rowcount != 1:
            raise NotFound(f"episode not found: {episode_id}")

    # --------------------------------------------------------------- documents
    def put_doc(self, doc: T) -> T:
        kind = next(k for k, cls in DOC_KINDS.items() if isinstance(doc, cls))
        if hasattr(doc, "updated_at"):
            doc.updated_at = now_iso()
        name = getattr(doc, "name", "")
        with self.tx() as db:
            db.execute(
                """INSERT INTO documents(kind, id, name, updated_at, payload_json) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(kind, id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at,
                   payload_json = excluded.payload_json""",
                (kind, doc.id, name, now_iso(), doc.model_dump_json()),
            )
        return doc

    def get_doc(self, kind: str, doc_id: str) -> BaseModel:
        rows = self._rows(
            "SELECT payload_json FROM documents WHERE kind = ? AND id = ?", (kind, doc_id)
        )
        if not rows:
            raise NotFound(f"{kind} not found: {doc_id}")
        return DOC_KINDS[kind].model_validate_json(rows[0]["payload_json"])

    def touch_api_token(self, token_id: str, secret_hash: str, used_at: str) -> bool:
        """Update activity on the same live credential; never recreate a revoked document."""
        with self.tx() as db:
            cursor = db.execute(
                """UPDATE documents
                   SET payload_json = json_set(payload_json, '$.last_used_at', ?)
                   WHERE kind = 'api_token' AND id = ?
                     AND json_extract(payload_json, '$.secret_hash') = ?""",
                (used_at, token_id, secret_hash),
            )
        return cursor.rowcount == 1

    def list_docs(self, kind: str) -> list[BaseModel]:
        rows = self._rows(
            "SELECT payload_json FROM documents WHERE kind = ? ORDER BY name, id", (kind,)
        )
        docs = [DOC_KINDS[kind].model_validate_json(r["payload_json"]) for r in rows]
        return [d for d in docs if not getattr(d, "deleted_at", None)]

    def delete_doc(self, kind: str, doc_id: str) -> None:
        with self.tx() as db:
            cur = db.execute("DELETE FROM documents WHERE kind = ? AND id = ?", (kind, doc_id))
        if cur.rowcount != 1:
            raise NotFound(f"{kind} not found: {doc_id}")

    # ------------------------------------------------------------------ assets
    def put_asset(self, asset: Asset) -> Asset:
        with self.tx() as db:
            db.execute(
                """INSERT OR IGNORE INTO assets(id, mime, size, width, height, source, filename, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    asset.id,
                    asset.mime,
                    asset.size,
                    asset.width,
                    asset.height,
                    asset.source,
                    asset.filename,
                    asset.created_at,
                ),
            )
        return self.get_asset(asset.id)

    def get_asset(self, asset_id: str) -> Asset:
        rows = self._rows("SELECT * FROM assets WHERE id = ?", (asset_id,))
        if not rows:
            raise NotFound(f"asset not found: {asset_id}")
        return Asset(**dict(rows[0]))

    def asset_ids(self) -> set[str]:
        return {r["id"] for r in self._rows("SELECT id FROM assets")}

    def forget_asset(self, asset_id: str) -> None:
        with self.tx() as db:
            db.execute("DELETE FROM assets WHERE id = ?", (asset_id,))
