"""Small transactional SQLite journal for isolated conversation state."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path


class _Journal:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.executescript(
            "CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, state TEXT NOT NULL);"
            "CREATE TABLE IF NOT EXISTS quota (day TEXT PRIMARY KEY, count INTEGER NOT NULL);"
            "CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY);"
            "CREATE TABLE IF NOT EXISTS message_receipts ("
            "seq INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL,"
            "kind TEXT NOT NULL, digest TEXT NOT NULL, UNIQUE(session_key,kind,digest));"
        )
        self.db.commit()

    def load(self, key: str) -> dict | None:
        row = self.db.execute("SELECT state FROM sessions WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def has_receipt(self, key: str, kind: str, digest: str) -> bool:
        return (
            self.db.execute(
                "SELECT 1 FROM message_receipts WHERE session_key=? AND kind=? AND digest=?",
                (key, kind, digest),
            ).fetchone()
            is not None
        )

    def save(self, key: str, state: dict, receipt: tuple[str, str] | None = None) -> None:
        """Atomically persist state and an optional successful-message receipt.

        Args:
            key: Bot-isolated conversation identity.
            state: Complete session journal, including accepted panels.
            receipt: Optional kind and message-ID hash recorded with the same commit.
        """
        with self.db:
            self.db.execute(
                "INSERT INTO sessions VALUES (?,?) ON CONFLICT(key) DO UPDATE SET state=excluded.state",
                (key, json.dumps(state, ensure_ascii=False)),
            )
            if receipt:
                self.db.execute(
                    "INSERT OR IGNORE INTO message_receipts(session_key,kind,digest) VALUES (?,?,?)",
                    (key, *receipt),
                )
                self.db.execute(
                    "DELETE FROM message_receipts WHERE session_key=? AND kind=? AND seq NOT IN "
                    "(SELECT seq FROM message_receipts WHERE session_key=? AND kind=? "
                    "ORDER BY seq DESC LIMIT 4096)",
                    (key, receipt[0], key, receipt[0]),
                )

    def all(self) -> list[tuple[str, dict]]:
        return [(row[0], json.loads(row[1])) for row in self.db.execute("SELECT * FROM sessions")]

    def reserve(self, receipt: str, count: int, limit: int) -> bool:
        """Reserve a durable daily allowance once per render intent.

        Args:
            receipt: Stable identity of the render request.
            count: Number of candidate images requested.
            limit: Maximum daily candidate images; zero disables rendering.

        Returns:
            Whether the request has an allowance, including prior reservations.
        """
        day = datetime.now(timezone.utc).date().isoformat()
        with self.db:
            if self.db.execute("SELECT 1 FROM receipts WHERE id=?", (receipt,)).fetchone():
                return True
            row = self.db.execute("SELECT count FROM quota WHERE day=?", (day,)).fetchone()
            used = row[0] if row else 0
            if used + count > limit:
                return False
            self.db.execute(
                "INSERT INTO quota VALUES (?,?) ON CONFLICT(day) DO UPDATE SET count=excluded.count",
                (day, used + count),
            )
            self.db.execute("INSERT INTO receipts VALUES (?)", (receipt,))
        return True

    def close(self) -> None:
        self.db.close()


async def _settle(future):
    """Finish queued I/O before allowing cancellation to release a session lock.

    Args:
        future: An operation which must finish in its original queue position.

    Returns:
        The operation result, unless the caller was canceled. Operation failures
        still propagate even when cancellation was requested while awaiting I/O.
    """
    canceled = False
    while True:
        try:
            result = await asyncio.shield(future)
            break
        except asyncio.CancelledError:
            if future.cancelled():
                raise
            canceled = True
    if canceled:
        raise asyncio.CancelledError
    return result


class Store:
    """Serialize journal work on one thread without blocking the chat event loop.

    The connection is created, used and closed on that thread. Callers keep their
    session lock and ownership of a state dictionary until ``save`` finishes;
    each load decodes a new independent dictionary. Cancellation waits for queued
    I/O before propagating, so a canceled old write cannot overtake a newer one.
    """

    def __init__(self, path: Path):
        self.path = path
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="MioDiaryStore")
        self._journal = None
        self._closed = False
        self._close_task = None

    def _run(self, method, args):
        if self._journal is None:
            if method == "close":
                return None
            self._journal = _Journal(self.path)
        return getattr(self._journal, method)(*args)

    async def _call(self, method, *args):
        if self._closed:
            raise RuntimeError("Diary store is closed")
        future = asyncio.get_running_loop().run_in_executor(self._executor, self._run, method, args)
        return await _settle(future)

    async def load(self, key: str) -> dict | None:
        return await self._call("load", key)

    async def has_receipt(self, key: str, kind: str, digest: str) -> bool:
        return await self._call("has_receipt", key, kind, digest)

    async def save(self, key: str, state: dict, receipt: tuple[str, str] | None = None) -> None:
        await self._call("save", key, state, receipt)

    async def all(self) -> list[tuple[str, dict]]:
        return await self._call("all")

    async def reserve(self, receipt: str, count: int, limit: int) -> bool:
        return await self._call("reserve", receipt, count, limit)

    async def _shutdown(self):
        try:
            await asyncio.get_running_loop().run_in_executor(self._executor, self._run, "close", ())
        finally:
            await asyncio.to_thread(self._executor.shutdown, wait=True)

    async def close(self) -> None:
        """Reject new work, drain queued operations and join the worker asynchronously."""
        if self._close_task is None:
            self._closed = True
            self._close_task = asyncio.create_task(self._shutdown())
        await _settle(self._close_task)
