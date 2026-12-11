"""Cancellation cannot close upload files still owned by a bundle worker."""

import asyncio
import tempfile
import threading
import unittest
from contextvars import ContextVar
from types import SimpleNamespace
from unittest.mock import patch

import anyio
from starlette.requests import Request

from mio_server.api import system


class BundleImportCancellationTests(unittest.IsolatedAsyncioTestCase):
    async def wait_started(self, event):
        async with asyncio.timeout(3):
            while not event.is_set():
                await asyncio.sleep(0.005)

    async def exercise(self, phase, *, level_cancel=False, worker_failure=False):
        started, release = threading.Event(), threading.Event()
        opened, observations, scopes = [], [], []
        original_temp = tempfile.TemporaryFile
        operation_context = ContextVar("bundle_test_operation", default="missing")

        def pause(stream):
            self.assertEqual(operation_context.get(), "caller operation")
            started.set()
            if not release.wait(5):
                raise AssertionError("worker was not released")
            observations.append(stream.closed)
            if worker_failure:
                raise ValueError("worker failure after cancellation")

        class Upload:
            def __init__(self):
                self.stream = original_temp()
                opened.append(self.stream)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.stream.close()

            def __getattr__(self, name):
                return getattr(self.stream, name)

            def write(self, data):
                if phase == "write":
                    pause(self.stream)
                return self.stream.write(data)

        def importer(store, assets, upload):
            if phase == "import":
                pause(upload.stream)
            return {"ok": True}

        async def receive():
            return {"type": "http.request", "body": b"fixture", "more_body": False}

        request = Request({"type": "http", "method": "POST", "path": "/"}, receive)

        async def invoke():
            if level_cancel:
                with anyio.CancelScope() as scope:
                    scopes.append(scope)
                    await system.import_bundle(SimpleNamespace(store=None, assets=None), request)
                return scope.cancelled_caught
            return await system.import_bundle(SimpleNamespace(store=None, assets=None), request)

        with (
            patch.object(system.tempfile, "TemporaryFile", Upload),
            patch.object(system.B, "import_series", importer),
        ):
            token = operation_context.set("caller operation")
            try:
                task = asyncio.create_task(invoke())
            finally:
                operation_context.reset(token)
            try:
                await self.wait_started(started)
                if level_cancel:
                    scopes[0].cancel()
                else:
                    task.cancel()
                await asyncio.sleep(0.02)
                self.assertFalse(task.done())
                self.assertFalse(opened[0].closed)
                if not level_cancel:
                    task.cancel()
                    await asyncio.sleep(0.02)
                    self.assertFalse(task.done())
                    self.assertFalse(opened[0].closed)
            finally:
                release.set()
            if level_cancel:
                self.assertTrue(await task)
            else:
                with self.assertRaises(asyncio.CancelledError):
                    await task
        self.assertEqual(observations, [False])
        self.assertTrue(opened[0].closed)

    async def test_repeated_task_cancel_during_upload_write(self):
        await self.exercise("write")

    async def test_repeated_task_cancel_during_import(self):
        await self.exercise("import")

    async def test_worker_failure_after_cancel_preserves_cancellation(self):
        await self.exercise("import", worker_failure=True)

    async def test_anyio_level_cancel_during_upload_write(self):
        await self.exercise("write", level_cancel=True)

    async def test_anyio_level_cancel_during_import(self):
        await self.exercise("import", level_cancel=True)
