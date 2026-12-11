"""Offline import limits, streaming publication, transaction and event-loop boundaries."""

import asyncio
import hashlib
import io
import json
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image
from starlette.requests import Request

from mio_server import assets as asset_module
from mio_server import bundle
from mio_server.api import system
from mio_server.assets import AssetStore
from mio_server.models import Series
from mio_server.storage import SQLiteStore


def archive(payload=b"streamed asset" * 1024, *, corrupt=False, invalid_series=False):
    aid = hashlib.sha256(payload).hexdigest()
    output = io.BytesIO()
    series = Series(title="Streaming fixture", cover_asset_id=aid)
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as zipped:
        zipped.writestr("manifest.json", json.dumps({"format": bundle.FORMAT, "version": 1}))
        zipped.writestr("series.json", "{}" if invalid_series else series.model_dump_json())
        zipped.writestr(f"assets/{aid}.bin", b"corrupt" if corrupt else payload)
    return output.getvalue(), aid


class BundleStreamingImportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = SQLiteStore(":memory:")
        self.addCleanup(self.store.close)
        self.assets = AssetStore(Path(self.tmp.name) / "assets", self.store)

    def test_asset_member_reads_are_bounded_and_bytes_path_file_inputs_work(self):
        data, aid = archive()
        reads = []
        original = zipfile.ZipExtFile.read

        def read(member, size=-1):
            if member.name.startswith("assets/"):
                self.assertGreater(size, 0)
                self.assertLessEqual(size, 1024 * 1024)
                reads.append(size)
            return original(member, size)

        path = Path(self.tmp.name) / "bundle.zip"
        path.write_bytes(data)
        with patch.object(zipfile.ZipExtFile, "read", read):
            for source in (data, path, io.BytesIO(data)):
                result = bundle.import_series(self.store, self.assets, source)
                self.assertEqual(result["bad_assets"], [])
        self.assertTrue(reads)
        self.assertEqual(self.assets.read(aid), b"streamed asset" * 1024)
        self.assertFalse(list(self.assets.root.rglob("*.publishing")))

    def test_file_publication_only_reads_image_headers_and_uses_verification(self):
        stream = io.BytesIO()
        with Image.new("RGB", (12, 14), "red") as im:
            im.save(stream, "PNG")
        with patch.object(Image.Image, "load", side_effect=AssertionError("pixel decode")):
            with patch.object(self.assets, "_verify", wraps=self.assets._verify) as verify:
                asset = self.assets.put_file(stream, source="bundle")
        self.assertEqual((asset.mime, asset.width, asset.height), ("image/png", 12, 14))
        self.assertTrue(verify.called)
        self.assertTrue(all(call.kwargs == {"decode": False} for call in verify.call_args_list))
        self.assertFalse(stream.closed)

    def test_webp_large_tail_never_enters_whole_file_decoder_or_unbounded_read(self):
        for lossless, mode in ((False, "RGB"), (True, "RGB"), (False, "RGBA")):
            output = io.BytesIO()
            color = (200, 30, 60, 100) if mode == "RGBA" else "red"
            with Image.new(mode, (12, 14), color) as image:
                image.save(output, "WEBP", lossless=lossless)
            payload = output.getvalue() + b"x" * (2 * 1024 * 1024)

            class ReadSpy(io.BytesIO):
                def read(self, size=-1):
                    self.assert_bounded(size)
                    return super().read(size)

                @staticmethod
                def assert_bounded(size):
                    if size < 0 or size > 1024 * 1024:
                        raise AssertionError(f"unbounded read: {size}")

            original_open = Path.open

            def open_file(path, mode="r", *args, **kwargs):
                if mode == "rb" and path.name.endswith(".webp"):
                    return ReadSpy(payload)
                return original_open(path, mode, *args, **kwargs)

            with (
                self.subTest(lossless=lossless, mode=mode),
                patch.object(Image, "open", side_effect=AssertionError("WebP whole-file decoder")),
            ):
                self.assertEqual(asset_module.sniff(payload), ("image/webp", 12, 14))
                asset = self.assets.put_file(ReadSpy(payload))
                self.assertEqual((asset.mime, asset.width, asset.height), ("image/webp", 12, 14))
                with patch.object(Path, "open", open_file):
                    self.assertTrue(
                        self.assets._matches(self.assets.path(asset), asset, decode=False)
                    )

    def test_supported_and_legacy_media_metadata_matches_pillow_for_small_images(self):
        for fmt in ("PNG", "JPEG", "GIF", "WEBP", "BMP", "TIFF"):
            output = io.BytesIO()
            with Image.new("RGB", (12, 14), "red") as image:
                image.save(output, fmt)
            payload = output.getvalue()
            with Image.open(io.BytesIO(payload)) as old_image:
                expected = (
                    asset_module.PIL_MIME.get(old_image.format, "application/octet-stream"),
                    old_image.width,
                    old_image.height,
                )
            with self.subTest(fmt=fmt):
                self.assertEqual(asset_module.sniff(payload), expected)
                asset = self.assets.put(payload)
                imported = self.assets.put_file(io.BytesIO(payload))
                self.assertEqual((imported.mime, imported.width, imported.height), expected)
                self.assertTrue(self.assets._matches(self.assets.path(asset), asset, decode=False))

    def test_unbounded_identified_plugin_probe_fails_explicitly_without_bin_fallback(self):
        def greedy(stream, **kwargs):
            stream.read()
            raise AssertionError("oversized plugin read reached source")

        with patch.object(Image, "open", greedy):
            with self.assertRaisesRegex(ValueError, "probing byte limit"):
                asset_module.sniff(b"\x89PNG\r\n\x1a\n" + b"x" * (2 * 1024 * 1024))

    def test_large_unknown_binary_and_json_are_not_misread_as_generic_image_headers(self):
        for prefix in (b"\0", b"unknown", b"{"):
            payload = prefix + b"x" * (2 * 1024 * 1024)
            expected = "application/json" if prefix == b"{" else "application/octet-stream"
            with self.subTest(prefix=prefix):
                self.assertEqual(asset_module.sniff(payload), (expected, None, None))
                asset = self.assets.put_file(io.BytesIO(payload))
                self.assertEqual(asset.mime, expected)

    def test_webp_probe_budget_threshold_is_continuous_and_bomb_guard_is_retained(self):
        output = io.BytesIO()
        with Image.new("RGBA", (12, 14), (200, 30, 60, 100)) as image:
            image.save(output, "WEBP")
        encoded = output.getvalue()
        with patch.object(asset_module, "MEDIA_HEADER_BUDGET", 512):
            for size in (495, 496, 497, 511, 512, 513):
                with self.subTest(size=size):
                    payload = encoded + b"x" * (size - len(encoded))
                    self.assertEqual(asset_module.sniff(payload), ("image/webp", 12, 14))
        payload = encoded + b"x" * (2 * 1024 * 1024)
        with patch.object(Image, "MAX_IMAGE_PIXELS", 1):
            with self.assertRaises(Image.DecompressionBombError):
                asset_module.sniff(payload)

    def test_small_malformed_webp_retains_pillow_rejection(self):
        for kind in (b"VP8X", b"VP8L", b"VP8 "):
            payload = b"RIFF\x16\0\0\0WEBP" + kind + b"\x0a\0\0\0" + b"\0" * 10
            with self.subTest(kind=kind):
                self.assertEqual(
                    asset_module.sniff(payload), ("application/octet-stream", None, None)
                )

    def test_large_generic_legacy_formats_keep_header_dimensions(self):
        for fmt in ("IM", "TGA"):
            output = io.BytesIO()
            with Image.new("RGB", (12, 14), "red") as image:
                image.save(output, fmt)
            payload = output.getvalue() + b"x" * (2 * 1024 * 1024)
            with self.subTest(fmt=fmt):
                self.assertEqual(asset_module.sniff(payload), ("application/octet-stream", 12, 14))
        payload = bytearray(2 * 1024 * 1024)
        payload[2048:2052] = b"PCD_"
        self.assertEqual(asset_module.sniff(bytes(payload)), ("application/octet-stream", 768, 512))

    def test_webp_threshold_in_fresh_process_before_pillow_plugin_initialization(self):
        output = io.BytesIO()
        with Image.new("RGB", (12, 14), "red") as image:
            image.save(output, "WEBP")
        payload = output.getvalue()
        path = Path(self.tmp.name) / "threshold.webp"
        path.write_bytes(payload + b"x" * (1048560 - len(payload)))
        result = subprocess.run(
            [
                sys.executable,
                "-X",
                "utf8",
                "-c",
                (
                    "import sys; from pathlib import Path; "
                    "from mio_server.assets import sniff; "
                    "assert sniff(Path(sys.argv[1]).read_bytes()) == ('image/webp', 12, 14)"
                ),
                str(path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            cwd=Path(__file__).resolve().parents[1],
            timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_corrupt_hash_skips_publication_and_late_failure_rolls_back_metadata(self):
        data, aid = archive(corrupt=True)
        result = bundle.import_series(self.store, self.assets, data)
        self.assertEqual(result["bad_assets"], [f"assets/{aid}.bin"])
        self.assertEqual(self.store.asset_ids(), set())
        before = len(self.store.list_series())
        data, _ = archive(invalid_series=True)
        with self.assertRaises(ValueError):
            bundle.import_series(self.store, self.assets, data)
        self.assertEqual(self.store.asset_ids(), set())
        self.assertEqual(len(self.store.list_series()), before)
        self.assertFalse(list(self.assets.root.rglob("*.publishing")))

    def test_json_limit_is_checked_before_read_and_writer_is_symmetric(self):
        data, _ = archive()
        for constant in ("MAX_JSON_BYTES", "MAX_TOTAL_JSON_BYTES"):
            with self.subTest(constant=constant), patch.object(bundle, constant, 10):
                with patch.object(zipfile.ZipExtFile, "read", side_effect=AssertionError("read")):
                    with self.assertRaisesRegex(bundle.BundleError, "JSON"):
                        bundle.import_series(self.store, self.assets, data)
                series = self.store.create_series(Series(title="Writer fixture"))
                snapshot = bundle.freeze_series(self.store, self.assets, series.id)
                output = Path(self.tmp.name) / "too-large.zip"
                with self.assertRaisesRegex(bundle.BundleError, "JSON"):
                    bundle.write_series(snapshot, self.assets, output)
                self.assertFalse(output.exists())

    def test_corrupt_zip_member_rolls_back_and_closes_staging_files(self):
        data, _ = archive()
        original_temp = tempfile.TemporaryFile
        original_read = zipfile.ZipExtFile.read
        opened = []

        def temporary():
            stream = original_temp()
            opened.append(stream)
            return stream

        def corrupt(member, size=-1):
            if member.name.startswith("assets/"):
                raise zipfile.BadZipFile("CRC failure")
            return original_read(member, size)

        with patch.object(tempfile, "TemporaryFile", temporary):
            with patch.object(zipfile.ZipExtFile, "read", corrupt):
                with self.assertRaises(bundle.BundleError):
                    bundle.import_series(self.store, self.assets, data)
        self.assertTrue(opened)
        self.assertTrue(all(stream.closed for stream in opened))
        self.assertEqual(self.store.list_series(), [])
        self.assertEqual(self.store.asset_ids(), set())

    def test_duplicate_members_are_rejected_before_repeated_materialization(self):
        import warnings

        data, _ = archive()
        output = io.BytesIO(data)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(output, "a") as zipped:
                zipped.writestr("series.json", Series(title="Duplicate").model_dump_json())
        with patch.object(zipfile.ZipExtFile, "read", side_effect=AssertionError("read")):
            with self.assertRaises(bundle.BundleError):
                bundle.import_series(self.store, self.assets, output.getvalue())


class BundleUploadAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_worker_import_keeps_loop_progressing_and_upload_is_file_backed(self):
        started, release = threading.Event(), threading.Event()
        loop_thread = threading.get_ident()
        observed = []

        def importer(store, assets, data):
            observed.append(data)
            self.assertNotEqual(threading.get_ident(), loop_thread)
            self.assertTrue(hasattr(data, "read"))
            self.assertEqual(data.read(), b"fixture archive")
            started.set()
            self.assertTrue(release.wait(2))
            return {"ok": True}

        async def receive():
            return {"type": "http.request", "body": b"fixture archive", "more_body": False}

        request = Request({"type": "http", "method": "POST", "path": "/"}, receive)
        ctx = SimpleNamespace(store=None, assets=None)
        with patch.object(bundle, "import_series", importer):
            task = asyncio.create_task(system.import_bundle(ctx, request))
            try:
                for _ in range(100):
                    if started.is_set() or task.done():
                        break
                    await asyncio.sleep(0.005)
                self.assertTrue(started.is_set())
                self.assertFalse(task.done())
            finally:
                release.set()
            self.assertEqual(await task, {"ok": True})
        self.assertTrue(observed[0].closed)

    async def test_upload_limits_disconnect_and_import_failure_close_temporary_file(self):
        original = tempfile.TemporaryFile
        for failure in ("oversized", "empty", "disconnect", "import"):
            opened = []

            def temporary():
                stream = original()
                opened.append(stream)
                return stream

            async def receive():
                if failure == "disconnect":
                    return {"type": "http.disconnect"}
                return {
                    "type": "http.request",
                    "body": b"" if failure == "empty" else b"abc",
                    "more_body": False,
                }

            request = Request({"type": "http", "method": "POST", "path": "/"}, receive)
            with self.subTest(failure=failure), patch.object(tempfile, "TemporaryFile", temporary):
                with patch.object(system, "MAX_BUNDLE", 1 if failure == "oversized" else 100):
                    with patch.object(bundle, "import_series", side_effect=ValueError("invalid")):
                        with self.assertRaises(Exception):
                            await system.import_bundle(
                                SimpleNamespace(store=None, assets=None), request
                            )
            self.assertTrue(opened)
            self.assertTrue(all(stream.closed for stream in opened))
