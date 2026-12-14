"""Transactions compose real store calls, and delivery receipts commit with their edits."""

import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from mio_server.models import Episode, Series
from mio_server.storage import SNAPSHOT_LIMIT, Conflict, NotFound, SQLiteStore


class AtomicStoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "mio.sqlite3"
        self.store = SQLiteStore(self.path)
        self.addCleanup(self.store.close)
        self.series = self.store.create_series(Series(title="Story"))
        self.ep = self.store.create_episode(Episode(series_id=self.series.id, title="One", order=0))

    def test_outer_failure_rolls_back_nested_writes_and_snapshots(self):
        with self.assertRaisesRegex(RuntimeError, "interrupt"):
            with self.store.tx():
                self.store.update_episode(self.ep.id, lambda e: setattr(e, "title", "Changed"))
                self.store.update_series(self.series.id, lambda s: setattr(s, "title", "Changed"))
                other = self.store.create_episode(
                    Episode(series_id=self.series.id, title="Two", order=1)
                )
                raise RuntimeError("interrupt")
        self.assertEqual(self.store.get_episode(self.ep.id).title, "One")
        self.assertEqual(self.store.get_series(self.series.id).title, "Story")
        self.assertEqual(self.store.episode_snapshots(self.ep.id), [])
        with self.assertRaises(NotFound):
            self.store.get_episode(other.id)

    def test_inner_failure_can_be_caught_without_losing_outer_work(self):
        with self.store.tx():
            self.store.update_series(self.series.id, lambda s: setattr(s, "title", "Kept"))
            try:
                with self.store.tx():
                    self.store.update_episode(self.ep.id, lambda e: setattr(e, "title", "Lost"))
                    raise ValueError("inner")
            except ValueError:
                pass
        reopened = SQLiteStore(self.path)
        try:
            self.assertEqual(reopened.get_series(self.series.id).title, "Kept")
            self.assertEqual(reopened.get_episode(self.ep.id).title, "One")
        finally:
            reopened.close()

    def test_restoring_an_old_document_keeps_revision_monotonic(self):
        self.store.update_episode(self.ep.id, lambda e: setattr(e, "title", "Two"))
        self.store.update_episode(self.ep.id, lambda e: setattr(e, "title", "Three"))
        restored = self.store.save_episode(self.ep.model_copy(deep=True), expected_revision=2)
        self.assertEqual((restored.title, restored.revision), ("One", 3))

    def test_save_copies_the_original_in_sql_and_keeps_only_the_latest_snapshots(self):
        original = self.ep.model_copy(deep=True)
        changed = self.ep.model_copy(update={"title": "Two"})
        with patch.object(Episode, "model_validate_json", side_effect=AssertionError):
            self.store.save_episode(changed, expected_revision=0)
        self.assertEqual(self.store.episode_snapshot(self.ep.id, 0)[1], original)
        self.assertEqual(self.store.episode_snapshot(self.ep.id, 1)[1], changed)
        with self.assertRaises(Conflict):
            self.store.save_episode(original, expected_revision=0)
        self.assertEqual(self.store.get_episode(self.ep.id), changed)
        for revision in range(1, SNAPSHOT_LIMIT + 1):
            changed.title = f"Revision {revision + 1}"
            self.store.save_episode(changed, expected_revision=revision)
        self.assertIsNone(self.store.episode_snapshot(self.ep.id, 1))
        self.assertEqual(self.store.episode_snapshot(self.ep.id, 2)[1].title, "Revision 2")
        self.assertEqual(self.store.episode_snapshot(self.ep.id, changed.revision)[1], changed)
        self.assertEqual(len(self.store.episode_snapshots(self.ep.id)), SNAPSHOT_LIMIT)

    def test_two_connections_preserve_independent_edits_and_each_intermediate_draft(self):
        other = SQLiteStore(self.path)
        self.addCleanup(other.close)
        entered, competing = threading.Event(), threading.Event()

        def edit_title(ep):
            entered.set()
            self.assertTrue(competing.wait(5))
            ep.title = "Edited"

        def edit_synopsis(ep):
            self.assertEqual(ep.title, "Edited")
            ep.synopsis = "A rainy night"

        def trace(sql):
            if sql.startswith(("BEGIN", "SELECT")):
                competing.set()

        other._conn.set_trace_callback(trace)
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.store.update_episode, self.ep.id, edit_title)
            self.assertTrue(entered.wait(5))
            second = pool.submit(other.update_episode, self.ep.id, edit_synopsis)
            self.assertEqual(first.result(timeout=10).revision, 1)
            self.assertEqual(second.result(timeout=10).revision, 2)
        self.assertEqual(
            [(r, e.title, e.synopsis) for r, _, e in self.store.episode_snapshots(self.ep.id)],
            [(2, "Edited", "A rainy night"), (1, "Edited", ""), (0, "One", "")],
        )

    def test_reentrant_edit_cannot_silently_replace_a_newer_revision(self):
        def edit(ep):
            self.store.update_episode(ep.id, lambda e: setattr(e, "title", "Other edit"))
            ep.synopsis = "Stale"

        with self.assertRaises(Conflict):
            self.store.update_episode(self.ep.id, edit)
        self.assertFalse(self.store.in_transaction)
        self.assertEqual(self.store.get_episode(self.ep.id), self.ep)
        self.assertEqual(self.store.episode_snapshots(self.ep.id), [])

    def test_concurrent_delivery_replays_the_first_receipt_without_running_twice(self):
        other = SQLiteStore(self.path)
        self.addCleanup(other.close)
        start = threading.Barrier(2)
        applied = []

        def apply(ep):
            applied.append(ep.id)
            ep.title = "Delivered"
            return ["take"]

        def deliver(store):
            start.wait(timeout=5)
            return store.apply_episode_delivery(self.ep.id, "job:0", "sha", apply)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(deliver, (self.store, other), timeout=10))
        self.assertCountEqual(results, [(["take"], True), (["take"], False)])
        self.assertEqual(applied, [self.ep.id])
        self.assertEqual(other.get_episode(self.ep.id).revision, 1)

    def test_delivery_replay_survives_reopen_and_does_not_reapply_edits(self):
        def apply(ep):
            ep.title = "Result"
            return ["take-original"]

        self.assertEqual(
            self.store.apply_episode_delivery(self.ep.id, "job:0:1", "sha", apply),
            (["take-original"], True),
        )
        self.store.update_episode(self.ep.id, lambda e: setattr(e, "title", "User edit"))
        reopened = SQLiteStore(self.path)
        try:
            with patch.object(reopened, "save_episode", side_effect=AssertionError("reapplied")):
                self.assertEqual(
                    reopened.apply_episode_delivery(self.ep.id, "job:0:1", "sha", apply),
                    (["take-original"], False),
                )
            self.assertEqual(reopened.get_episode(self.ep.id).title, "User edit")
            with self.assertRaises(Conflict):
                reopened.apply_episode_delivery(self.ep.id, "job:0:1", "different", apply)
            reopened.delete_episode(self.ep.id)
            self.assertEqual(
                reopened.apply_episode_delivery(self.ep.id, "job:0:1", "sha", apply),
                (["take-original"], False),
            )
        finally:
            reopened.close()

    def test_receipt_failure_rolls_back_saved_episode(self):
        with self.store.tx() as db:
            db.execute(
                "CREATE TRIGGER fail_receipt BEFORE INSERT ON delivery_receipts BEGIN SELECT RAISE(ABORT, 'receipt failed'); END"
            )

        def apply(ep):
            ep.title = "Must roll back"
            return []

        with self.assertRaisesRegex(Exception, "receipt failed"):
            self.store.apply_episode_delivery(self.ep.id, "job:0:1", "sha", apply)
        self.assertEqual(
            (self.store.get_episode(self.ep.id).title, self.store.get_episode(self.ep.id).revision),
            ("One", 0),
        )
        self.assertEqual(self.store.episode_snapshots(self.ep.id), [])
