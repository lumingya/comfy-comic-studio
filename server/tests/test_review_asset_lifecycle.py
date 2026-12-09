"""Real asset publication, transaction rollback and garbage-collection boundaries."""

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from mio_server.assets import AssetStore
from mio_server.bundle import FORMAT, VERSION, import_series
from mio_server.jobs import ItemSpec, JobEngine
from mio_server.storage import SQLiteStore


class AssetLifecycleTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = SQLiteStore(self.root / "db.sqlite3")
        self.addCleanup(self.store.close)
        self.assets = AssetStore(self.root / "assets", self.store)

    def test_failed_bundle_metadata_transaction_leaves_reclaimable_formal_file(self):
        data = b"synthetic invalid bundle asset"
        asset = self.assets.describe(data)
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as archive:
            archive.writestr("manifest.json", json.dumps({"format": FORMAT, "version": VERSION}))
            archive.writestr("series.json", "{}")
            archive.writestr(f"assets/{asset.id}.bin", data)
        with self.assertRaises(ValueError):
            import_series(self.store, self.assets, stream.getvalue())
        self.assertFalse(self.store.asset_ids())
        self.assertTrue(self.assets.path(asset).exists())
        self.assertEqual(self.assets.collect_garbage(set()), [asset.id])
        self.assertFalse(self.assets.path(asset).exists())

    def test_failed_unlink_keeps_metadata_for_a_later_retry(self):
        asset = self.assets.put(b"synthetic occupied asset")
        target, unlink = self.assets.path(asset), Path.unlink

        def occupied(path, *args, **kwargs):
            if path == target:
                raise PermissionError("synthetic occupied file")
            return unlink(path, *args, **kwargs)

        with patch.object(Path, "unlink", occupied):
            with self.assertRaises(PermissionError):
                self.assets.collect_garbage(set())
        self.assertIn(asset.id, self.store.asset_ids())
        self.assertTrue(target.exists())
        self.assertEqual(self.assets.collect_garbage(set()), [asset.id])
        self.assertFalse(target.exists())

    def test_formal_orphans_keep_explicit_and_frozen_job_references(self):
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)
        self.assets.retained_results = engine.retained_result_assets
        self.assets.retained_guard = lambda: engine.lock
        assets = [self.assets.put(f"synthetic {index}".encode()) for index in range(3)]
        for asset in assets:
            self.store.forget_asset(asset.id)
        job = engine.submit("probe", [ItemSpec({"asset_id": assets[1].id})], paused=True)
        self.assertEqual(self.assets.collect_garbage({assets[0].id}), [assets[2].id])
        self.assertTrue(self.assets.path(assets[0]).exists())
        self.assertTrue(self.assets.path(assets[1]).exists())
        engine.delete(job["id"])
        self.assertEqual(self.assets.collect_garbage({assets[0].id}), [assets[1].id])

    def test_formal_orphan_hard_link_is_rejected_without_removing_either_name(self):
        asset = self.assets.put(b"synthetic linked asset")
        target = self.assets.path(asset)
        self.store.forget_asset(asset.id)
        link = self.root / "keep.bin"
        try:
            os.link(target, link)
        except OSError as exc:
            self.skipTest(f"hard links unavailable: {exc}")
        with self.assertRaises(ValueError):
            self.assets.collect_garbage(set())
        self.assertEqual(target.read_bytes(), b"synthetic linked asset")
        self.assertEqual(link.read_bytes(), b"synthetic linked asset")

    def test_import_and_publish_cannot_invert_store_and_asset_locks(self):
        # Keep a deliberately blocked candidate inside a child so regression failure
        # cannot leak threads or keep the unittest process alive.
        code = r"""
import io, json, os, sys, threading, zipfile
from pathlib import Path
from mio_server.assets import AssetStore
from mio_server.storage import SQLiteStore
from mio_server.bundle import import_series, FORMAT, VERSION
from mio_server.models import Series
root = Path(sys.argv[1])
store = SQLiteStore(root / 'child.sqlite3')
assets = AssetStore(root / 'child-assets', store)
stream = io.BytesIO()
data = b'import synthetic'
asset = assets.describe(data)
with zipfile.ZipFile(stream, 'w') as archive:
    archive.writestr('manifest.json', json.dumps({'format': FORMAT, 'version': VERSION}))
    archive.writestr('series.json', Series(title='synthetic').model_dump_json())
    archive.writestr('assets/' + asset.id + '.bin', data)
importing, waiting_for_store = threading.Event(), threading.Event()
real, store_lock = assets._lock, store.lock
class ObservedStore:
    def __enter__(self):
        if threading.current_thread().name == 'publisher': waiting_for_store.set()
        store_lock.acquire()
        return self
    def __exit__(self, *args): store_lock.release()
    def __getattr__(self, name): return getattr(store_lock, name)
store.lock = ObservedStore()
class ObservedLock:
    def __enter__(self):
        if threading.current_thread().name == 'importer':
            importing.set()
            if not waiting_for_store.wait(3): raise RuntimeError('publisher did not request store')
        real.acquire()
        return self
    def __exit__(self, *args): real.release()
assets._lock = ObservedLock()
errors = []
def run(action):
    try: action()
    except BaseException as exc: errors.append(repr(exc))
i = threading.Thread(name='importer', target=lambda: run(lambda: import_series(store, assets, stream.getvalue())), daemon=True)
p = threading.Thread(name='publisher', target=lambda: run(lambda: assets.put(b'publish synthetic')), daemon=True)
i.start()
assert importing.wait(3)
p.start()
i.join(1); p.join(1)
ok = not i.is_alive() and not p.is_alive() and not errors
print(json.dumps({'completed':ok,'importer_alive':i.is_alive(),'publisher_alive':p.is_alive(),'errors':errors}),flush=True)
os._exit(0 if ok else 1)
"""
        result = subprocess.run(
            [sys.executable, "-X", "utf8", "-c", code, str(self.root)],
            cwd=Path(__file__).resolve().parents[1],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_source_export_and_gc_or_publication_follow_the_same_lock_order(self):
        code = r"""
import json, os, sys, threading
from pathlib import Path
from types import SimpleNamespace
from mio_server.assets import AssetStore
from mio_server.storage import SQLiteStore
from mio_server.jobs import JobEngine
from mio_server.models import Series
from mio_server.exporting import ExportService
root, action, contender_kind = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
store = SQLiteStore(':memory:')
engine = JobEngine(autostart=False)
assets = AssetStore(root / 'source-assets', store)
assets.retained_results = engine.retained_result_assets
assets.retained_guard = lambda: engine.lock
series = store.create_series(Series(title='synthetic source'))
service = ExportService(SimpleNamespace(data_dir=root,store=store,engine=engine,assets=assets,registry=None))
has_asset, contender_started = threading.Event(), threading.Event()
class Observed:
    def __init__(self, lock, asset=False): self.lock, self.asset = lock, asset
    def __enter__(self):
        if threading.current_thread().name == 'contender': contender_started.set()
        self.lock.acquire()
        if self.asset and threading.current_thread().name == 'source' and not has_asset.is_set():
            has_asset.set()
            if not contender_started.wait(3): raise RuntimeError('contender did not start')
        return self
    def __exit__(self, *args): self.lock.release()
    def __getattr__(self, name): return getattr(self.lock,name)
engine.lock, store.lock, assets._lock = Observed(engine.lock), Observed(store.lock), Observed(assets._lock,True)
errors = []
def run(fn):
    try: fn()
    except BaseException as exc: errors.append(repr(exc))
options = {'series_id':series.id}
source_fn = lambda: getattr(service,action)('source',options)
contender_fn = (lambda: assets.collect_garbage(set())) if contender_kind == 'gc' else (lambda: assets.put(b'synthetic source concurrent asset'))
source = threading.Thread(name='source',target=lambda:run(source_fn),daemon=True)
contender = threading.Thread(name='contender',target=lambda:run(contender_fn),daemon=True)
source.start()
assert has_asset.wait(3)
contender.start()
source.join(1); contender.join(1)
ok = not source.is_alive() and not contender.is_alive() and not errors
print(json.dumps({'completed':ok,'errors':errors}),flush=True)
os._exit(0 if ok else 1)
"""
        for action in ("submit", "response"):
            for contender in ("gc", "publish"):
                with self.subTest(action=action, contender=contender):
                    result = subprocess.run(
                        [
                            sys.executable,
                            "-X",
                            "utf8",
                            "-c",
                            code,
                            str(self.root),
                            action,
                            contender,
                        ],
                        cwd=Path(__file__).resolve().parents[1],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        timeout=10,
                    )
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
