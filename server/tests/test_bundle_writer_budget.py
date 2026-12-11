"""Source downloads must fit the corresponding upload policy, including ZIP overhead."""

import hashlib
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from mio_server import bundle
from mio_server.api.system import MAX_BUNDLE


class BundleWriterBudgetTests(unittest.TestCase):
    def test_final_archive_budget_includes_headers_and_removes_partial(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            payload = b"x" * 2048
            aid = hashlib.sha256(payload).hexdigest()
            source = root / (aid + ".png")
            source.write_bytes(payload)
            assets = SimpleNamespace(path=lambda _: source)
            snapshot = {
                "series": [{"id": "s", "title": "s"}],
                "episodes": [],
                "profiles": [],
                "workflows": [],
                "source_assets": [{"asset_id": aid, "size": len(payload), "name": source.name}],
            }
            output = root / "source.mio.zip"
            bundle.write_series(snapshot, assets, output)
            size = output.stat().st_size
            self.assertGreater(size, len(payload))
            self.assertEqual(bundle.MAX_ARCHIVE_BYTES, MAX_BUNDLE)
            with patch.object(bundle, "MAX_ARCHIVE_BYTES", size):
                bundle.write_series(snapshot, assets, output)
                self.assertEqual(output.stat().st_size, size)
            # The final central directory alone crosses this boundary.
            with patch.object(bundle, "MAX_ARCHIVE_BYTES", size - 1):
                with self.assertRaisesRegex(bundle.BundleError, "1 GB"):
                    bundle.write_series(snapshot, assets, output)
            self.assertFalse(output.exists())
            # The asset-copy loop must also stop before writing a too-large member.
            with patch.object(bundle, "MAX_ARCHIVE_BYTES", 1024):
                with self.assertRaisesRegex(bundle.BundleError, "1 GB"):
                    bundle.write_series(snapshot, assets, output)
            self.assertFalse(output.exists())
