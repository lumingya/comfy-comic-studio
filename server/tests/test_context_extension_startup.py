"""Extension ownership transfers only after application startup succeeds."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from contextlib import ExitStack, contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from mio_server.context import AppContext
from mio_server.extensions.manager import ExtensionManager
from mio_server.jobs import JobEngine
from mio_server.storage import SQLiteStore


class IdleService:
    def __init__(self, *args, **kwargs):
        pass

    def close(self):
        pass

    def attach(self, hooks):
        pass


MAIN = """
context = None

def activate(mio):
    global context
    context = mio.internal
    mio.service(context.startup_service)

def deactivate():
    context.startup_observe("module")
"""


class ContextExtensionStartupTests(unittest.TestCase):
    @contextmanager
    def fixture(self, failure_at=None):
        events = []
        state = SimpleNamespace(ctx=None, failure=RuntimeError("startup failed"))
        refresh = JobEngine.refresh_executor_jobs
        engine_close = JobEngine.close
        store_close = SQLiteStore.close

        def observe(ctx, name):
            # Retirement must run while both backing stores are still usable.
            ctx.store.list_docs("series")
            ctx.engine.db.execute("SELECT 1").fetchone()
            events.append(name)

        def load(manager):
            ctx = state.ctx = manager.ctx
            ctx.startup_observe = lambda name: observe(ctx, name)
            ctx.startup_service = SimpleNamespace(close=lambda: observe(ctx, "service"))
            folder = manager.root / "startup-demo"
            folder.mkdir(parents=True)
            (folder / "mio-extension.json").write_text(
                json.dumps({"id": "startup-demo", "name": "Startup demo", "main": "main.py"}),
                encoding="utf-8",
            )
            (folder / "main.py").write_text(MAIN, encoding="utf-8")
            self.assertEqual(
                manager.enable("startup-demo", manager.info("startup-demo").digest).status,
                "active",
            )
            if failure_at == "load_all":
                raise state.failure
            ctx.engine.startup_refresh_pending = failure_at == "refresh"

        def refresh_jobs(engine):
            if getattr(engine, "startup_refresh_pending", False):
                engine.startup_refresh_pending = False
                raise state.failure
            return refresh(engine)

        def close_engine(engine):
            engine_close(engine)
            events.append("engine")

        def close_store(store):
            store_close(store)
            events.append("store")

        with tempfile.TemporaryDirectory(prefix="mio-extension-startup-") as temporary:
            with ExitStack() as patches:
                for name in ("Updater", "Dispatcher", "ProductionQueue"):
                    patches.enter_context(patch(f"mio_server.context.{name}", IdleService))
                patches.enter_context(
                    patch(
                        "mio_server.context.update_host.runtime_lease",
                        return_value=SimpleNamespace(close=lambda: events.append("runtime")),
                    )
                )
                patches.enter_context(patch.object(ExtensionManager, "load_all", load))
                patches.enter_context(
                    patch.object(JobEngine, "refresh_executor_jobs", refresh_jobs)
                )
                patches.enter_context(patch.object(JobEngine, "close", close_engine))
                patches.enter_context(patch.object(SQLiteStore, "close", close_store))
                if failure_at == "recover":
                    patches.enter_context(
                        patch.object(JobEngine, "recover_deliveries", side_effect=state.failure)
                    )
                state.create = lambda: AppContext.create(
                    Path(temporary) / "workspace",
                    memory=True,
                    autostart=False,
                    seed_instance=False,
                )
                state.events = events
                try:
                    yield state
                finally:
                    if state.ctx is not None:
                        # Also retire the fixture on a failed regression assertion.
                        state.ctx.extensions.close()

    def test_startup_failure_retires_extensions_before_stores_and_runtime(self):
        for failure_at in ("load_all", "refresh", "recover"):
            with self.subTest(failure_at=failure_at), self.fixture(failure_at) as state:
                with self.assertRaises(RuntimeError) as caught:
                    state.create()
                self.assertIs(caught.exception, state.failure)
                self.assertEqual(state.events, ["service", "module", "engine", "store", "runtime"])
                self.assertEqual(state.ctx.extensions.loaded, {})
                self.assertNotIn("startup-demo", state.ctx.extension_services)
                self.assertNotIn("mio_ext_startup-demo", sys.modules)

    def test_success_transfers_live_extension_to_context_close(self):
        with self.fixture() as state:
            ctx = state.create()
            try:
                self.assertEqual(state.events, [])
                self.assertTrue(ctx.extensions.loaded["startup-demo"].api.active)
                self.assertIs(ctx.extension_services["startup-demo"], ctx.startup_service)
            finally:
                ctx.close()
            self.assertEqual(state.events, ["service", "module", "engine", "store", "runtime"])
            ctx.close()
            self.assertEqual(state.events, ["service", "module", "engine", "store", "runtime"])
