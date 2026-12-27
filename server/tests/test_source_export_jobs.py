"""Editable source jobs freeze metadata and retain immutable, streamed source assets."""

import asyncio
import io
import json
import zipfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote

from fastapi.testclient import TestClient

from mio_server import bundle
from mio_server.api import create_app
from mio_server.context import AppContext
from mio_server.jobs import Canceled
from mio_server.models import Episode, Panel, Series, Take

from .api_harness import LOCAL, ApiCase, FakeComfy, FakeLLM
from .test_compile_executor import png
from .test_jobs import drain


class SourceExportTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.asset = self.ctx.assets.put(png((20, 40, 60)), source="source fixture")
        self.series = self.ctx.store.create_series(
            Series(title="源文件 <雨>", cover_asset_id=self.asset.id)
        )
        panel = Panel(order=0, description="Original frame")
        self.episode = self.ctx.store.create_episode(
            Episode(
                series_id=self.series.id,
                title="Original chapter",
                order=0,
                panels=[panel],
                takes=[Take(panel_id=panel.id, asset_id=self.asset.id)],
            )
        )

    def submit(self, key="source-fixture", series_id=None):
        return self.ok(
            self.client.post(
                "/api/export/jobs/source",
                json={"series_id": series_id or self.series.id, "idempotency_key": key},
            ),
            202,
        )

    def archive(self, job):
        path, _ = self.ctx.exports.result(job["id"])
        return zipfile.ZipFile(path)

    def restart(self):
        self.ctx.close()
        self.ctx = AppContext.create(
            self.tmp,
            autostart=False,
            llm_factory=FakeLLM,
            comfy_client_factory=FakeComfy,
            seed_instance=False,
        )
        self.addCleanup(self.ctx.close)
        self.client = TestClient(create_app(self.ctx, serve_web=False), base_url=LOCAL)

    def test_freezes_all_documents_and_assets_without_adoption_then_round_trips(self):
        job = self.submit()
        self.assertEqual(job["owner"], self.series.id)
        self.ctx.store.update_series(self.series.id, lambda s: setattr(s, "title", "Changed"))
        self.ctx.store.update_episode(
            self.episode.id, lambda e: setattr(e.panels[0], "description", "Changed frame")
        )
        self.assertEqual(self.submit()["id"], job["id"])
        done = self.drain(job)
        with self.archive(done) as archive:
            self.assertEqual(json.loads(archive.read("series.json"))["title"], self.series.title)
            self.assertEqual(
                json.loads(archive.read(f"episodes/{self.episode.id}.json"))["panels"][0][
                    "description"
                ],
                "Original frame",
            )
            self.assertEqual(
                archive.read(f"assets/{self.ctx.assets.path(self.asset).name}"), png((20, 40, 60))
            )
        download = self.client.get(f"/api/export/jobs/{job['id']}/file")
        self.assertEqual(download.status_code, 200)
        self.assertIn("源文件 _雨_.mio.zip", unquote(download.headers["content-disposition"]))
        again = self.client.get(f"/api/export/jobs/{job['id']}/file")
        self.assertEqual(again.content, download.content)
        self.assertEqual(again.headers["etag"], download.headers["etag"])
        imported = self.ok(self.client.post("/api/bundles", content=download.content), 201)
        self.assertEqual(imported["bad_assets"], [])
        restored = self.ctx.store.list_episodes(imported["series_id"])[0]
        self.assertEqual(restored.panels[0].description, "Original frame")

    def test_empty_work_does_not_require_images_or_an_episode(self):
        title = "雨后书店" * 24 + "/上卷"
        empty = self.ctx.store.create_series(Series(title=title))
        job = self.drain(self.submit("empty", empty.id))
        _, info = self.ctx.exports.result(job["id"])
        self.assertTrue(info["filename"].endswith("_上卷.mio.zip"))
        self.assertLessEqual(len(info["filename"].encode()), 220)
        with self.archive(job) as archive:
            self.assertEqual(json.loads(archive.read("series.json"))["title"], title)
            manifest = json.loads(archive.read("manifest.json"))
            self.assertEqual(
                manifest["counts"], {"episodes": 0, "assets": 0, "workflows": 0, "profiles": 0}
            )

    def test_source_downloads_do_not_emit_episode_render_hooks(self):
        # The legacy bundle endpoint never invoked render hooks. In particular,
        # a hook that writes assets must not run while the source lock is held.
        with patch.object(self.ctx.hooks, "action") as action:
            self.drain(self.submit())
            response = self.client.get(f"/api/series/{self.series.id}/bundle")
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("episode.exported", [call.args[0] for call in action.call_args_list])

    def test_canceled_snapshot_retains_assets_through_restart_retry_and_releases_on_delete(self):
        job = self.submit()
        self.ctx.engine.cancel(job["id"])
        self.ctx.store.update_series(self.series.id, lambda s: setattr(s, "cover_asset_id", None))
        self.ctx.store.update_episode(self.episode.id, lambda e: setattr(e, "takes", []))
        self.assertNotIn(self.asset.id, self.ctx.assets.collect_garbage(set()))
        self.restart()
        self.assertNotIn(self.asset.id, self.ctx.assets.collect_garbage(set()))
        self.ctx.engine.retry(job["id"])
        self.drain(job)
        with self.archive(job) as archive:
            self.assertTrue(archive.read(f"assets/{self.ctx.assets.path(self.asset).name}"))
        self.ctx.engine.delete(job["id"])
        self.assertIn(self.asset.id, self.ctx.assets.collect_garbage(set()))

    def test_failed_write_retries_same_snapshot_and_removes_partial_output(self):
        job = self.submit()
        with patch.object(bundle, "write_series", side_effect=OSError("disk unavailable")):
            failed = drain(self.ctx.engine, job["id"])
        self.assertEqual(failed["state"], "failed")
        folder = self.ctx.exports.root / job["id"]
        self.assertEqual(list(folder.iterdir()), [])
        self.ctx.store.update_series(self.series.id, lambda s: setattr(s, "title", "Changed"))
        self.restart()
        self.ctx.engine.retry(job["id"])
        self.drain(job)
        with self.archive(job) as archive:
            self.assertEqual(json.loads(archive.read("series.json"))["title"], self.series.title)

    def test_stream_checks_cancellation_inside_a_large_asset_and_cleans_its_partial(self):
        asset = self.ctx.assets.put(b"x" * (3 * 1024 * 1024), source="large")
        self.ctx.store.update_series(
            self.series.id, lambda s: setattr(s, "cover_asset_id", asset.id)
        )
        snapshot = self.ctx.exports.freeze("source", {"series_id": self.series.id})
        path = self.ctx.exports.root / "cancel-source.zip"
        started = False
        reads = []
        original = Path.open

        class Reader:
            def __init__(self, stream):
                self.stream = stream

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.stream.close()

            def read(self, size):
                nonlocal started
                self.assert_size(size)
                reads.append(size)
                chunk = self.stream.read(size)
                started = True
                return chunk

            @staticmethod
            def assert_size(size):
                if size <= 0 or size > 1024 * 1024:
                    raise AssertionError("unbounded asset read")

        def open_file(current, mode="r", *args, **kwargs):
            stream = original(current, mode, *args, **kwargs)
            return (
                Reader(stream)
                if current == self.ctx.assets.path(asset) and mode == "rb"
                else stream
            )

        def checkpoint():
            if started:
                raise Canceled()

        with patch.object(Path, "open", open_file), self.assertRaises(Canceled):
            self.ctx.exports.write(snapshot, path, checkpoint=checkpoint)
        self.assertTrue(reads)
        self.assertFalse(path.exists())

    def test_source_limits_and_corrupt_asset_remove_partial_output(self):
        snapshot = self.ctx.exports.freeze("source", {"series_id": self.series.id})
        path = self.ctx.exports.root / "limited-source.zip"
        for setting, value in (("MAX_ENTRIES", 1), ("MAX_UNPACKED", 1)):
            with self.subTest(setting=setting), patch.object(bundle, setting, value):
                with self.assertRaises(bundle.BundleError):
                    self.ctx.exports.write(snapshot, path)
                self.assertFalse(path.exists())
        self.ctx.assets.path(self.asset).write_bytes(b"corrupt")
        with self.assertRaises(bundle.BundleError):
            self.ctx.exports.write(snapshot, path)
        self.assertFalse(path.exists())

    def test_direct_download_cleans_after_success_and_a_broken_send(self):
        response = self.client.get(f"/api/series/{self.series.id}/bundle")
        self.assertEqual(response.status_code, 200)
        self.assertFalse(list(self.ctx.exports.root.glob("download-*")))
        response = self.ctx.exports.response("source", {"series_id": self.series.id})
        self.assertTrue(Path(response.path).exists())

        async def broken_send(message):
            raise OSError("client disconnected")

        async def receive():
            return {"type": "http.disconnect"}

        with self.assertRaises(OSError):
            asyncio.run(
                response({"type": "http", "method": "GET", "headers": []}, receive, broken_send)
            )
        self.assertFalse(list(self.ctx.exports.root.glob("download-*")))

    def test_public_source_export_uses_write_scope_and_download_uses_read(self):
        headers = {}
        for scope in ("read", "write"):
            token = self.ok(
                self.client.post("/api/tokens", json={"name": scope, "scopes": [scope]}), 201
            )
            headers[scope] = {"Authorization": f"Bearer {token['token']}"}
        url = "/api/v2/export/jobs/source"
        body = {"series_id": self.series.id}
        self.assertEqual(self.client.post(url, json=body).status_code, 401)
        self.assertEqual(self.client.post(url, json=body, headers=headers["read"]).status_code, 403)
        job = self.ok(self.client.post(url, json=body, headers=headers["write"]), 202)
        self.drain(job)
        file_url = f"/api/v2/export/jobs/{job['id']}/file"
        self.assertEqual(self.client.get(file_url).status_code, 401)
        download = self.client.get(file_url, headers=headers["read"])
        self.assertEqual(download.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(download.content)) as archive:
            self.assertEqual(json.loads(archive.read("manifest.json"))["series_id"], self.series.id)
