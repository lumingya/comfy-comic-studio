"""Unified job engine (ROADMAP §6.2), replacing the legacy mio_jobs / production queue pair.

Safety semantics inherited from the legacy paid-request engine:

* **Immutable snapshot** – a job's inputs are frozen (with a sha256) at submit time; later edits to
  panels never change what an already queued job sends.
* **Idempotency** – ``submit`` with the same key and the same snapshot returns the existing job;
  the same key with a different snapshot is a conflict.  A double click never double-submits.
* **Epochs** – every claim / stop bumps the item epoch.  A worker that returns after its item was
  stopped or re-queued is *stale*: its result is logged but never applied.
* **uncertain** – only an explicit channel policy may resubmit a matching ambiguous failure.
  Independent draft panels and ready DAG branches can continue. The unresolved item awaits
  reconciliation (e.g. Comfy history lookup), a failure decision, or an explicit resubmit.
* **Bounded retries** – only eligible failures use the frozen retry budget. A failure limit
  counts exhausted items and pauses the job.
* **Stop** – ``cancel`` signals running work and calls the executor's ``abort`` (Comfy:
  interrupt / delete from queue). A result already being committed finishes first; a stop
  that wins the commit guard prevents result application. Other jobs remain independent.
* **Restart recovery** – items found ``running`` on start-up become ``uncertain``; executors with a
  ``reconcile`` hook can confirm them from upstream records without resubmitting.
* **Lease** – one engine per database file (OS file lock).
"""

from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import threading
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from typing import Callable

from ..registry import Registry
from .dag import validate as validate_dag
from .delivery import DeliveryRuntime
from .dependencies import ReferenceCache
from .executors import ExecutorRuntime, ExecutorView
from .lease import FileLease
from .operations import OperationRuntime, operation_serialized
from .pool import InstanceSlot, ResourcePool
from .publication import PublicationRuntime
from .runtime import UNCONFIRMED_RETRY, EngineRuntime
from .state_leases import StateLeases
from .types import (  # noqa: F401  (re-exported)
    ITEM_STATES,
    SCHEMA,
    TERMINAL,
    Canceled,
    ExecError,
    Executor,
    ItemContext,
    ItemSpec,
    JobConflict,
    JobError,
    JobItemChanged,
    JobNotFound,
    canonical,
)

log = logging.getLogger("mio.jobs")


def _item_counts(by_state: dict[str, int], sent_canceled: int) -> dict[str, int]:
    """A finished queue can have skipped or canceled work that produced no result."""
    return {
        "total": sum(by_state.values()),
        "done": by_state.get("complete", 0),
        "skipped": by_state.get("skipped", 0),
        "canceled_count": by_state.get("canceled", 0),
        "sent_canceled": sent_canceled,
        "failed": by_state.get("failed", 0),
        "uncertain": by_state.get("uncertain", 0),
    }


