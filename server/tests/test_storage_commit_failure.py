"""Real SQLite savepoint failures must never turn later writes into false successes."""

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from mio_server.models import Series
from mio_server.storage import SQLiteStore, StoreError


class StorageCommitFailureTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "mio.sqlite3"
        self.store = SQLiteStore(self.path)
        self.addCleanup(self.store.close)

    def persisted_ids(self):
        with closing(sqlite3.connect(self.path)) as db:
            return {row[0] for row in db.execute("SELECT id FROM series")}

    def deny_savepoints(self, *operations, once=False):
        denied = []

        def authorize(action, operation, name, database, source):
            if action == sqlite3.SQLITE_SAVEPOINT and operation in operations:
                if not once or not denied:
                    denied.append((operation, name))
                    return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        self.store._conn.set_authorizer(authorize)
        return denied

    def test_release_failure_rolls_back_and_later_success_is_durable(self):
        denied = self.deny_savepoints("RELEASE", once=True)
        with self.assertRaisesRegex(sqlite3.DatabaseError, "not authorized"):
            self.store.create_series(Series(id="failed", title="Failed"))
        self.store._conn.set_authorizer(None)
        self.store.create_series(Series(id="later", title="Later"))
        # Check the user-visible failure first: a success must be visible independently.
        self.assertEqual(self.persisted_ids(), {"later"})
        self.assertFalse(self.store._conn.in_transaction)
        self.assertEqual(len(denied), 1)
        self.store.close()
        self.assertEqual(self.persisted_ids(), {"later"})

    def test_nested_success_waits_for_outer_commit(self):
        with self.store.tx():
            self.store.create_series(Series(id="outer", title="Outer"))
            with self.store.tx():
                self.store.create_series(Series(id="inner", title="Inner"))
            self.assertEqual(self.persisted_ids(), set())
        self.assertEqual(self.persisted_ids(), {"outer", "inner"})
        self.assertFalse(self.store._conn.in_transaction)

    def test_outer_body_failure_rolls_back_nested_success(self):
        error = RuntimeError("outer body failed")
        with self.assertRaises(RuntimeError) as caught:
            with self.store.tx():
                self.store.create_series(Series(id="nested", title="Nested"))
                raise error
        self.assertIs(caught.exception, error)
        self.assertFalse(self.store._conn.in_transaction)
        self.assertEqual(self.persisted_ids(), set())

    def test_caught_inner_body_failure_keeps_only_outer_writes(self):
        with self.store.tx():
            self.store.create_series(Series(id="outer", title="Outer"))
            with self.assertRaisesRegex(ValueError, "inner body"):
                with self.store.tx():
                    self.store.create_series(Series(id="inner", title="Inner"))
                    raise ValueError("inner body")
            self.assertEqual(self.persisted_ids(), set())
        self.assertEqual(self.persisted_ids(), {"outer"})

    def test_nested_release_failure_does_not_escape_outer_rollback(self):
        with self.assertRaisesRegex(RuntimeError, "outer body"):
            with self.store.tx():
                self.store.create_series(Series(id="outer", title="Outer"))
                self.deny_savepoints("RELEASE", once=True)
                with self.assertRaisesRegex(sqlite3.DatabaseError, "not authorized"):
                    self.store.create_series(Series(id="inner", title="Inner"))
                self.store._conn.set_authorizer(None)
                raise RuntimeError("outer body")
        self.assertFalse(self.store._conn.in_transaction)
        self.assertEqual(self.persisted_ids(), set())

    def test_caught_nested_release_failure_discards_only_inner_writes(self):
        with self.store.tx():
            self.store.create_series(Series(id="outer", title="Outer"))
            self.deny_savepoints("RELEASE", once=True)
            with self.assertRaisesRegex(sqlite3.DatabaseError, "not authorized"):
                self.store.create_series(Series(id="inner", title="Inner"))
            self.store._conn.set_authorizer(None)
        self.assertEqual(self.persisted_ids(), {"outer"})

    def test_cleanup_failure_preserves_body_error_and_invalidates_connection(self):
        for operation in ("ROLLBACK", "RELEASE"):
            with self.subTest(operation=operation):
                store = SQLiteStore(self.path)
                previous = self.store
                self.store = store
                try:
                    error = KeyboardInterrupt("original body failure")
                    with self.assertRaises(KeyboardInterrupt) as caught:
                        with store.tx():
                            store.create_series(Series(id="failed", title="Failed"))
                            denied = self.deny_savepoints(operation)
                            raise error
                    self.assertIs(caught.exception, error)
                    self.assertTrue(denied)
                    with self.assertRaises((StoreError, sqlite3.ProgrammingError)):
                        store.create_series(Series(id="unsafe", title="Unsafe"))
                    self.assertEqual(self.persisted_ids(), set())
                finally:
                    store.close()
                    self.store = previous

    def test_persistent_release_denial_invalidates_connection(self):
        denied = self.deny_savepoints("RELEASE")
        with self.assertRaisesRegex(sqlite3.DatabaseError, "not authorized"):
            self.store.create_series(Series(id="failed", title="Failed"))
        # Closing must discard the original write, even though cleanup RELEASE also failed.
        with self.assertRaises(sqlite3.ProgrammingError):
            self.store._conn.execute("SELECT 1")
        with self.assertRaises((StoreError, sqlite3.ProgrammingError)):
            self.store.create_series(Series(id="unsafe", title="Unsafe"))
        self.assertEqual(len(denied), 2)
        self.assertEqual(self.persisted_ids(), set())

    def test_caught_nested_cleanup_failure_cannot_commit_outer_writes(self):
        with self.assertRaises((StoreError, sqlite3.ProgrammingError)):
            with self.store.tx():
                self.store.create_series(Series(id="outer", title="Outer"))
                self.deny_savepoints("ROLLBACK")
                error = ValueError("inner body failure")
                with self.assertRaises(ValueError) as caught:
                    with self.store.tx():
                        self.store.create_series(Series(id="inner", title="Inner"))
                        raise error
                self.assertIs(caught.exception, error)
        self.assertEqual(self.persisted_ids(), set())

    def test_caught_nested_release_cleanup_failure_cannot_commit_outer_writes(self):
        with self.assertRaises(StoreError):
            with self.store.tx():
                self.store.create_series(Series(id="outer", title="Outer"))
                denied = self.deny_savepoints("RELEASE")
                with self.assertRaisesRegex(sqlite3.DatabaseError, "not authorized"):
                    self.store.create_series(Series(id="inner", title="Inner"))
                with self.assertRaises(StoreError):
                    self.store.create_series(Series(id="unsafe", title="Unsafe"))
        self.assertEqual(len(denied), 2)
        self.assertEqual(self.persisted_ids(), set())

    def test_close_failure_rejects_public_reads_after_cleanup_failure(self):
        class FailingClose(sqlite3.Connection):
            def close(self):
                raise OSError("synthetic close failure")

        replacement = sqlite3.connect(self.path, factory=FailingClose)
        replacement.row_factory = sqlite3.Row
        self.store._conn.close()
        self.store._conn = replacement
        self.store._conn.set_authorizer(
            lambda action, operation, name, database, source: (
                sqlite3.SQLITE_DENY
                if action == sqlite3.SQLITE_SAVEPOINT and operation == "ROLLBACK"
                else sqlite3.SQLITE_OK
            )
        )
        try:
            with self.assertRaises(KeyboardInterrupt):
                with self.store.tx():
                    self.store.create_series(Series(id="failed", title="Failed"))
                    raise KeyboardInterrupt("original body failure")
            with self.assertRaises(StoreError):
                self.store.list_series()
            with self.assertRaises(StoreError):
                self.store.series_stats()
            with self.assertRaises(StoreError):
                self.store.create_series(Series(id="unsafe", title="Unsafe"))
            self.assertEqual(self.persisted_ids(), set())
        finally:
            sqlite3.Connection.close(replacement)
            self.store._conn = sqlite3.connect(str(self.path), check_same_thread=False)
