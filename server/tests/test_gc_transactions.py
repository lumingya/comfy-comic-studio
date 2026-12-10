"""GC must preserve asset bytes across real SQLite transaction failures."""

import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mio_server.assets import AssetStore
from mio_server.models import Episode, Panel, Series, Take
from mio_server.storage import SQLiteStore


class GarbageCollectionTransactionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = SQLiteStore(self.root / "mio.sqlite3")
        self.addCleanup(self.store.close)
        self.assets = AssetStore(self.root / "assets", self.store)

    def test_managed_gc_rejects_outer_transaction_without_lock_inversion(self):
        probe = r"""
import sys
import threading
from pathlib import Path
from mio_server.assets import AssetStore
from mio_server.jobs import JobEngine
from mio_server.storage import SQLiteStore

root = Path(sys.argv[1])
store = SQLiteStore(root / "locks.sqlite3")
assets = AssetStore(root / "locks-assets", store)
engine = JobEngine(root / "jobs.sqlite3", autostart=False)
assets.retained_guard = lambda: engine.lock
assets.retained_results = engine.retained_result_assets
outer_ready = threading.Event()
engine_ready = threading.Event()
outer_calling = threading.Event()
results = []

def outer():
    with store.tx():
        outer_ready.set()
        assert engine_ready.wait(3)
        outer_calling.set()
        try:
            assets.collect_garbage(set())
        except ValueError:
            results.append("rejected")

def contender():
    assert outer_ready.wait(3)
    with engine.lock:
        engine_ready.set()
        assert outer_calling.wait(3)
        assets.collect_garbage(set())
    results.append("finished")

threads = [threading.Thread(target=outer, daemon=True),
           threading.Thread(target=contender, daemon=True)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join(2)
assert not any(thread.is_alive() for thread in threads), "GC lock inversion deadlocked"
assert sorted(results) == ["finished", "rejected"], results
engine.close()
store.close()
"""
        result = subprocess.run(
            [sys.executable, "-X", "utf8", "-B", "-c", probe, str(self.root)],
            cwd=Path(__file__).resolve().parents[1],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=12,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_unlink_failure_with_external_writer_preserves_manifest(self):
        payload = b"synthetic occupied GC asset"
        asset = self.assets.put(payload)
        target = self.assets.path(asset)
        self.store._conn.execute("PRAGMA busy_timeout = 50")
        writer = sqlite3.connect(self.store.path, timeout=0.05)
        original_unlink = Path.unlink

        def occupied(path, *args, **kwargs):
            if path == target:
                writer.execute("BEGIN IMMEDIATE")
                raise PermissionError("synthetic occupied asset")
            return original_unlink(path, *args, **kwargs)

        try:
            with patch.object(Path, "unlink", occupied):
                with self.assertRaises((PermissionError, sqlite3.DatabaseError)):
                    self.assets.collect_garbage(set())
        finally:
            writer.rollback()
            writer.close()
        self.assertEqual(target.read_bytes(), payload)
        self.assertIn(asset.id, self.store.asset_ids(), "failed GC lost original manifest")
        self.assertEqual(self.store.get_asset(asset.id), asset)
        self.assertEqual(self.assets.read(asset.id), payload)

    def test_external_writer_failure_preserves_registered_bytes(self):
        payload = b"synthetic locked GC asset"
        asset = self.assets.put(payload)
        self.store._conn.execute("PRAGMA busy_timeout = 50")
        writer = sqlite3.connect(self.store.path)
        try:
            writer.execute("BEGIN IMMEDIATE")
            with self.assertRaises(sqlite3.DatabaseError):
                self.assets.collect_garbage(set())
        finally:
            writer.rollback()
            writer.close()
        self.assertIn(asset.id, self.store.asset_ids())
        self.assertTrue(self.assets.path(asset).exists(), "failed GC deleted registered bytes")
        self.assertEqual(self.assets.read(asset.id), payload)

    def test_gc_process_exit_recovers_before_commit_and_cleans_after_commit(self):
        probe = r"""
import os
import sys
from pathlib import Path
from unittest.mock import patch
from mio_server.assets import AssetStore
from mio_server.storage import SQLiteStore

root = Path(sys.argv[1])
store = SQLiteStore(root / "mio.sqlite3")
assets = AssetStore(root / "assets", store)
target = assets.path(sys.argv[2])
backup = target.with_name(".gc-" + target.name)
original = Path.unlink

def exit_at_boundary(path, *args, **kwargs):
    if sys.argv[3] == "before" and path == target:
        original(path, *args, **kwargs)
        os._exit(23)
    if sys.argv[3] == "after" and path == backup:
        os._exit(24)
    return original(path, *args, **kwargs)

with patch.object(Path, "unlink", exit_at_boundary):
    assets.collect_garbage(set())
raise AssertionError("crash boundary not reached")
"""
        for boundary, exit_code in (("before", 23), ("after", 24)):
            with self.subTest(boundary=boundary):
                root = self.root / boundary
                store = SQLiteStore(root / "mio.sqlite3")
                assets = AssetStore(root / "assets", store)
                payload = b"synthetic process crash " + boundary.encode()
                asset = assets.put(payload)
                target = assets.path(asset)
                backup = target.with_name(".gc-" + target.name)
                store.close()
                result = subprocess.run(
                    [
                        sys.executable,
                        "-X",
                        "utf8",
                        "-B",
                        "-c",
                        probe,
                        str(root),
                        asset.id,
                        boundary,
                    ],
                    cwd=Path(__file__).resolve().parents[1],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=12,
                )
                self.assertEqual(result.returncode, exit_code, result.stdout + result.stderr)
                self.assertFalse(target.exists())
                self.assertEqual(backup.read_bytes(), payload)
                reopened = SQLiteStore(root / "mio.sqlite3")
                try:
                    self.assertEqual(asset.id in reopened.asset_ids(), boundary == "before")
                    recovered = AssetStore(root / "assets", reopened)
                    self.assertFalse(backup.exists())
                    if boundary == "before":
                        self.assertEqual(reopened.get_asset(asset.id), asset)
                        self.assertEqual(recovered.read(asset.id), payload)
                    else:
                        self.assertNotIn(asset.id, reopened.asset_ids())
                        self.assertFalse(target.exists())
                    self.assertEqual(list((root / "assets").rglob(".gc-*")), [])
                finally:
                    reopened.close()

    def test_outer_transaction_rejects_gc_before_unlink_and_restores_take(self):
        payload = b"synthetic referenced take"
        asset = self.assets.put(payload)
        series = self.store.create_series(Series(title="Synthetic"))
        panel = Panel(order=0)
        episode = self.store.create_episode(
            Episode(
                series_id=series.id,
                title="Synthetic",
                order=0,
                panels=[panel],
                takes=[Take(panel_id=panel.id, asset_id=asset.id)],
            )
        )
        rejected = False
        bytes_before_rollback = None
        with self.assertRaisesRegex(RuntimeError, "outer rollback"):
            with self.store.tx():
                self.store.delete_episode(episode.id)
                try:
                    self.assets.collect_garbage(set())
                except (RuntimeError, ValueError):
                    rejected = True
                path = self.assets.path(asset)
                bytes_before_rollback = path.read_bytes() if path.exists() else None
                raise RuntimeError("outer rollback")
        self.assertEqual(self.store.get_episode(episode.id).takes[0].asset_id, asset.id)
        self.assertIn(asset.id, self.store.asset_ids())
        with self.subTest("GC rejects an active outer transaction"):
            self.assertTrue(rejected)
        with self.subTest("bytes survive before outer rollback"):
            self.assertEqual(bytes_before_rollback, payload)
        with self.subTest("restored Take retains complete bytes"):
            self.assertTrue(self.assets.path(asset).exists())
            self.assertEqual(self.assets.read(asset.id), payload)
