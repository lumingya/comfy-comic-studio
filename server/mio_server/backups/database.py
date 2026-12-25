"""Core schema validation and deterministic workspace heads, without executing imported SQL."""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from itertools import groupby
from pathlib import Path

from ..assets import MIME_EXT, AssetStore
from ..checkpoints.models import Checkpoint
from ..checkpoints.service import head_of
from ..checkpoints.validation import assets_for
from ..jobs.dag import validate as validate_dag
from ..jobs.executors import ExecutorRef
from ..jobs.publication import FORMAT, result_sha
from ..jobs.types import ITEM_STATES, ItemSpec, JobError
from ..jobs.types import SCHEMA as JOB_SCHEMA
from ..models import Episode, Series
from ..render_models import Asset
from ..storage import DOC_KINDS, SCHEMA, SCHEMA_VERSION

STORE_COLUMNS = {
    "meta": "key value",
    "series": "id title subtitle status created_at updated_at deleted_at payload_json",
    "episodes": "id series_id title episode_order panel_count created_at updated_at deleted_at payload_json",
    "documents": "kind id name updated_at payload_json",
    "assets": "id mime size width height source filename created_at",
    "episode_snapshots": "episode_id revision created_at payload_json",
    "panel_deletions": "episode_id prior_revision panel_ids_json",
    "assembly_receipts": "idempotency_key request_sha series_id episode_id",
    "workshop_launch_receipts": "episode_id job_id",
    "delivery_receipts": "delivery_id episode_id result_sha value_json created_at",
    "work_checkpoints": "id series_id created_at summary_json payload_json",
    "kit_receipts": "key sha result_json",
}
JOB_COLUMNS = {
    "job_executor_bindings": "job_id kind source digest",
    "jobs": "id kind title state idempotency_key snapshot_json snapshot_sha window priority failure_limit paused blocked canceled owner error created updated has_dependencies max_retries",
    "job_items": "job_id idx state resource group_key instances label input_json updated epoch attempts sent upstream instance_id started finished error_json result_json depends_on bound_input_json auto_retries retry_after",
    "job_events": "seq job_id idx type data_json at",
    "job_deliveries": "job_id idx attempt state result_sha result_json created updated error",
    "state_leases": "endpoint token job_id idx epoch base_url data_json",
}
OPTIONAL = {
    "work_checkpoints",
    "kit_receipts",
    "workshop_launch_receipts",
    "sqlite_sequence",
    "panel_deletions",
}
JOB_ID = re.compile(r"job_[0-9a-f]{1,60}")
EXPORT_FILE = re.compile(r"[0-9]{1,19}-[0-9]{1,19}\.bin")


def _job_id(value):
    if not isinstance(value, str) or not JOB_ID.fullmatch(value):
        raise ValueError("backup contains an invalid job identifier")


def _validate_job_ids(store_db, jobs_db):
    for (identifier,) in jobs_db.execute("SELECT id FROM jobs"):
        _job_id(identifier)
    for table in JOB_COLUMNS:
        if table == "jobs":
            continue
        for (identifier,) in jobs_db.execute(f'SELECT job_id FROM "{table}"'):
            _job_id(identifier)
    if "workshop_launch_receipts" in tables(store_db):
        for (identifier,) in store_db.execute("SELECT job_id FROM workshop_launch_receipts"):
            _job_id(identifier)
    for table in ("job_items", "job_deliveries"):
        for (raw,) in jobs_db.execute(
            f'SELECT i.result_json FROM "{table}" i JOIN jobs j ON j.id = i.job_id '
            "WHERE j.kind = 'export.render' AND i.result_json IS NOT NULL"
        ):
            result = json.loads(raw)
            name = result.get("file") if isinstance(result, dict) else None
            if not isinstance(name, str) or not EXPORT_FILE.fullmatch(name):
                raise ValueError("backup contains an invalid export result filename")


