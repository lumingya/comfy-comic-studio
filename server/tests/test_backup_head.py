"""Logical heads stay byte-for-byte stable across paging and partial table reads."""

import json
import sqlite3
import unittest
from unittest import mock

from mio_server.backups import database
from mio_server.jobs.types import SCHEMA as JOB_SCHEMA
from mio_server.storage import SCHEMA


def example(db, jobs):
    db.executescript(SCHEMA)
    jobs.executescript(JOB_SCHEMA)
    db.execute("INSERT INTO series VALUES ('作品', '书', '', 'active', 'a', 'b', NULL, '{}')")
    for index, name in enumerate(["幕二", '"引号"', "换\n行", "🌧️", "一", "零"]):
        db.execute(
            "INSERT INTO episodes VALUES (?, '作品', ?, ?, 0, 'a', 'a', ?, ?)",
            (
                name,
                name,
                [10, 2, 1, 0, 11, 9][index],
                "b" if index == 2 else None,
                json.dumps({"id": name, "浮点": -0.0, "seed": 2**64 - 1}),
            ),
        )
        # The leading sort fields tie. Payload order is deliberately different
        # from revision, rowid and source JSON key order.
        for rev in (2, 3, 1, 0):
            db.execute(
                "INSERT INTO episode_snapshots VALUES (?, ?, ?, ?)",
                (name, rev, str(rev // 2), json.dumps({"z": rev, "a": 4 - rev})),
            )
    db.execute(
        "INSERT INTO documents VALUES ('workshop_queue', 'q', '排队', 'c', ?)",
        (json.dumps({"title": "任务", "updated_at": "c", "last_used_at": "d"}),),
    )
    jobs.execute(
        "INSERT INTO job_events(job_id, idx, type, data_json, at) VALUES ('job_1', 0, 'test', ?, 1.25)",
        (json.dumps({"字": "行李", "a": [2, 1]}),),
    )
    db.commit()
    jobs.commit()


class BackupHeadTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.jobs = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.addCleanup(self.jobs.close)
        example(self.db, self.jobs)

    def head(self):
        return database.logical_head(self.db, self.jobs)

    def test_preserves_digest_from_full_table_canonical_sort(self):
        # Captured from the original full-table implementation on this fixed fixture.
        original = "3ecc40b87ad7e2c6c65f89b5d9d8dbc96c72c3ccd98d86c3a34b3a2fdd047d3c"
        self.assertEqual(self.head(), original)
        self.assertFalse(self.db.in_transaction)
        self.assertFalse(self.jobs.in_transaction)
        self.db.row_factory = sqlite3.Row
        self.jobs.row_factory = sqlite3.Row
        self.db.execute(
            "UPDATE documents SET updated_at = 'tomorrow', payload_json = ?",
            (json.dumps({"title": "任务", "last_used_at": "today"}),),
        )
        self.db.execute("DROP TABLE panel_deletions")
        self.assertEqual(self.head(), original)
        self.assertTrue(self.db.in_transaction)
        self.db.execute("UPDATE episode_snapshots SET payload_json = '{}' WHERE revision = 0")
        self.assertNotEqual(self.head(), original)
        self.db.rollback()
        self.assertEqual(self.head(), original)

    def test_only_tied_snapshots_need_to_be_loaded_before_emitting_a_row(self):
        rows = database._ordered_head_rows(
            self.db, "episode_snapshots", database.STORE_COLUMNS["episode_snapshots"]
        )
        with mock.patch.object(database, "_head_row", wraps=database._head_row) as encode:
            first = next(rows)
            self.assertIsInstance(first, bytes)
            self.assertEqual(encode.call_count, 2)
            all_rows = [first, *rows]
        self.assertEqual(len(all_rows), 24)
        self.assertEqual(all_rows, sorted(all_rows))

    def test_failed_decode_leaves_callers_transaction_intact(self):
        original = self.head()
        self.db.execute("UPDATE episode_snapshots SET payload_json = '{' WHERE revision = 0")
        with self.assertRaises(json.JSONDecodeError):
            self.head()
        self.assertTrue(self.db.in_transaction)
        self.db.rollback()
        self.assertEqual(self.head(), original)
