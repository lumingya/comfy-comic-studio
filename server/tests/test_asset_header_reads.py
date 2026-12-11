"""Header probing distinguishes requested lengths from bytes physically available."""

import io
import tempfile
import unittest
from pathlib import Path

from mio_server.assets import MEDIA_HEADER_BUDGET, AssetStore, _HeaderReader, sniff
from mio_server.storage import SQLiteStore


class AssetHeaderReadTests(unittest.TestCase):
    def test_small_truncated_png_remains_a_binary_asset(self):
        payload = b"\x89PNG\r\n\x1a\n" + b"x" * 4096
        self.assertEqual(sniff(payload), ("application/octet-stream", None, None))
        with tempfile.TemporaryDirectory() as folder:
            store = SQLiteStore(":memory:")
            self.addCleanup(store.close)
            assets = AssetStore(Path(folder) / "assets", store)
            asset = assets.put(payload)
            with io.BytesIO(payload) as stream:
                self.assertEqual(assets.put_file(stream).id, asset.id)
                self.assertFalse(stream.closed)
            self.assertTrue(assets._matches(assets.path(asset), asset, decode=False))

    def test_short_read_ignores_impossible_declared_chunk_length(self):
        source = io.BytesIO(b"small")
        reader = _HeaderReader(source)
        self.assertEqual(reader.read(2**31), b"small")
        self.assertEqual(reader.remaining, MEDIA_HEADER_BUDGET - 5)
        self.assertEqual(reader.read(2**31), b"")

    def test_actual_large_read_and_cumulative_rereads_still_fail(self):
        source = io.BytesIO(b"x" * (MEDIA_HEADER_BUDGET + 1))
        reader = _HeaderReader(source)
        with self.assertRaisesRegex(ValueError, "probing byte limit"):
            reader.read(MEDIA_HEADER_BUDGET + 1)
        self.assertEqual(source.tell(), 0)
        self.assertEqual(len(reader.read(MEDIA_HEADER_BUDGET)), MEDIA_HEADER_BUDGET)
        reader.seek(0)
        with self.assertRaisesRegex(ValueError, "probing byte limit"):
            reader.read(1)

    def test_readline_short_eof_and_exact_budget_eof_are_normal(self):
        for payload in (b"short", b"x" * MEDIA_HEADER_BUDGET):
            reader = _HeaderReader(io.BytesIO(payload))
            self.assertEqual(reader.readline(), payload)
            self.assertEqual(reader.readline(), b"")

    def test_readline_exhausting_budget_before_eof_fails(self):
        reader = _HeaderReader(io.BytesIO(b"x" * (MEDIA_HEADER_BUDGET + 1)))
        with self.assertRaisesRegex(ValueError, "probing byte limit"):
            reader.readline()