class JobEngine(
    ExecutorRuntime, OperationRuntime, DeliveryRuntime, PublicationRuntime, EngineRuntime
):
    def __init__(
        self,
        path: str | Path = ":memory:",
        pool: ResourcePool | None = None,
        autostart: bool = True,
        poll: float = 0.2,
        max_workers: int = 8,
        retry_backoff: float = 1.0,
    ):
        self.path = str(path)
        self.pool = pool or ResourcePool()
        self.registry = Registry()
        self.executors = ExecutorView(self)
        self.catalog_loading = False
        self.artifact_store = None
        self.retry_backoff = max(0.0, float(retry_backoff))
        # Domain checks run on workers before an executor can send a request.
        self.before_execute: Callable[[ItemContext], dict | None] | None = None
        # Inspect the pre-retry state while holding the engine lock, before resetting any item.
        self.before_retry: Callable[[dict, list[int]], None] | None = None
        self.lock = threading.RLock()
        self._schedule_cursor: tuple | None = None
        self._dependency_cache = ReferenceCache()
        self._operation_lock = threading.RLock()
        self._job_guards: dict[str, tuple[threading.RLock, int]] = {}
        self._applying_jobs: set[str] = set()
        self._callback_context = threading.local()
        self.wake = threading.Event()
        self.closed = False
        self.poll = poll
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        with ExitStack() as startup:
            self.lease = FileLease(self.path + ".lease") if self.path != ":memory:" else None
            if self.lease:
                startup.callback(self.lease.release)
            self.db = sqlite3.connect(self.path, check_same_thread=False, timeout=10)
            startup.callback(self.db.close)
            self.db.row_factory = sqlite3.Row
            self.db.execute("PRAGMA foreign_keys = ON")
            with self.db:
                self.db.executescript(SCHEMA)
                # Existing workspaces retain frozen inputs and ownership receipts.
                columns = {r[1] for r in self.db.execute("PRAGMA table_info(job_items)")}
                if "depends_on" not in columns:
                    self.db.execute(
                        "ALTER TABLE job_items ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'"
                    )
                if "bound_input_json" not in columns:
                    self.db.execute("ALTER TABLE job_items ADD COLUMN bound_input_json TEXT")
                if "auto_retries" not in columns:
                    self.db.execute(
                        "ALTER TABLE job_items ADD COLUMN auto_retries INTEGER NOT NULL DEFAULT 0"
                    )
                if "retry_after" not in columns:
                    self.db.execute("ALTER TABLE job_items ADD COLUMN retry_after REAL")
                job_columns = {r[1] for r in self.db.execute("PRAGMA table_info(jobs)")}
                if "has_dependencies" not in job_columns:
                    self.db.execute(
                        "ALTER TABLE jobs ADD COLUMN has_dependencies INTEGER NOT NULL DEFAULT 0"
                    )
                    self.db.execute(
                        "UPDATE jobs SET has_dependencies = EXISTS (SELECT 1 FROM job_items i "
                        "WHERE i.job_id = jobs.id AND i.depends_on != '[]')"
                    )
                if "max_retries" not in job_columns:
                    self.db.execute(
                        "ALTER TABLE jobs ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 0"
                    )
            self.running: dict[tuple[str, int], ItemContext] = {}
            self.listeners: list[Callable[[dict], None]] = []
            self.workers = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="mio-job")
            startup.callback(self.workers.shutdown, wait=True, cancel_futures=True)
            startup.callback(self._stop_failed_start)
            self.state_leases = StateLeases(self)
            self._recover()
            self.thread = threading.Thread(target=self._loop, name="mio-job-scheduler", daemon=True)
            if autostart:
                self.thread.start()
            startup.pop_all()

    def _stop_failed_start(self) -> None:
        """Bootstrap can fail before close()'s required fields exist."""
        self.closed = True
        self.wake.set()
        thread = getattr(self, "thread", None)
        if thread is not None and thread.is_alive():
            thread.join(timeout=5)

    # ================================================================= lifecycle
    def start(self) -> None:
        if not self.thread.is_alive() and not self.closed:
            self.thread.start()

    def close(self, wait: bool = True) -> None:
        if self.closed:
            return
        self.closed = True
        self.wake.set()
        with self.lock:
            for ctx in list(self.running.values()):
                ctx.cancelled.set()
        if self.thread.is_alive():
            self.thread.join(timeout=5)
        self.workers.shutdown(wait=wait, cancel_futures=True)
        with self.lock:
            self._dependency_cache.clear()
            self.db.close()
        if self.lease:
            self.lease.release()

    def _recover(self) -> None:
        now = time.time()
        with self.lock, self.db:
            rows = self.db.execute(
                "SELECT job_id, idx, upstream, sent, error_json "
                "FROM job_items WHERE state = 'running'"
            ).fetchall()
            interrupted = set()
            for r in rows:
                error = {
                    "kind": "result_unconfirmed",
                    "message": "服务中断时这一项正在执行。先核对上游结果，确认后再决定是否重新提交。",
                    "upstream": r["upstream"],
                }
                state = (
                    "uncertain"
                    if r["sent"]
                    or self.state_leases.get(r["job_id"], r["idx"])
                    or self._pending_delivery(r["job_id"], r["idx"])
                    else "pending"
                )
                # An interrupted retry before its own send can resume the same authorized
                # attempt. Restore the earlier risk on the pending item for the next claim.
                self.db.execute(
                    "UPDATE job_items SET state = ?, error_json = ?, sent = ?, "
                    "epoch = epoch + 1, updated = ? "
                    "WHERE job_id = ? AND idx = ?",
                    (
                        state,
                        json.dumps(error, ensure_ascii=False) if state == "uncertain" else None,
                        int(r["sent"] or r["error_json"] == UNCONFIRMED_RETRY),
                        now,
                        r["job_id"],
                        r["idx"],
                    ),
                )
                if r["sent"]:
                    interrupted.add(r["job_id"])
                self._event(
                    r["job_id"],
                    r["idx"],
                    "recovered",
                    {"state": state, "upstream": r["upstream"], "sent": bool(r["sent"])},
                )
            affected = {r["job_id"] for r in rows}
            affected.update(
                row[0]
                for row in self.db.execute(
                    "SELECT DISTINCT job_id FROM job_items WHERE state = 'pending'"
                )
            )
            for job_id in affected:
                self._aggregate(job_id, check_limit=job_id in interrupted)

    # ================================================================== public API
    @operation_serialized
    def submit(
        self,
        kind: str,
        items: list[ItemSpec],
        snapshot: dict | None = None,
        *,
        title: str = "",
        idempotency_key: str | None = None,
        window: int = 1,
        priority: int = 0,
        failure_limit: int = 3,
        max_retries: int = 0,
        owner: str = "",
        paused: bool = False,
    ) -> dict:
        if self.catalog_loading:
            raise JobConflict("tasks cannot be submitted while extension activation is in progress")
        if not items:
            raise JobError("a job needs at least one item")
        if idempotency_key == "":
            idempotency_key = None
        prerequisites = validate_dag(items)
        snapshot = snapshot or {}
        body = {
            "kind": kind,
            "snapshot": snapshot,
            "items": [
                {
                    "input": i.input,
                    "resource": i.resource,
                    "group": i.group,
                    "instances": list(i.instances),
                    **({"depends_on": list(prerequisites[idx])} if prerequisites[idx] else {}),
                }
                for idx, i in enumerate(items)
            ],
        }
        sha = hashlib.sha256(canonical(body).encode()).hexdigest()
        now = time.time()
        with self.lock, self.db:
            if idempotency_key:
                row = self.db.execute(
                    "SELECT id, snapshot_sha FROM jobs WHERE idempotency_key = ?",
                    (idempotency_key,),
                ).fetchone()
                if row:
                    if row["snapshot_sha"] != sha:
                        raise JobConflict("idempotency key reused with a different payload")
                    return self.get(row["id"])
            job_id = "job_" + uuid.uuid4().hex[:16]
            binding = self.current_executor(kind)
            if binding and any(item.resource not in binding.resources for item in items):
                raise JobError("executor does not support the requested resources")
            self.db.execute(
                """INSERT INTO jobs(id, kind, title, state, idempotency_key, snapshot_json, snapshot_sha, window,
                   priority, failure_limit, paused, owner, created, updated, has_dependencies, max_retries)
                   VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    job_id,
                    kind,
                    title,
                    idempotency_key,
                    canonical(snapshot),
                    sha,
                    max(1, window),
                    priority,
                    max(0, failure_limit),
                    int(paused),
                    owner,
                    now,
                    now,
                    int(any(prerequisites)),
                    max(0, int(max_retries)),
                ),
            )
            if binding:
                self._write_executor_ref(job_id, binding.ref)
            for idx, item in enumerate(items):
                # Scheduling preferences, like the job's retry count and window, do not
                # change the logical idempotency key of an already submitted request.
                payload = item.input
                if item.retry_policy is not None:
                    payload = {**payload, "retry_policy": item.retry_policy.model_dump()}
                self.db.execute(
                    """INSERT INTO job_items(job_id, idx, state, resource, group_key, instances, label, input_json,
                       updated, depends_on) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        job_id,
                        idx,
                        item.resource,
                        item.group,
                        json.dumps(list(item.instances)),
                        item.label,
                        canonical(payload),
                        now,
                        canonical(prerequisites[idx]),
                    ),
                )
            self._event(job_id, None, "submitted", {"items": len(items)})
            self._aggregate(job_id)
        self.wake.set()
        return self.get(job_id)

    def bind_input(self, ctx: ItemContext, value: dict) -> dict:
        """Persist first resolution without modifying the immutable submission hash.

        Bindings survive retry and restart, so an author's later adopted-image change
        cannot silently change a request being reconciled. New intent needs a new job.
        """
        if not isinstance(value, dict):
            raise JobError("bound input must be an object")
        payload = canonical(value)
        with self.lock, self.db:
            row = self._item_row(ctx.job_id, ctx.idx)
            if row["epoch"] != ctx.epoch or row["state"] != "running":
                raise JobConflict("cannot bind the input of an inactive attempt")
            if row["bound_input_json"] is not None:
                return json.loads(row["bound_input_json"])
            if row["sent"] or row["upstream"]:
                raise JobConflict("input must be bound before sending an upstream request")
            self.db.execute(
                "UPDATE job_items SET bound_input_json = ?, updated = ? "
                "WHERE job_id = ? AND idx = ?",
                (payload, time.time(), ctx.job_id, ctx.idx),
            )
        return json.loads(payload)

    def get(self, job_id: str, items: bool = True) -> dict:
        with self.lock:
            row = self.db.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
            if not row:
                raise JobNotFound(f"job not found: {job_id}")
            job = self._job_dict(row)
            if items:
                rows = self.db.execute(
                    "SELECT * FROM job_items WHERE job_id = ? ORDER BY idx", (job_id,)
                ).fetchall()
                job["items"] = [self._item_dict(r, job) for r in rows]
                counts = Counter(r["state"] for r in rows)
                if counts["uncertain"]:
                    self._describe_recovery(job)
                job["pending_saves"] = self._describe_saves(job) if counts["failed"] else 0
                sent_canceled = sum(1 for r in rows if r["state"] == "canceled" and r["sent"])
                job.update(_item_counts(counts, sent_canceled))
            return job

    def find_submission(self, idempotency_key: str) -> dict | None:
        """Find the frozen job for a logical request before consulting mutable inputs."""
        with self.lock:
            row = self.db.execute(
                "SELECT id FROM jobs WHERE idempotency_key = ?", (idempotency_key,)
            ).fetchone()
            return self.get(row["id"]) if row else None

    def list(
        self,
        owner: str | None = None,
        limit: int = 100,
        active_only: bool = False,
        *,
        kinds: tuple[str, ...] = (),
    ) -> list[dict]:
        sql, args = "SELECT * FROM jobs", []
        conds = []
        if owner is not None:
            conds.append("owner = ?")
            args.append(owner)
        if active_only:
            conds.append("state IN ('queued', 'running', 'paused', 'blocked')")
        if kinds:
            placeholders = ",".join("?" for _ in kinds)
            conds.append(f"kind IN ({placeholders})")
            args.extend(kinds)
        if conds:
            sql += " WHERE " + " AND ".join(conds)
        sql += " ORDER BY created DESC LIMIT ?"
        args.append(limit)
        with self.lock:
            jobs = [self._job_dict(r) for r in self.db.execute(sql, args).fetchall()]
            if not jobs:
                return jobs
            # Item counts so a list can show progress without loading every item.
            marks = ",".join("?" * len(jobs))
            rows = self.db.execute(
                "SELECT job_id, state, COUNT(*) AS n, SUM(sent) AS sent FROM job_items "
                f"WHERE job_id IN ({marks}) GROUP BY job_id, state",
                [j["id"] for j in jobs],
            ).fetchall()
            saves = self._pending_saves([r["job_id"] for r in rows if r["state"] == "failed"])
        counts: dict[str, dict[str, int]] = {}
        sent_canceled = {}
        for r in rows:
            counts.setdefault(r["job_id"], {})[r["state"]] = r["n"]
            if r["state"] == "canceled":
                sent_canceled[r["job_id"]] = r["sent"]
        for job in jobs:
            job.update(_item_counts(counts.get(job["id"], {}), sent_canceled.get(job["id"], 0)))
            job["pending_saves"] = len(saves.get(job["id"], {}))
        return jobs

    def events(self, job_id: str, after: int = 0, limit: int = 200) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "SELECT * FROM job_events WHERE job_id = ? AND seq > ? ORDER BY seq LIMIT ?",
                (job_id, after, limit),
            ).fetchall()
        return [
            {
                "seq": r["seq"],
                "job_id": r["job_id"],
                "idx": r["idx"],
                "type": r["type"],
                "data": json.loads(r["data_json"]),
                "at": r["at"],
            }
            for r in rows
        ]

    def pause(self, job_id: str) -> dict:
        return self._set_flag(job_id, "paused", 1, "paused")

    def resume(self, job_id: str) -> dict:
        with self.lock, self.db:
            self._require(job_id)
            self.db.execute(
                "UPDATE jobs SET paused = 0, error = NULL, updated = ? WHERE id = ?",
                (time.time(), job_id),
            )
            self._event(job_id, None, "resumed", {})
            self._aggregate(job_id)
        self.wake.set()
        return self.get(job_id)

    def set_window(self, job_id: str, window: int) -> dict:
        """How many items of the job may run at once; applies from the next dispatch."""
        with self.lock, self.db:
            self._require(job_id)
            self.db.execute(
                "UPDATE jobs SET window = ?, updated = ? WHERE id = ?",
                (max(1, int(window)), time.time(), job_id),
            )
            self._event(job_id, None, "window", {"window": max(1, int(window))})
        self.wake.set()
        return self.get(job_id, items=False)

    def cancel(self, job_id: str) -> dict:
        """Stop execution immediately, after any result already being committed finishes."""
        with self._job_guard(job_id, command=True):
            return self._cancel_guarded(job_id)

    def _cancel_guarded(self, job_id: str) -> dict:
        hooks = []
        now = time.time()
        with self.lock, self.db:
            job = self._require(job_id)
            # A final callback may have committed while cancel waited for the job guard.
            # A failed callback can still have a saved result awaiting explicit discard.
            if (
                job["state"] in ("completed", "failed", "canceled")
                and not self.db.execute(
                    "SELECT 1 FROM job_deliveries WHERE job_id = ? "
                    "AND state IN ('pending', 'publishing') LIMIT 1",
                    (job_id,),
                ).fetchone()
            ):
                return self.get(job_id)
            self.db.execute("UPDATE jobs SET canceled = 1, updated = ? WHERE id = ?", (now, job_id))
            # Discarding a received result must invalidate the previous failure selection.
            # A persisted receipt is evidence of execution even without an explicit mark_sent.
            self.db.execute(
                """UPDATE job_items SET state = 'canceled', sent = 1, retry_after = NULL,
                          epoch = epoch + 1, updated = ?
                   WHERE job_id = ? AND state IN ('failed', 'uncertain')
                     AND EXISTS (SELECT 1 FROM job_deliveries d
                                 WHERE d.job_id = job_items.job_id AND d.idx = job_items.idx
                                   AND d.attempt = job_items.attempts
                                   AND d.state IN ('pending', 'publishing'))""",
                (now, job_id),
            )
            self.db.execute(
                "UPDATE job_deliveries SET state = 'discarded', updated = ? "
                "WHERE job_id = ? AND state IN ('pending', 'publishing')",
                (now, job_id),
            )
            self.db.execute(
                "UPDATE job_items SET state = 'canceled', retry_after = NULL, updated = ?, "
                "epoch = epoch + 1 "
                "WHERE job_id = ? AND state IN ('pending', 'uncertain')",
                (now, job_id),
            )
            for (jid, idx), ctx in list(self.running.items()):
                if jid != job_id:
                    continue
                row = self.db.execute(
                    "SELECT state, sent, upstream, error_json FROM job_items "
                    "WHERE job_id = ? AND idx = ?",
                    (jid, idx),
                ).fetchone()
                if row["state"] != "running":
                    continue  # The callback committed before cancellation acquired the guard.
                ctx.cancelled.set()
                hooks.extend(ctx.abort_hooks)
                sent = row["sent"] or row["error_json"] == UNCONFIRMED_RETRY
                error = {
                    "kind": "canceled_after_send" if sent else "canceled",
                    "message": "已停止。请求可能已到达上游，结果不会被采用。"
                    if sent
                    else "已停止。",
                    "upstream": row["upstream"],
                }
                self.db.execute(
                    "UPDATE job_items SET state = 'canceled', error_json = ?, sent = ?, "
                    "epoch = epoch + 1, finished = ?, updated = ? WHERE job_id = ? AND idx = ?",
                    (json.dumps(error, ensure_ascii=False), int(sent), now, now, jid, idx),
                )
            self._event(job_id, None, "canceled", {})
            self._aggregate(job_id)
        for hook in hooks:
            try:
                with self._callback_scope():
                    hook()
            except Exception as exc:  # abort is best effort
                log.warning("abort hook failed: %s", exc)
        return self.get(job_id)

    @operation_serialized
    def retry(
        self,
        job_id: str,
        indexes: list[int] | None = None,
        from_index: int | None = None,
        confirm_uncertain: bool = False,
        include_complete: bool = False,
        *,
        expected_epochs: dict[int, int] | None = None,
        expected_state: str | None = None,
    ) -> dict:
        """Explicit re-run: single items (``indexes``) or a suffix (``from_index``)."""
        with self._job_guard(job_id, command=True):
            return self._retry_guarded(
                job_id,
                indexes,
                from_index,
                confirm_uncertain,
                include_complete,
                expected_epochs,
                expected_state,
            )

    def _retry_guarded(
        self,
        job_id,
        indexes,
        from_index,
        confirm_uncertain,
        include_complete,
        expected_epochs,
        expected_state,
    ):
        now = time.time()
        with self.lock, self.db:
            job = self._require(job_id)
            rows = self.db.execute(
                "SELECT idx, state, sent, epoch FROM job_items WHERE job_id = ? ORDER BY idx",
                (job_id,),
            ).fetchall()
            selected = set(indexes) if indexes is not None else None
            chosen = [
                r
                for r in rows
                if (selected is None or r["idx"] in selected)
                and (from_index is None or r["idx"] >= from_index)
            ]
            # Validate the entire selection before any item is requeued. A failure
            # decision can change state without changing the attempt's epoch.
            if expected_epochs is not None or expected_state is not None:
                if not chosen or (selected and selected.difference(r["idx"] for r in rows)):
                    raise JobItemChanged()
                if expected_epochs is not None and expected_epochs != {
                    r["idx"]: r["epoch"] for r in chosen
                }:
                    raise JobItemChanged()
                if expected_state is not None and any(r["state"] != expected_state for r in chosen):
                    raise JobItemChanged()
            if self.state_leases.list(job_id):
                raise JobConflict("restore the endpoint state before retrying this job")
            if not chosen:
                raise JobError("no items selected")
            allowed = {"failed", "canceled", "uncertain", "skipped"} | (
                {"complete"} if include_complete else set()
            )
            for r in chosen:
                if self._pending_delivery(job_id, r["idx"]):
                    raise JobConflict(
                        "a received result is awaiting delivery; replay it before retrying"
                    )
                if r["state"] == "running" or (job_id, r["idx"]) in self.running:
                    raise JobConflict(f"item {r['idx']} is still running")
                unresolved = r["state"] == "uncertain" or (r["state"] == "canceled" and r["sent"])
                if unresolved and not confirm_uncertain:
                    raise JobConflict(
                        f"item {r['idx']} is uncertain: reconcile it or confirm the resubmit"
                    )
            reset = [r["idx"] for r in chosen if r["state"] in allowed]
            if not reset:
                return self.get(job_id)
            if self.before_retry is not None:
                self.before_retry(job, reset)
            for idx in reset:
                self.db.execute(
                    "UPDATE job_items SET state = 'pending', result_json = NULL, "
                    "error_json = NULL, sent = 0, upstream = NULL, instance_id = NULL, "
                    "auto_retries = 0, retry_after = NULL, epoch = epoch + 1, updated = ? "
                    "WHERE job_id = ? AND idx = ?",
                    (now, job_id, idx),
                )
            # Requeueing selected items must not resume unrelated work. A canceled or
            # finished job, on the other hand, may retain a historical pause flag.
            if job["paused"] and job["state"] in ("paused", "running", "blocked"):
                self.db.execute("UPDATE jobs SET updated = ? WHERE id = ?", (now, job_id))
            else:
                self.db.execute(
                    "UPDATE jobs SET canceled = 0, paused = 0, error = NULL, updated = ? WHERE id = ?",
                    (now, job_id),
                )
            self._event(
                job_id, None, "retried", {"items": reset, "confirmed_uncertain": confirm_uncertain}
            )
            self._aggregate(job_id)
        self.wake.set()
        return self.get(job_id)

    def resolve(
        self,
        job_id: str,
        idx: int,
        action: str,
        result: dict | None = None,
        *,
        source: str = "internal",
        expected_epoch: int | None = None,
    ) -> dict:
        """Resolve uncertain work; ``resubmit`` explicitly confirms retrying this item only."""
        if action == "resubmit":
            # Do not hold a job guard while waiting for the operation lock. Retry
            # rechecks the same attempt and state under both locks in its transaction.
            row = self._review_item(job_id, idx, expected_epoch)
            return self.retry(
                job_id,
                indexes=[idx],
                confirm_uncertain=True,
                expected_epochs={idx: row["epoch"]},
                expected_state="uncertain",
            )

        with self._job_guard(job_id, command=True):
            row = self._prepare_resolution(job_id, idx, action, expected_epoch)
            if row is None:
                return self.get(job_id)
            if action == "failed":
                # Preserve the original provider error separately from the caller's decision.
                error = json.loads(row["error_json"]) if row["error_json"] else {}
                error["kind"] = error.get("kind") or "resolved_failed"
                error["message"] = error.get("message") or "结果已确认为失败，未记录原始错误。"
                error["resolution"] = {
                    "action": "failed",
                    "source": source if source in ("api_v2", "local_api") else "internal",
                }
                self._finish_guarded(job_id, idx, row["epoch"], "failed", None, error, False)
                return self.get(job_id)
            if action == "complete":
                self._finish_guarded(
                    job_id, idx, row["epoch"], "complete", result or {}, None, True
                )
                return self.get(job_id)
            if action != "reconcile":
                raise JobError(f"unknown action: {action}")
            job = self.get(job_id, items=False)
            binding = self.job_executor(job_id, required=True)
            if not binding or not binding.has_method("reconcile"):
                raise JobError("this job kind cannot reconcile automatically")
            ctx = self._context(job, row, self.pool.instance(row["instance_id"]))

        # Keep cancellation and unrelated work available during the provider lookup.
        with self._callback_scope():
            result = binding.invoke("reconcile", ctx)
        with self._job_guard(job_id, command=True):
            if expected_epoch is not None:
                self._review_item(job_id, idx, expected_epoch)
            if result is None:
                self._event(job_id, idx, "reconcile_miss", {"upstream": row["upstream"]})
            else:
                self._finish_guarded(job_id, idx, row["epoch"], "complete", result, None, True)
            return self.get(job_id)

    def _review_item(self, job_id, idx, expected_epoch):
        row = self._item_row(job_id, idx)
        if row["state"] != "uncertain" or (
            expected_epoch is not None and row["epoch"] != expected_epoch
        ):
            raise JobItemChanged()
        return row

    def _prepare_resolution(self, job_id, idx, action, expected_epoch):
        """Return the uncertain item, or None if local recovery handled the request."""
        with self.lock:
            if expected_epoch is not None:
                self._review_item(job_id, idx, expected_epoch)
            if (job_id, idx) in self.running:
                raise JobConflict("the original worker is still running")
            pending = self._pending_delivery(job_id, idx)
        if pending:
            if action == "reconcile":
                if self.state_leases.get(job_id, idx):
                    self.restore_state(job_id, idx)
                    return None
                if self._restore_publication(job_id, idx):
                    self.replay_result(job_id, idx)
                    return None
                if (
                    self._publication(pending)["terminal"]
                    and not self.job_executor(job_id, required=True).replay_safe
                ):
                    raise JobConflict("this executor has not declared replay-safe result delivery")
                # An explicit read-only history lookup may find a later, already executed
                # stage or refill a terminal publication's missing files. Startup recovery
                # itself only replays local artifacts and never looks up upstream history.
            else:
                raise JobConflict(
                    "a received result is awaiting delivery; replay it or cancel the job"
                )
        if self.state_leases.get(job_id, idx):
            if action != "reconcile":
                raise JobConflict("restore the endpoint state before resolving this item")
            self.restore_state(job_id, idx)
            return None
        row = self._item_row(job_id, idx)
        if row["state"] != "uncertain":
            raise JobConflict(f"item {idx} is {row['state']}, not uncertain")
        return row

    def restore_state(
        self, job_id: str, idx: int, confirm_stopped: bool = False, *, discard_result: bool = False
    ) -> dict:
        """Explicitly restore a frozen endpoint and only then allow further dispatch."""
        with self._job_guard(job_id, command=True):
            with self.lock:
                job = self._require(job_id)
                row = self._item_row(job_id, idx)
                if (job_id, idx) in self.running:
                    raise JobConflict("the original worker is still running")
                record = self.state_leases.get(job_id, idx)
                if record is None:
                    raise JobConflict("this item has no endpoint state to restore")
                binding = self.job_executor(job_id, required=True)
                if not binding.has_method("recover_state"):
                    raise JobError("this job kind cannot restore endpoint state")
                instance = InstanceSlot(row["instance_id"] or "", record["base_url"])
                ctx = self._context(job, row, instance)
            options = {"confirm_stopped": confirm_stopped}
            if discard_result:
                options["discard_result"] = True
            with self._callback_scope():
                report = binding.invoke("recover_state", ctx, record, **options)
            if not report.get("restored"):
                return report
            # Cancellation is allowed to retain ownership; cleanup must never adopt its result.
            with self.lock:
                job = self._require(job_id)
                row = self._item_row(job_id, idx)
            if row["state"] == "uncertain" and not job["canceled"]:
                result = report.get("result")
                if result is not None:
                    self._finish(job_id, idx, row["epoch"], "complete", result=result, apply=True)
                else:
                    self._finish(
                        job_id,
                        idx,
                        row["epoch"],
                        "failed",
                        error=report.get("error")
                        or {
                            "kind": "state_restored",
                            "message": "Endpoint restored; retry explicitly.",
                        },
                    )
            self.state_leases.release(record["token"])
            return report

    def reconcile_all(self) -> int:
        """Try every uncertain item whose executor supports reconcile (read-only upstream lookups)."""
        with self.lock:
            rows = self.db.execute(
                "SELECT i.job_id, i.idx, j.kind FROM job_items i JOIN jobs j ON j.id = i.job_id "
                "WHERE i.state = 'uncertain' AND i.upstream IS NOT NULL "
                "AND NOT EXISTS (SELECT 1 FROM state_leases s "
                "WHERE s.job_id = i.job_id AND s.idx = i.idx)"
            ).fetchall()
        fixed = 0
        for r in rows:
            binding = self.job_executor(r["job_id"])
            if binding and hasattr(binding.executor, "reconcile"):
                try:
                    if (
                        self.resolve(r["job_id"], r["idx"], "reconcile")["items"][r["idx"]]["state"]
                        == "complete"
                    ):
                        fixed += 1
                except Exception as exc:
                    log.warning("reconcile %s/%s failed: %s", r["job_id"], r["idx"], exc)
        return fixed

    def delete(self, job_id: str) -> None:
        with self._job_guard(job_id, command=True), self.lock, self.db:
            job = self._require(job_id)
            if any(d["state"] in ("pending", "publishing") for d in self.deliveries(job_id)):
                raise JobConflict(
                    "a received result is awaiting delivery; replay it or cancel the job"
                )
            if self.state_leases.list(job_id):
                raise JobConflict("restore the endpoint state before deleting this job")
            if job["state"] in ("running",):
                raise JobConflict("stop the job before deleting it")
            self.db.execute("DELETE FROM job_events WHERE job_id = ?", (job_id,))
            self.db.execute("DELETE FROM jobs WHERE id = ?", (job_id,))
            self._dependency_cache.discard(job_id)

    def subscribe(self, fn: Callable[[dict], None]) -> Callable[[], None]:
        with self.lock:
            self.listeners.append(fn)
        return lambda: self.listeners.remove(fn) if fn in self.listeners else None

    def wait(
        self,
        job_id: str,
        timeout: float = 10.0,
        states=("completed", "failed", "canceled", "blocked", "paused"),
    ) -> dict:
        deadline = time.time() + timeout
        while time.time() < deadline:
            job = self.get(job_id)
            if job["state"] in states and not any(i["state"] == "running" for i in job["items"]):
                return job
            time.sleep(0.02)
        raise TimeoutError(f"job {job_id} still {self.get(job_id, items=False)['state']}")
