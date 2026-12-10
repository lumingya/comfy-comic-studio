"""Series response revisions order commits, independent of wall clock or input snapshots."""

import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from mio_server.models import Series
from mio_server.storage import NotFound, SQLiteStore
from mio_server.trash import Trash


class SeriesRevisionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name) / "series.sqlite3"
        self.store = SQLiteStore(self.path)
        self.addCleanup(self.store.close)
        self.original = self.store.create_series(Series(title="Original"))

    def revision(self, series):
        value = series.model_dump().get("revision")
        self.assertIsInstance(value, int, "Series wire document needs a commit revision")
        return value

    def test_same_second_updates_have_increasing_revisions(self):
        with patch("mio_server.storage.now_iso", return_value="2026-12-10T00:00:00Z"):
            first = self.store.update_series(self.original.id, lambda s: setattr(s, "title", "One"))
            second = self.store.update_series(
                self.original.id, lambda s: setattr(s, "title", "Two")
            )
        self.assertEqual(first.updated_at, second.updated_at)
        self.assertGreater(self.revision(first), self.revision(self.original))
        self.assertGreater(self.revision(second), self.revision(first))
        self.assertEqual(self.revision(self.store.get_series(second.id)), self.revision(second))

    def test_saving_historical_snapshot_assigns_a_new_revision(self):
        historical = self.original.model_copy(deep=True)
        current = self.store.update_series(self.original.id, lambda s: setattr(s, "title", "New"))
        historical.title = "Restored content"
        saved = self.store.save_series(historical)
        self.assertGreater(self.revision(saved), self.revision(current))
        persisted = self.store.get_series(saved.id)
        self.assertEqual(persisted.title, "Restored content")
        self.assertEqual(self.revision(persisted), self.revision(saved))

    def test_two_stores_assign_distinct_commit_revisions_to_concurrent_saves(self):
        other = SQLiteStore(self.path)
        self.addCleanup(other.close)
        snapshots = [self.store.get_series(self.original.id), other.get_series(self.original.id)]
        barrier = threading.Barrier(2)

        def save(store, snapshot, title):
            snapshot.title = title
            barrier.wait(timeout=5)
            return store.save_series(snapshot)

        with ThreadPoolExecutor(max_workers=2) as executor:
            first = executor.submit(save, self.store, snapshots[0], "First writer")
            second = executor.submit(save, other, snapshots[1], "Second writer")
            results = [first.result(timeout=10), second.result(timeout=10)]
        revisions = [self.revision(result) for result in results]
        self.assertEqual(len(set(revisions)), 2)
        latest = max(results, key=self.revision)
        persisted = self.store.get_series(self.original.id)
        self.assertEqual(self.revision(persisted), max(revisions))
        self.assertEqual(persisted.title, latest.title)

    def test_not_found_does_not_write_or_advance_existing_revision(self):
        before = self.store.get_series(self.original.id).model_dump()
        with self.assertRaises(NotFound):
            self.store.save_series(Series(id="missing", title="Missing"))
        with self.assertRaises(NotFound):
            self.store.update_series("missing", lambda s: setattr(s, "title", "Never"))
        self.assertEqual(self.store.get_series(self.original.id).model_dump(), before)
        self.assertEqual([s.id for s in self.store.list_series()], [self.original.id])

    def test_stale_save_cannot_resurrect_series_deleted_by_another_store(self):
        other = SQLiteStore(self.path)
        self.addCleanup(other.close)
        stale = self.store.get_series(self.original.id)
        stale.title = "Stale replacement"
        Trash(other).delete_series(self.original.id)
        deleted = other.get_series(self.original.id, include_deleted=True)
        self.assertIsNotNone(deleted.deleted_at)
        before = deleted.model_dump()
        with self.assertRaises(NotFound):
            self.store.save_series(stale)
        self.assertEqual(
            other.get_series(self.original.id, include_deleted=True).model_dump(), before
        )
        with self.assertRaises(NotFound):
            self.store.get_series(self.original.id)

    def test_explicit_trash_restore_preserves_content_and_advances_revision(self):
        other = SQLiteStore(self.path)
        self.addCleanup(other.close)
        original = self.store.update_series(
            self.original.id,
            lambda series: (
                setattr(series, "subtitle", "Keep this subtitle"),
                setattr(series, "variables", {"weather": "rain"}),
            ),
        )
        trash = Trash(other)
        trash.delete_series(original.id)
        deleted = self.store.get_series(original.id, include_deleted=True)
        self.assertGreater(self.revision(deleted), self.revision(original))
        trash.restore_series(original.id)
        restored = self.store.get_series(original.id)
        self.assertIsNone(restored.deleted_at)
        self.assertGreater(self.revision(restored), self.revision(deleted))
        excluded = {"revision", "updated_at", "deleted_at"}
        self.assertEqual(
            restored.model_dump(exclude=excluded), original.model_dump(exclude=excluded)
        )
