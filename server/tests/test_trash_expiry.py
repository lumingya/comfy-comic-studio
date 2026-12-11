"""Expiry rechecks current retention after a concurrent restore or re-delete."""

import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from unittest.mock import patch

from mio_server.jobs import JobEngine
from mio_server.models import Episode, Series
from mio_server.storage import NotFound, SQLiteStore
from mio_server.trash import Trash

OLD = "2026-01-01T00:00:00+00:00"
FRESH = "2026-03-01T00:00:00+00:00"
NOW = datetime(2026, 3, 2, tzinfo=timezone.utc)


class PausedListingTrash(Trash):
    """Pause only the listing so actual public mutations can win the race."""

    def __init__(self, store, engine):
        super().__init__(store, engine)
        self.listed = threading.Event()
        self.resume = threading.Event()

    def list(self):
        items = super().list()
        self.listed.set()
        if not self.resume.wait(5):
            raise TimeoutError("expiry listing was not resumed")
        return items


class TrashExpiryTests(unittest.TestCase):
    def run_restore_race(self, kind, redeleted, managed):
        store = SQLiteStore(":memory:")
        self.addCleanup(store.close)
        engine = JobEngine(autostart=False) if managed else None
        if engine:
            self.addCleanup(engine.close)
        series = store.create_series(Series(title="Retention race"))
        episode = store.create_episode(Episode(series_id=series.id, title="Keep me", order=0))
        trash = Trash(store, engine)
        item_id = series.id if kind == "series" else episode.id
        delete = trash.delete_series if kind == "series" else trash.delete_episode
        restore = trash.restore_series if kind == "series" else trash.restore_episode
        get = store.get_series if kind == "series" else store.get_episode
        with patch("mio_server.trash.now_iso", return_value=OLD):
            delete(item_id)
        expiring = PausedListingTrash(store, engine)
        with ThreadPoolExecutor(max_workers=1) as executor:
            pending = executor.submit(expiring.expire, 30, NOW)
            try:
                self.assertTrue(expiring.listed.wait(5), "expiry never listed the tombstone")
                restore(item_id)
                if redeleted:
                    with patch("mio_server.trash.now_iso", return_value=FRESH):
                        delete(item_id)
            finally:
                expiring.resume.set()
            self.assertEqual(pending.result(timeout=5), 0)
        self.assertEqual(
            get(item_id, include_deleted=True).deleted_at, FRESH if redeleted else None
        )
        self.assertEqual(store.get_episode(episode.id, include_deleted=True).title, "Keep me")
        if redeleted:
            # Explicit purge still honors the user's request regardless of retention age.
            trash.purge(kind, item_id)
            with self.assertRaises(NotFound):
                get(item_id, include_deleted=True)

    def test_restore_and_redelete_restarts_retention_after_expiry_listing(self):
        for kind in ("series", "episode"):
            for managed in (False, True):
                with self.subTest(kind=kind, managed=managed):
                    self.run_restore_race(kind, redeleted=True, managed=managed)

    def test_restore_after_expiry_listing_is_skipped(self):
        for kind in ("series", "episode"):
            for managed in (False, True):
                with self.subTest(kind=kind, managed=managed):
                    self.run_restore_race(kind, redeleted=False, managed=managed)