def readonly(path: Path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA trusted_schema = OFF")
    return db


def tables(db) -> set[str]:
    return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def validate_schema(db, expected) -> None:
    if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        raise ValueError("backup database integrity check failed")
    reference = sqlite3.connect(":memory:")
    try:
        reference.executescript(SCHEMA if expected is STORE_COLUMNS else JOB_SCHEMA)
        if expected is STORE_COLUMNS:
            reference.executescript(
                "CREATE TABLE work_checkpoints (id TEXT PRIMARY KEY, series_id TEXT NOT NULL, "
                "created_at TEXT NOT NULL, summary_json TEXT NOT NULL, payload_json TEXT NOT NULL);"
                "CREATE INDEX idx_work_checkpoints_series ON work_checkpoints(series_id, created_at DESC);"
                "CREATE TABLE kit_receipts (key TEXT PRIMARY KEY, sha TEXT NOT NULL, result_json TEXT NOT NULL);"
            )
        known = {
            (row[0], row[1]): re.sub(r"\s+", "", row[2] or "").lower()
            for row in reference.execute("SELECT type, name, sql FROM sqlite_master")
        }
    finally:
        reference.close()
    for kind, name, sql in db.execute("SELECT type, name, sql FROM sqlite_master"):
        if (kind, name) not in known or known[kind, name] != re.sub(r"\s+", "", sql or "").lower():
            raise ValueError("backup database contains executable or unsupported schema")
    actual = tables(db)
    if actual - set(expected) - OPTIONAL or set(expected) - OPTIONAL - actual:
        raise ValueError("backup database schema is not supported by this version")
    for table in actual - {"sqlite_sequence"}:
        if table not in expected:
            raise ValueError("backup database contains an unsupported table")
        columns = {row[1] for row in db.execute(f'PRAGMA table_info("{table}")')}
        if columns != set(expected[table].split()):
            raise ValueError(f"backup database has unsupported columns: {table}")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError("backup database contains broken foreign keys")


def _canonical(value: dict) -> bytes:
    # UTF-8 has the same lexical order as Unicode, without retaining four-byte strings
    # for the whole table just because a single character is outside the BMP.
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def _head_row(table: str, columns: list[str], row: sqlite3.Row) -> bytes:
    value = dict(zip(columns, row))
    for column in columns:
        if column.endswith("_json") and value[column] is not None:
            value[column] = json.loads(value[column])
    if table == "documents" and value["kind"] in {"api_token", "workshop_queue"}:
        value.pop("updated_at", None)
        value["payload_json"].pop("updated_at", None)
        value["payload_json"].pop("last_used_at", None)
    return _canonical(value)


def _ordered_head_rows(db, table, fields):
    """Keep only small sort keys and the full rows tied on the same canonical prefix."""
    rows = db.execute(f'SELECT * FROM "{table}"')
    columns = [item[0] for item in rows.description]
    if "payload_json" not in columns or set(columns) != set(fields.split()):
        yield from sorted(_head_row(table, columns, row) for row in rows)
        return
    rows.close()

    # Every field preceding payload_json in these documents is a scalar. Encode the
    # literal JSON prefix (including the comma) so 1, 10, quotes and non-ASCII IDs
    # compare exactly like the complete rows used by existing restore plans.
    names = [name for name in sorted(fields.split()) if name < "payload_json"]
    keys = []
    for row in db.execute(f'SELECT rowid, {", ".join(names)} FROM "{table}"'):
        prefix = _canonical(dict(zip(names, row[1:])))[:-1] + b","
        keys.append((prefix, row[0]))
    keys.sort()
    fetch = f'SELECT * FROM "{table}" WHERE rowid = ?'
    for _, group in groupby(keys, key=lambda item: item[0]):
        yield from sorted(
            _head_row(table, columns, db.execute(fetch, (row_id,)).fetchone())
            for _, row_id in group
        )


def logical_head(store_db, jobs_db) -> str:
    digest = hashlib.sha256()
    for label, db, expected in (("store", store_db, STORE_COLUMNS), ("jobs", jobs_db, JOB_COLUMNS)):
        # Pin each database while looking up the sorted rowids, including when called
        # from a reader with an existing transaction or from the read-only startup path.
        db.execute("SAVEPOINT mio_backup_head")
        try:
            for table in sorted(tables(db) - {"sqlite_sequence"}):
                if table not in expected:
                    raise ValueError("workspace contains tables not supported by workspace backup")
                if (
                    table in OPTIONAL
                    and not db.execute(f'SELECT 1 FROM "{table}" LIMIT 1').fetchone()
                ):
                    continue
                digest.update(f"{label}:{table}\n".encode())
                for value in _ordered_head_rows(db, table, expected[table]):
                    digest.update(value)
                    digest.update(b"\n")
        finally:
            db.execute("RELEASE SAVEPOINT mio_backup_head")
    return digest.hexdigest()


def validate_databases(store_db, jobs_db) -> tuple[dict, dict[str, Asset]]:
    validate_schema(store_db, STORE_COLUMNS)
    validate_schema(jobs_db, JOB_COLUMNS)
    _validate_job_ids(store_db, jobs_db)
    for job in jobs_db.execute("SELECT id, has_dependencies FROM jobs"):
        items = jobs_db.execute(
            "SELECT idx, depends_on, bound_input_json FROM job_items WHERE job_id = ? ORDER BY idx",
            (job["id"],),
        ).fetchall()
        if [row["idx"] for row in items] != list(range(len(items))):
            raise ValueError("backup contains non-contiguous job item indexes")
        try:
            dependencies = validate_dag(
                [ItemSpec(input={}, depends_on=json.loads(row["depends_on"])) for row in items]
            )
        except JobError as exc:
            raise ValueError(f"backup contains invalid job dependencies: {exc}") from None
        if bool(job["has_dependencies"]) != any(dependencies):
            raise ValueError("backup job dependency flag does not match its items")
        if any(
            row["bound_input_json"] is not None
            and not isinstance(json.loads(row["bound_input_json"]), dict)
            for row in items
        ):
            raise ValueError("backup contains invalid bound job input")
    version = store_db.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
    if not version or int(version[0]) != SCHEMA_VERSION:
        raise ValueError("backup was made for a different workspace schema")
    references: set[str] = set()
    publication_assets = {}

    def walk(value, key="", diagnostic=frozenset()):
        if isinstance(value, dict):
            for child_key, child in value.items():
                walk(child, child_key, diagnostic)
        elif isinstance(value, list):
            for child in value:
                walk(child, key, diagnostic)
        elif (
            isinstance(value, str)
            and value
            and key
            in {
                "asset_id",
                "cover_asset_id",
                "mask_asset_id",
                "$asset",
                "asset_ids",
            }
        ):
            panel_placeholder = value.startswith("__panel_ref:") and value.endswith("__")
            if (
                value not in diagnostic
                and not panel_placeholder
                and (key != "$asset" or value not in {"__previous__", "__cloud_source__"})
            ):
                references.add(value)

    for table, model in (("series", Series), ("episodes", Episode), ("episode_snapshots", Episode)):
        for row in store_db.execute(f"SELECT * FROM {table}"):
            raw = row["payload_json"]
            value = model.model_validate_json(raw)
            if isinstance(value, Episode):
                for take in value.takes:
                    if take.job_id is not None:
                        _job_id(take.job_id)
            if table == "series" and (
                value.id != row["id"]
                or value.title != row["title"]
                or value.deleted_at != row["deleted_at"]
            ):
                raise ValueError("backup series indexes do not match their document")
            if table == "episodes" and (
                value.id != row["id"]
                or value.series_id != row["series_id"]
                or value.order != row["episode_order"]
                or value.deleted_at != row["deleted_at"]
            ):
                raise ValueError("backup episode indexes do not match their document")
            if table == "episode_snapshots" and (
                value.id != row["episode_id"] or value.revision != row["revision"]
            ):
                raise ValueError("backup history indexes do not match their document")
            walk(value.model_dump(mode="json"))
    for kind, identifier, raw in store_db.execute("SELECT kind, id, payload_json FROM documents"):
        if kind not in DOC_KINDS:
            raise ValueError("backup contains an unsupported document kind")
        value = DOC_KINDS[kind].model_validate_json(raw)
        if value.id != identifier:
            raise ValueError("backup document ID does not match its index")
        data = value.model_dump(mode="json")
        walk(data)
        if kind == "settings" and any(state.enabled for state in value.extensions.values()):
            raise ValueError("restored extensions must be disabled")
        if kind in {"instance", "webhook"} and value.enabled:
            raise ValueError("restored external connections must be disabled")
        if kind == "workshop_queue" and (not value.paused or value.active or value.active_job):
            raise ValueError("restored workshop queue must be paused")
    count = 0
    if "work_checkpoints" in tables(store_db):
        for (raw,) in store_db.execute("SELECT payload_json FROM work_checkpoints"):
            checkpoint = Checkpoint.model_validate_json(raw)
            if checkpoint.head != head_of(checkpoint.snapshot) or set(
                checkpoint.asset_ids
            ) != assets_for(checkpoint.snapshot):
                raise ValueError("backup contains a corrupt checkpoint")
            references.update(checkpoint.asset_ids)
            count += 1
    if jobs_db.execute(
        "SELECT 1 FROM job_items WHERE state IN ('pending','running','uncertain')"
    ).fetchone():
        raise ValueError("backup contains active or uncertain jobs")
    if (
        jobs_db.execute(
            "SELECT 1 FROM job_deliveries WHERE state IN ('pending', 'publishing')"
        ).fetchone()
        or jobs_db.execute("SELECT 1 FROM state_leases").fetchone()
    ):
        raise ValueError("backup contains unresolved results or endpoint state")
    if store_db.execute(
        "SELECT 1 FROM episodes WHERE deleted_at IS NULL GROUP BY series_id, episode_order HAVING COUNT(*) > 1"
    ).fetchone():
        raise ValueError("backup contains duplicate live episode orders")
    for (state,) in jobs_db.execute("SELECT DISTINCT state FROM job_items"):
        if state not in ITEM_STATES:
            raise ValueError("backup contains unknown job states")
    for row in jobs_db.execute(
        "SELECT b.kind, b.source, b.digest, j.kind AS job_kind "
        "FROM job_executor_bindings b JOIN jobs j ON j.id = b.job_id"
    ):
        ExecutorRef(kind=row["kind"], source=row["source"], digest=row["digest"])
        if row["kind"] != row["job_kind"]:
            raise ValueError("backup executor identity does not match its task kind")
    discarded_results = {}
    for row in jobs_db.execute("SELECT * FROM job_deliveries"):
        document = json.loads(row["result_json"])
        diagnostic_assets = set()
        if row["state"] == "discarded":
            key = row["job_id"], row["idx"], row["result_sha"]
            discarded_results.setdefault(key, {})[row["attempt"]] = diagnostic_assets
        else:
            walk(document)
        if result_sha(document) == row["result_sha"]:
            continue
        if (
            not isinstance(document, dict)
            or document.get("format") != FORMAT
            or document.get("publication_sha")
            != result_sha(
                {key: value for key, value in document.items() if key != "publication_sha"}
            )
            or result_sha(document.get("result")) != row["result_sha"]
        ):
            raise ValueError("backup contains an invalid result publication")
        owner = document.get("owner", {})
        if not isinstance(owner, dict) or not isinstance(document.get("artifacts"), list):
            raise ValueError("backup contains an invalid publication manifest")
        if any(
            owner.get(key) != row[column]
            for key, column in (("job_id", "job_id"), ("idx", "idx"), ("attempt", "attempt"))
        ):
            raise ValueError("backup result publication has a different owner")
        for raw in document["artifacts"]:
            asset = AssetStore.manifest(raw)
            publication_assets[asset.id] = asset
            if row["state"] == "discarded":
                diagnostic_assets.add(asset.id)
            else:
                references.add(asset.id)
    for table in ("jobs", "job_items"):
        columns = [
            col[1]
            for col in jobs_db.execute(f'PRAGMA table_info("{table}")')
            if col[1].endswith("_json")
        ]
        for row in jobs_db.execute(f'SELECT * FROM "{table}"'):
            discarded = None
            if table == "job_items" and row["result_json"] is not None:
                digest = result_sha(json.loads(row["result_json"]))
                attempts = discarded_results.get((row["job_id"], row["idx"], digest), {})
                source = max((a for a in attempts if a <= row["attempts"]), default=None)
                discarded = attempts.get(source)
            for column in columns:
                if row[column] is None:
                    continue
                value = json.loads(row[column])
                # A failed retry may still carry the previous attempt's exact result.
                # Match its actual discarded source, never a future or unrelated attempt.
                # Inputs, snapshots and unmatched item results remain strong references.
                if discarded is not None and column == "result_json":
                    continue
                walk(
                    value,
                    diagnostic=discarded
                    if discarded is not None and column == "error_json"
                    else frozenset(),
                )
    assets = {}
    for row in store_db.execute("SELECT * FROM assets"):
        asset = Asset.model_validate(dict(row))
        if not re.fullmatch(r"[0-9a-f]{64}", asset.id) or asset.size < 0:
            raise ValueError("backup contains an invalid asset")
        assets[f"assets/{asset.id[:2]}/{asset.id}.{MIME_EXT.get(asset.mime, 'bin')}"] = asset
    if not references <= {asset.id for asset in assets.values()}:
        raise ValueError("backup references missing asset metadata")
    for asset in assets.values():
        expected = publication_assets.get(asset.id)
        if expected and any(
            getattr(asset, key) != getattr(expected, key)
            for key in ("mime", "size", "width", "height")
        ):
            raise ValueError("backup result publication metadata does not match its artifact")
    return {
        "series_count": store_db.execute("SELECT COUNT(*) FROM series").fetchone()[0],
        "episode_count": store_db.execute("SELECT COUNT(*) FROM episodes").fetchone()[0],
        "asset_count": len(assets),
        "checkpoint_count": count,
        "job_count": jobs_db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0],
    }, assets
