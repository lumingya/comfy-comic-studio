"""Running workers must retain ownership while a later stage uploads its input."""

import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from mio_server.assets import AssetStore
from mio_server.comfy import compile as C
from mio_server.comfy.executor import ComfyRenderExecutor
from mio_server.jobs import COMFY, ItemSpec, JobConflict, JobEngine
from mio_server.storage import SQLiteStore

from .test_compile_executor import FakeClient, builtin, png


class RunningReconcileTests(unittest.TestCase):
    def test_reconcile_rejects_live_worker_and_preserves_cancellation(self):
        entered = threading.Event()
        release = threading.Event()

        class PausedClient(FakeClient):
            def upload_image(self, data, filename, subfolder="mio"):
                entered.set()
                if not release.wait(5):
                    raise TimeoutError("second stage upload gate timed out")
                return super().upload_image(data, filename, subfolder)

        with tempfile.TemporaryDirectory() as tmp:
            store = SQLiteStore(Path(tmp) / "store.sqlite")
            assets = AssetStore(Path(tmp) / "assets", store)
            engine = JobEngine(autostart=False)
            with (
                patch.object(FakeClient, "graphs", []),
                patch.object(FakeClient, "uploads", []),
                patch.object(FakeClient, "mode", "ok"),
            ):
                try:
                    engine.pool.set_instances(
                        [
                            SimpleNamespace(
                                id="fake", base_url="http://fake", capacity=1, enabled=True
                            )
                        ]
                    )
                    engine.register("comfy.render", ComfyRenderExecutor(assets, PausedClient))
                    init = assets.put(png())
                    first = C.compile_workflow(builtin("builtin_t2i_sdxl"), {"prompt": "test"})
                    second = C.compile_workflow(
                        builtin("builtin_i2i_tile"),
                        {"prompt": "test", "init": C.asset_value(init.id)},
                    )
                    job = engine.submit(
                        "comfy.render",
                        [
                            ItemSpec(
                                {
                                    "stages": [first.to_json(), second.to_json()],
                                    "feeds": [[], list(second.uploads)],
                                },
                                resource=COMFY,
                            )
                        ],
                    )
                    jid = job["id"]
                    engine.tick()
                    self.assertTrue(entered.wait(5), "second stage upload was not reached")
                    self.assertEqual(len(FakeClient.graphs), 1)
                    worker = engine.running[(jid, 0)]
                    # Subtests keep the cancellation assertions observable even when
                    # reconcile unexpectedly succeeds and changes the running state.
                    with self.subTest("reconcile rejects the active worker"):
                        with self.assertRaises(JobConflict):
                            engine.resolve(jid, 0, "reconcile")
                    with self.subTest("running ownership is preserved"):
                        self.assertEqual(engine.get(jid)["items"][0]["state"], "running")
                    engine.cancel(jid)
                    with self.subTest("cancel signals the active worker"):
                        self.assertTrue(worker.cancelled.is_set())
                    release.set()
                    deadline = time.monotonic() + 5
                    while engine.running and time.monotonic() < deadline:
                        time.sleep(0.005)
                    self.assertFalse(engine.running, "worker did not exit")
                    with self.subTest("cancel prevents the second upstream submission"):
                        self.assertEqual(len(FakeClient.graphs), 1)
                finally:
                    release.set()
                    engine.close()
                    store.close()
