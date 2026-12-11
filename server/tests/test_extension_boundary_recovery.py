"""Recovery contracts for extension activation, downloads and theme responses."""

import asyncio
import copy
import gzip
import json
import shutil
import sqlite3
import sys
import tempfile
import threading
import unittest
from contextlib import contextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from httpx._decoders import GZipDecoder

from mio_server.api.theme_packages import export_theme_package
from mio_server.extensions.manager import ExtensionManager
from mio_server.extensions.marketplace import CATALOG_LIMIT, _download_to
from mio_server.registry import Registry
from mio_server.themes import parse_theme


class SyntheticExtensionSettings(SimpleNamespace):
    def model_copy(self, *, deep=False):
        return copy.deepcopy(self) if deep else copy.copy(self)


class ExtensionBoundaryRecoveryTests(unittest.TestCase):
    def test_compressed_redirect_is_rejected_before_decoding(self):
        packed = gzip.compress(b"A" * (4 * CATALOG_LIMIT))
        decoded = []
        original_decode = GZipDecoder.decode

        def decode(decoder, chunk):
            decoded.append(len(chunk))
            return original_decode(decoder, chunk)

        def handler(request):
            if request.url.path == "/redirect":
                return httpx.Response(
                    302,
                    headers={"Location": "/final", "Content-Encoding": "gzip"},
                    stream=httpx.ByteStream(packed),
                )
            return httpx.Response(200, stream=httpx.ByteStream(b"{}"))

        client_type = httpx.Client
        with tempfile.TemporaryDirectory() as temporary:
            with (
                patch(
                    "mio_server.extensions.marketplace.httpx.Client",
                    side_effect=lambda **kwargs: client_type(
                        transport=httpx.MockTransport(handler), **kwargs
                    ),
                ),
                patch.object(GZipDecoder, "decode", decode),
            ):
                rejected = False
                try:
                    _download_to(
                        "https://example.invalid/redirect", CATALOG_LIMIT, Path(temporary) / "out"
                    )
                except ValueError:
                    rejected = True
            with self.subTest("decoder boundary"):
                self.assertEqual(decoded, [], "redirect body reached the real gzip decoder")
            with self.subTest("rejection"):
                self.assertTrue(rejected, "compressed redirect was accepted")

    def test_compressed_download_is_rejected_before_decoding(self):
        packed = gzip.compress(b"A" * (4 * CATALOG_LIMIT))
        self.assertLess(len(packed), CATALOG_LIMIT)
        transport = httpx.MockTransport(
            lambda request: httpx.Response(
                200,
                headers={"Content-Encoding": "gzip", "Content-Length": str(len(packed))},
                stream=httpx.ByteStream(packed),
            )
        )
        client_type = httpx.Client
        decoded = []
        original_decode = GZipDecoder.decode

        def decode(decoder, chunk):
            decoded.append(len(chunk))
            return original_decode(decoder, chunk)

        with tempfile.TemporaryDirectory() as temporary:
            with (
                patch(
                    "mio_server.extensions.marketplace.httpx.Client",
                    side_effect=lambda **kwargs: client_type(transport=transport, **kwargs),
                ),
                patch.object(GZipDecoder, "decode", decode),
            ):
                with self.assertRaises(ValueError):
                    _download_to(
                        "https://example.invalid/catalog", CATALOG_LIMIT, Path(temporary) / "out"
                    )
            self.assertEqual(decoded, [], "untrusted gzip reached the real HTTP decoder")

    def test_system_exit_rolls_back_activation_and_propagates(self):
        self._assert_system_exit_rollback(failing_close=False)

    def test_system_exit_during_service_close_preserves_original_and_finishes_rollback(self):
        self._assert_system_exit_rollback(failing_close=True)

    def _assert_system_exit_rollback(self, *, failing_close):
        state = SyntheticExtensionSettings(extensions={}, updated_at="")

        class Store:
            def put_doc(self, value):
                nonlocal state
                state = copy.deepcopy(value)

        with tempfile.TemporaryDirectory() as temporary:
            engine = SimpleNamespace(
                hold_operation=nullcontext,
                catalog_loading=False,
                ensure_executor_source_idle=lambda source: None,
                refresh_executor_jobs=lambda: None,
            )
            services = []
            ctx = SimpleNamespace(
                data_dir=Path(temporary),
                engine=engine,
                registry=Registry(),
                extension_services={},
                settings=lambda: copy.deepcopy(state),
                store=Store(),
            )
            manager = ExtensionManager(ctx)
            folder = manager.root / "demo"
            folder.mkdir(parents=True)
            (folder / "mio-extension.json").write_text(
                json.dumps({"id": "demo", "name": "demo", "main": "main.py"}),
                encoding="utf-8",
            )
            (folder / "main.py").write_text(
                "class Service:\n"
                "    busy = False\n"
                "    closed = False\n"
                "    def close(self):\n"
                "        self.closed = True\n"
                f"        {'raise SystemExit(99)' if failing_close else 'pass'}\n"
                "def activate(mio):\n"
                "    service = Service()\n"
                "    mio._ctx.captured_services.append(service)\n"
                "    mio.service(service)\n"
                "    mio.contribute('text_provider', 'leaked', lambda: None)\n"
                "    raise SystemExit(23)\n",
                encoding="utf-8",
            )
            ctx.captured_services = services
            try:
                with self.assertRaises(SystemExit) as caught:
                    manager.enable("demo", manager.info("demo").digest)
                with self.subTest("original exit code"):
                    self.assertEqual(caught.exception.code, 23)
                with self.subTest("persisted state"):
                    self.assertFalse(
                        state.extensions.get("demo") and state.extensions["demo"].enabled
                    )
                with self.subTest("services"):
                    self.assertTrue(services[0].closed)
                    self.assertNotIn("demo", ctx.extension_services)
                with self.subTest("contributions"):
                    self.assertEqual(ctx.registry.all("text_provider"), [])
                with self.subTest("runtime"):
                    self.assertNotIn("demo", manager.loaded)
                    self.assertFalse(manager._bytecode_policy)
                    self.assertFalse(engine.catalog_loading)
            finally:
                for service in services:
                    service.closed = True
                ctx.extension_services.clear()
                manager.close()


class ThemeResponseRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_theme_export_cleans_up_when_asgi_send_fails(self):
        for failed_message in ("http.response.start", "http.response.body"):
            with self.subTest(failed_message=failed_message):
                registry = Registry()
                theme = parse_theme(
                    {"id": "probe-theme", "name": "Probe", "mode": "dark", "tokens": {}}
                )
                registry.register("theme", theme.id, theme, source="user")
                response = export_theme_package(SimpleNamespace(registry=registry), theme.id)
                archive = Path(response.path)

                async def send(message):
                    if message["type"] == failed_message:
                        raise OSError("simulated client disconnect")

                async def receive():
                    return {"type": "http.disconnect"}

                try:
                    with self.assertRaises(OSError):
                        await response(
                            {
                                "type": "http",
                                "method": "GET",
                                "headers": [],
                                "asgi": {"version": "3.0", "spec_version": "2.4"},
                            },
                            receive,
                            send,
                        )
                    self.assertFalse(archive.parent.exists(), "export temporary directory leaked")
                finally:
                    shutil.rmtree(archive.parent, ignore_errors=True)


RETIREMENT_SOURCE = """
class Service:
    busy = False
    def __init__(self, ctx, generation, index):
        self.ctx, self.generation, self.index = ctx, generation, index
        self.closed = False
    def close(self):
        self.closed = True
        self.ctx.events.append(('close', self.generation, self.index))
        error = self.ctx.close_errors.get(self.generation)
        if error and self.index == 1: raise error
def activate(mio):
    global context, generation
    context = mio._ctx
    generation = len(context.instances)
    context.instances.append(mio)
    for i in range(2): mio.service(Service(context, generation, i))
    mio.contribute('text_provider', 'demo', lambda: generation)
    if context.activation_error: raise context.activation_error
def deactivate():
    context.events.append(('deactivate', generation))
    error = context.module_errors.get(generation)
    if error: raise error
"""


@contextmanager
def retirement_fixture():
    with tempfile.TemporaryDirectory(prefix="mio-d-audit-") as tmp:
        state = SyntheticExtensionSettings(extensions={}, updated_at="")

        class Store:
            def put_doc(self, value):
                nonlocal state
                state = copy.deepcopy(value)

        engine = SimpleNamespace(
            hold_operation=nullcontext,
            catalog_loading=False,
            ensure_executor_source_idle=lambda s: None,
            refresh_executor_jobs=lambda: None,
        )
        ctx = SimpleNamespace(
            data_dir=Path(tmp),
            registry=Registry(),
            engine=engine,
            extension_services={},
            store=Store(),
            settings=lambda: copy.deepcopy(state),
            instances=[],
            events=[],
            close_errors={},
            module_errors={},
            activation_error=None,
        )
        mgr = ExtensionManager(ctx)
        folder = mgr.root / "demo"
        folder.mkdir(parents=True)
        (folder / "mio-extension.json").write_text(
            json.dumps(dict(id="demo", name="Demo", main="main.py")), encoding="utf-8"
        )
        (folder / "main.py").write_text(RETIREMENT_SOURCE, encoding="utf-8")
        try:
            yield ctx, mgr, folder
        finally:
            ctx.close_errors.clear()
            ctx.module_errors.clear()
            if "demo" in mgr.loaded:
                mgr.unload("demo")
            mgr.close()


class ExtensionModuleLifetimeTests(unittest.TestCase):
    SOURCE = """
import sys
import threading
stop = threading.Event()
worker = None
calls = 0
def activate(mio):
    global worker, context
    context = mio.internal
    context.modules.append(sys.modules[__name__])
    worker = threading.Thread(target=stop.wait, daemon=False)
    worker.start()
    if context.activation_error: raise context.activation_error
def deactivate():
    global calls
    calls += 1
    from .cleanup import run
    run(context, stop, worker)
"""

    def test_failed_activate_retires_module_resources_and_preserves_original_error(self):
        cases = (
            (RuntimeError("activate"), False),
            (RuntimeError("activate"), True),
            (SystemExit(23), True),
            (KeyboardInterrupt(), True),
            (asyncio.CancelledError("activate"), True),
        )
        for error, failing_cleanup in cases:
            with (
                self.subTest(error=type(error).__name__, failing_cleanup=failing_cleanup),
                retirement_fixture() as (ctx, mgr, folder),
            ):
                ctx.modules = []
                ctx.activation_error = error
                (folder / "main.py").write_text(self.SOURCE, encoding="utf-8")
                (folder / "cleanup.py").write_text(
                    "def run(ctx, stop, worker):\n"
                    "    stop.set()\n    worker.join(2)\n"
                    + ("    raise SystemExit(99)\n" if failing_cleanup else ""),
                    encoding="utf-8",
                )
                try:
                    if isinstance(error, Exception) and not failing_cleanup:
                        self.assertEqual(
                            mgr.enable("demo", mgr.info("demo").digest).status, "error"
                        )
                    else:
                        expected = SystemExit if isinstance(error, Exception) else type(error)
                        with self.assertRaises(expected) as caught:
                            mgr.enable("demo", mgr.info("demo").digest)
                        if isinstance(error, Exception):
                            self.assertEqual(caught.exception.code, 99)
                            self.assertIs(caught.exception.__cause__, error)
                        else:
                            self.assertIs(caught.exception, error)
                    module = ctx.modules[0]
                    self.assertEqual(module.calls, 1)
                    self.assertFalse(module.worker.is_alive())
                    self.assertNotIn("demo", mgr.loaded)
                    mgr.close()
                    self.assertEqual(module.calls, 1)
                    self.assertFalse(any(n.startswith("mio_ext_demo.") for n in sys.modules))
                finally:
                    for module in ctx.modules:
                        module.stop.set()
                        module.worker.join(2)

    def test_replacement_retirement_imports_its_own_generation(self):
        with retirement_fixture() as (ctx, mgr, folder):
            ctx.modules = []
            (folder / "main.py").write_text(self.SOURCE, encoding="utf-8")
            (folder / "cleanup.py").write_text(
                "def run(ctx, stop, worker):\n"
                "    ctx.events.append('old cleanup')\n"
                "    stop.set()\n    worker.join(2)\n",
                encoding="utf-8",
            )
            try:
                mgr.enable("demo", mgr.info("demo").digest)
                old = ctx.modules[0]
                (folder / "main.py").write_text(
                    "def activate(mio):\n    global context\n    context = mio.internal\n"
                    "def deactivate():\n    from .cleanup import run\n    run(context)\n",
                    encoding="utf-8",
                )
                (folder / "cleanup.py").write_text(
                    "def run(ctx): ctx.events.append('new cleanup')\n", encoding="utf-8"
                )
                self.assertEqual(mgr.enable("demo", mgr.info("demo").digest).status, "active")
                self.assertEqual(ctx.events, ["old cleanup"])
                self.assertFalse(old.worker.is_alive())
                self.assertNotIn(old.__name__, sys.modules)
                mgr.close()
                self.assertEqual(ctx.events, ["old cleanup", "new cleanup"])
                self.assertEqual(old.calls, 1)
                self.assertFalse(any(n.startswith("mio_ext_demo.") for n in sys.modules))
            finally:
                for module in ctx.modules:
                    module.stop.set()
                    module.worker.join(2)

    def test_rollback_preserves_prior_generation_child_imported_during_activation(self):
        source = """
import threading
def activate(mio):
    global context, worker
    context = mio.internal
    def import_child():
        if not context.begin_import.wait(2): return
        try:
            from .child import SINGLETON
            context.first_singleton = SINGLETON
        except BaseException as error:
            context.worker_error = error
        finally:
            context.import_finished.set()
    worker = threading.Thread(target=import_child, daemon=False)
    worker.start()
def read():
    from .child import SINGLETON
    return SINGLETON
def deactivate():
    context.begin_import.set()
    worker.join(2)
"""
        candidate = """
import sys
def activate(mio):
    context = mio.internal
    context.candidate_module = sys.modules[__name__]
    from .candidate_child import SINGLETON
    context.begin_import.set()
    if not context.import_finished.wait(2): raise TimeoutError('old import did not finish')
    raise context.activation_error
"""
        for stage in ("activate", "requirements"):
            for error in (RuntimeError("candidate failed"), SystemExit(27)):
                with (
                    self.subTest(stage=stage, error=type(error).__name__),
                    retirement_fixture() as (ctx, mgr, folder),
                ):
                    ctx.begin_import = threading.Event()
                    ctx.import_finished = threading.Event()
                    ctx.worker_error = None
                    (folder / "main.py").write_text(source, encoding="utf-8")
                    (folder / "child.py").write_text("SINGLETON = object()\n", encoding="utf-8")
                    mgr.enable("demo", mgr.info("demo").digest)
                    old = mgr.loaded["demo"]
                    prior_state = ctx.settings().extensions
                    child_name = old.module.__name__ + ".child"
                    self.assertNotIn(child_name, sys.modules)

                    def fail_requirements(_folder):
                        ctx.begin_import.set()
                        if not ctx.import_finished.wait(2):
                            raise TimeoutError("old import did not finish")
                        raise error

                    if stage == "activate":
                        (folder / "main.py").write_text(candidate, encoding="utf-8")
                        (folder / "candidate_child.py").write_text(
                            "SINGLETON = object()\n", encoding="utf-8"
                        )
                    ctx.activation_error = error
                    injection = (
                        patch(
                            "mio_server.extensions.manager.ensure_requirements",
                            side_effect=fail_requirements,
                        )
                        if stage == "requirements"
                        else nullcontext()
                    )
                    try:
                        with injection:
                            if isinstance(error, Exception):
                                mgr.enable("demo", mgr.info("demo").digest)
                            else:
                                with self.assertRaises(type(error)) as caught:
                                    mgr.enable("demo", mgr.info("demo").digest)
                                self.assertIs(caught.exception, error)
                        self.assertTrue(ctx.import_finished.is_set())
                        self.assertIsNone(ctx.worker_error)
                        self.assertIs(mgr.loaded["demo"], old)
                        self.assertTrue(old.api.active)
                        self.assertEqual(ctx.settings().extensions, prior_state)
                        self.assertIs(sys.modules.get("mio_ext_demo"), old.module)
                        self.assertTrue(child_name in sys.modules, child_name)
                        self.assertIs(old.module.read(), ctx.first_singleton)
                        if stage == "activate":
                            candidate_name = ctx.candidate_module.__name__
                            self.assertFalse(
                                any(
                                    name == candidate_name or name.startswith(candidate_name + ".")
                                    for name in sys.modules
                                )
                            )
                    finally:
                        ctx.begin_import.set()
                        old.module.worker.join(2)


class ExtensionRetirementRecoveryTests(unittest.TestCase):
    def assert_unloaded(self, ctx, mgr):
        self.assertEqual(mgr.loaded, {})
        self.assertEqual(ctx.extension_services, {})
        self.assertEqual(ctx.registry.all("text_provider"), [])
        self.assertNotIn("mio_ext_demo", sys.modules)
        self.assertFalse(mgr._bytecode_policy)
        self.assertFalse(ctx.engine.catalog_loading)
        self.assertEqual(mgr._catalog_transitions, 0)

    def test_c01_same_digest_takeover_and_shutdown(self):
        for error in (SystemExit(99), KeyboardInterrupt(), asyncio.CancelledError("retire")):
            with (
                self.subTest(error=type(error).__name__),
                retirement_fixture() as (ctx, mgr, folder),
            ):
                pin = mgr.info("demo").digest
                mgr.enable("demo", pin)
                old = mgr.loaded["demo"]
                services = list(old.api._services)
                ctx.close_errors[0] = error
                ctx.module_errors[0] = SystemExit(88)
                with self.assertRaises(type(error)) as caught:
                    mgr.enable("demo", pin)
                self.assertIs(caught.exception, error)
                current = mgr.loaded["demo"]
                self.assertIsNot(current, old)
                self.assertFalse(old.api.active)
                self.assertTrue(all(s.closed for s in services))
                self.assertEqual(ctx.events, [("close", 0, 1), ("close", 0, 0), ("deactivate", 0)])
                self.assertIs(sys.modules["mio_ext_demo"], current.module)
                self.assertIs(ctx.extension_services["demo"], current.api._services[-1])
                self.assertTrue(mgr.is_live_activation(ctx.registry.all("text_provider")[0]))
                new_services = list(current.api._services)
                mgr.disable("demo")
                self.assertTrue(all(s.closed for s in new_services))
                self.assert_unloaded(ctx, mgr)

    def test_c02_disable_cleanup_and_module_callback(self):
        for error in (SystemExit(99), KeyboardInterrupt(), asyncio.CancelledError("disable")):
            for origin in ("close", "module"):
                with (
                    self.subTest(error=type(error).__name__, origin=origin),
                    retirement_fixture() as (ctx, mgr, folder),
                ):
                    mgr.enable("demo", mgr.info("demo").digest)
                    services = list(mgr.loaded["demo"].api._services)
                    (ctx.close_errors if origin == "close" else ctx.module_errors)[0] = error
                    with self.assertRaises(type(error)) as caught:
                        mgr.disable("demo")
                    self.assertIs(caught.exception, error)
                    self.assertTrue(all(s.closed for s in services))
                    self.assertIn(("deactivate", 0), ctx.events)
                    self.assertFalse(ctx.settings().extensions["demo"].enabled)
                    self.assert_unloaded(ctx, mgr)
                    mgr.disable("demo")

    def test_normal_changed_digest_replacement(self):
        with retirement_fixture() as (ctx, mgr, folder):
            mgr.enable("demo", mgr.info("demo").digest)
            (folder / "main.py").write_text(
                RETIREMENT_SOURCE + "\n# reviewed update\n", encoding="utf-8"
            )
            pin = mgr.info("demo").digest
            mgr.enable("demo", pin)
            self.assertEqual(ctx.settings().extensions["demo"].digest, pin)
            self.assertTrue(mgr.is_live_activation(ctx.registry.all("text_provider")[0]))

    def test_changed_digest_retirement_error_must_keep_committed_pin(self):
        with retirement_fixture() as (ctx, mgr, folder):
            mgr.enable("demo", mgr.info("demo").digest)
            oldpin = ctx.settings().extensions["demo"].digest
            (folder / "main.py").write_text(
                RETIREMENT_SOURCE + "\n# reviewed update\n", encoding="utf-8"
            )
            pin = mgr.info("demo").digest
            error = SystemExit(99)
            ctx.close_errors[0] = error
            with self.assertRaises(SystemExit) as caught:
                mgr.enable("demo", pin)
            self.assertIs(caught.exception, error)
            current = mgr.loaded["demo"]
            reg = ctx.registry.all("text_provider")[0]
            self.assertNotEqual(oldpin, pin)
            self.assertEqual(current.api.digest, pin)
            self.assertEqual(ctx.settings().extensions["demo"].digest, pin)
            self.assertTrue(mgr.is_live_activation(reg))


class ExtensionTransitionFailureTests(unittest.TestCase):
    def test_registry_remove_control_error_restores_old_owner(self):
        with retirement_fixture() as (ctx, mgr, folder):
            pin = mgr.info("demo").digest
            mgr.enable("demo", pin)
            old = mgr.loaded["demo"]
            contribution = ctx.registry.all("text_provider")[0]
            error = SystemExit(71)

            def listener(event):
                if event.get("removed"):
                    raise error

            off = ctx.registry.on("registry.changed", listener)
            try:
                with self.assertRaises(SystemExit) as caught:
                    mgr.enable("demo", pin)
                self.assertIs(caught.exception, error)
            finally:
                off()
            with self.subTest("owner"):
                self.assertIs(mgr.loaded["demo"], old)
                self.assertTrue(old.api.active)
            with self.subTest("contribution"):
                self.assertEqual(ctx.registry.all("text_provider"), [contribution])
                self.assertTrue(mgr.is_live_activation(contribution))
            with self.subTest("module"):
                self.assertIs(sys.modules.get("mio_ext_demo"), old.module)
            with self.subTest("transition"):
                self.assertFalse(ctx.engine.catalog_loading)
                self.assertEqual(mgr._catalog_transitions, 0)

    def test_executor_refresh_failure_rolls_back_first_and_replacement_activation(self):
        for existing in (False, True):
            with self.subTest(existing=existing), retirement_fixture() as (ctx, mgr, folder):
                if existing:
                    mgr.enable("demo", mgr.info("demo").digest)
                old = mgr.loaded.get("demo")
                previous = ctx.settings().extensions
                old_service = ctx.extension_services.get("demo")
                old_contributions = ctx.registry.all("text_provider")
                (folder / "main.py").write_text(
                    RETIREMENT_SOURCE + "\n# reviewed refresh update\n", encoding="utf-8"
                )
                error = sqlite3.OperationalError("database is locked")
                refresh = ctx.engine.refresh_executor_jobs

                def failed_refresh():
                    raise error

                ctx.engine.refresh_executor_jobs = failed_refresh
                try:
                    with self.assertRaises(sqlite3.OperationalError) as caught:
                        mgr.enable("demo", mgr.info("demo").digest)
                    self.assertIs(caught.exception, error)
                finally:
                    ctx.engine.refresh_executor_jobs = refresh
                try:
                    with self.subTest("settings"):
                        self.assertEqual(ctx.settings().extensions, previous)
                    with self.subTest("owner"):
                        self.assertIs(mgr.loaded.get("demo"), old)
                        if old:
                            self.assertTrue(old.api.active)
                    with self.subTest("contributions"):
                        self.assertEqual(ctx.registry.all("text_provider"), old_contributions)
                    with self.subTest("service ownership"):
                        self.assertIs(ctx.extension_services.get("demo"), old_service)
                        self.assertTrue(all(s.closed for s in ctx.instances[-1]._services))
                    with self.subTest("module"):
                        self.assertIs(sys.modules.get("mio_ext_demo"), old.module if old else None)
                    self.assertFalse(ctx.engine.catalog_loading)
                finally:
                    ctx.instances[-1].stop_services()

    def test_manager_close_attempts_all_extensions_and_releases_import_policy(self):
        with retirement_fixture() as (ctx, mgr, folder):
            mgr.enable("demo", mgr.info("demo").digest)
            second = mgr.root / "second"
            second.mkdir()
            (second / "mio-extension.json").write_text(
                json.dumps(dict(id="second", name="Second", main="main.py")), encoding="utf-8"
            )
            (second / "main.py").write_text(
                RETIREMENT_SOURCE.replace("'text_provider', 'demo'", "'text_provider', 'second'"),
                encoding="utf-8",
            )
            mgr.enable("second", mgr.info("second").digest)
            self.assertEqual(set(mgr.loaded), {"demo", "second"})
            owners = list(mgr.loaded.values())
            services = [s for owner in owners for s in owner.api._services]
            self.assertEqual(len(services), 4)
            error = SystemExit(72)
            ctx.close_errors[0] = error
            ctx.close_errors[1] = KeyboardInterrupt("second owner close")
            with self.assertRaises(SystemExit) as caught:
                mgr.close()
            self.assertIs(caught.exception, error)
            with self.subTest("owners"):
                self.assertTrue(all(not owner.api.active for owner in owners))
            with self.subTest("services"):
                self.assertTrue(all(service.closed for service in services))
                self.assertEqual(ctx.extension_services, {})
            with self.subTest("import policy"):
                self.assertFalse(mgr._bytecode_policy)
            ctx.close_errors.clear()
            mgr.unload("second")


class ContextShutdownBoundaryTests(unittest.TestCase):
    def test_control_exception_does_not_skip_remaining_closers(self):
        from mio_server.context import AppContext

        ctx = AppContext.__new__(AppContext)
        ctx._close_lock = threading.RLock()
        ctx._closing = False
        events = []
        error = SystemExit(73)

        def first():
            events.append("first")
            raise error

        ctx.closers = [lambda: events.append("last"), first]
        with self.assertRaises(SystemExit) as caught:
            ctx.close()
        self.assertIs(caught.exception, error)
        with self.subTest("remaining resources"):
            self.assertEqual(events, ["first", "last"])
            self.assertEqual(ctx.closers, [])
        self.assertFalse(ctx._closing)


class ExtensionNestedCleanupFailureTests(unittest.TestCase):
    def test_rollback_notification_failure_preserves_activation_error_and_owner(self):
        with retirement_fixture() as (ctx, mgr, folder):
            pin = mgr.info("demo").digest
            mgr.enable("demo", pin)
            old = mgr.loaded["demo"]
            previous = ctx.settings().extensions
            contribution = ctx.registry.all("text_provider")[0]
            service = ctx.extension_services["demo"]
            first = SystemExit(41)
            ctx.activation_error = first

            def listener(event):
                if event.get("restored"):
                    raise KeyboardInterrupt("rollback notification")

            off = ctx.registry.on("registry.changed", listener)
            try:
                try:
                    mgr.enable("demo", pin)
                except BaseException as error:
                    caught = error
                else:
                    caught = None
            finally:
                off()
            with self.subTest("first exception"):
                self.assertIs(caught, first)
            with self.subTest("owner"):
                self.assertIs(mgr.loaded["demo"], old)
                self.assertTrue(old.api.active)
            with self.subTest("module"):
                self.assertIs(sys.modules.get("mio_ext_demo"), old.module)
            with self.subTest("contributions"):
                self.assertEqual(ctx.registry.all("text_provider"), [contribution])
                self.assertTrue(mgr.is_live_activation(contribution))
            with self.subTest("service"):
                self.assertIs(ctx.extension_services.get("demo"), service)
            self.assertEqual(ctx.settings().extensions, previous)
            self.assertFalse(ctx.engine.catalog_loading)
            self.assertEqual(mgr._catalog_transitions, 0)

    def test_disable_nested_cleanup_failure_preserves_first_and_releases_resources(self):
        for stage in ("notification", "refresh"):
            with self.subTest(stage=stage), retirement_fixture() as (ctx, mgr, folder):
                mgr.enable("demo", mgr.info("demo").digest)
                first = SystemExit(42)
                ctx.close_errors[0] = first
                refresh = ctx.engine.refresh_executor_jobs

                def listener(event):
                    if event.get("removed"):
                        raise KeyboardInterrupt("remove notification")

                def failed_refresh():
                    raise sqlite3.OperationalError("database is locked")

                off = (
                    ctx.registry.on("registry.changed", listener)
                    if stage == "notification"
                    else lambda: None
                )
                if stage == "refresh":
                    ctx.engine.refresh_executor_jobs = failed_refresh
                try:
                    try:
                        mgr.disable("demo")
                    except BaseException as error:
                        caught = error
                    else:
                        caught = None
                finally:
                    off()
                    ctx.engine.refresh_executor_jobs = refresh
                try:
                    with self.subTest("first exception"):
                        self.assertIs(caught, first)
                    with self.subTest("module"):
                        self.assertNotIn("mio_ext_demo", sys.modules)
                    with self.subTest("policy"):
                        self.assertFalse(mgr._bytecode_policy)
                    self.assertFalse(ctx.settings().extensions["demo"].enabled)
                    self.assertEqual(mgr.loaded, {})
                    self.assertEqual(ctx.extension_services, {})
                    self.assertEqual(ctx.registry.all("text_provider"), [])
                    self.assertFalse(ctx.engine.catalog_loading)
                    self.assertEqual(mgr._catalog_transitions, 0)
                finally:
                    sys.modules.pop("mio_ext_demo", None)

    def test_service_close_property_control_error_does_not_skip_remaining_services(self):
        from mio_server.extensions.sdk import ExtensionAPI

        events = []
        first = SystemExit(44)

        class Good:
            def close(self):
                events.append("closed")

        class Bad:
            @property
            def close(self):
                raise first

        ctx = SimpleNamespace(extension_services={}, engine=SimpleNamespace())
        with tempfile.TemporaryDirectory() as temporary:
            api = ExtensionAPI("demo", Path(temporary), ctx)
            api.service(Good())
            api.service(Bad())
            try:
                with self.assertRaises(SystemExit) as caught:
                    api.stop_services()
                self.assertIs(caught.exception, first)
                with self.subTest("remaining service"):
                    self.assertEqual(events, ["closed"])
                with self.subTest("owned services"):
                    self.assertEqual(api._services, [])
                    self.assertNotIn("demo", ctx.extension_services)
            finally:
                api._services.clear()
                ctx.extension_services.clear()


class ExtensionRouteAndDescriptorBoundaryTests(unittest.TestCase):
    def test_route_settings_failure_rolls_back_activation_atomically(self):
        from fastapi import FastAPI

        for existing in (False, True):
            with self.subTest(existing=existing), retirement_fixture() as (ctx, mgr, folder):
                source = RETIREMENT_SOURCE.replace(
                    "\ndef deactivate():",
                    '\n    @mio.router.get("/ping")\n    def ping(): return {}\ndef deactivate():',
                )
                (folder / "main.py").write_text(source, encoding="utf-8")
                app = FastAPI()
                app.state.ctx = SimpleNamespace(extensions=mgr)
                mgr.apps.append((app, "/api/ext", None))
                mgr.refresh_routes()
                if existing:
                    mgr.enable("demo", mgr.info("demo").digest)
                old = mgr.loaded.get("demo")
                previous = ctx.settings().extensions
                contributions = ctx.registry.all("text_provider")
                routes = list(app.routes)
                extension_routes = list(app.state.extension_routes)
                settings = ctx.settings
                failure = sqlite3.OperationalError("route settings read failed")
                (folder / "main.py").write_text(
                    source + "\n# reviewed router update\n", encoding="utf-8"
                )
                pin = mgr.info("demo").digest
                ctx.close_errors[0] = SystemExit(82) if existing else None
                target_generation = len(ctx.instances) + 1

                def read_settings():
                    if len(ctx.instances) >= target_generation:
                        raise failure
                    return settings()

                ctx.settings = read_settings
                try:
                    try:
                        mgr.enable("demo", pin)
                    except BaseException as error:
                        caught = error
                    else:
                        caught = None
                finally:
                    ctx.settings = settings
                with self.subTest("refresh exception"):
                    self.assertIs(caught, failure)
                with self.subTest("owner"):
                    self.assertIs(mgr.loaded.get("demo"), old)
                    if old:
                        self.assertTrue(old.api.active)
                with self.subTest("settings"):
                    self.assertEqual(ctx.settings().extensions, previous)
                with self.subTest("contributions"):
                    self.assertEqual(ctx.registry.all("text_provider"), contributions)
                with self.subTest("routes"):
                    self.assertEqual(app.routes, routes)
                    self.assertEqual(app.state.extension_routes, extension_routes)

    def test_module_deactivate_lookup_preserves_first_close_exception(self):
        with retirement_fixture() as (ctx, mgr, folder):
            mgr.enable("demo", mgr.info("demo").digest)
            owner = mgr.loaded["demo"]
            del owner.module.deactivate
            first = SystemExit(81)
            ctx.close_errors[0] = first

            def lookup(name):
                if name == "deactivate":
                    raise KeyboardInterrupt("module lazy lookup")
                raise AttributeError(name)

            owner.module.__getattr__ = lookup
            try:
                mgr.disable("demo")
            except BaseException as error:
                caught = error
            else:
                caught = None
            self.assertEqual(mgr.loaded, {})
            self.assertEqual(ctx.extension_services, {})
            self.assertNotIn("mio_ext_demo", sys.modules)
            self.assertIs(caught, first)

    def test_failed_busy_lookup_does_not_strand_closed_service_or_block_reenable(self):
        with retirement_fixture() as (ctx, mgr, folder):
            mgr.enable("demo", mgr.info("demo").digest)

            class Service:
                def close(self):
                    self.closed = True

                @property
                def busy(self):
                    raise RuntimeError("busy queried after service shutdown")

            service = mgr.loaded["demo"].api.service(Service())
            try:
                mgr.disable("demo")
                self.assertTrue(service.closed)
                self.assertEqual(ctx.instances[0]._services, [])
                with self.subTest("ownership"):
                    self.assertNotIn("demo", ctx.extension_services)
                with self.subTest("reenable"):
                    try:
                        mgr.enable("demo", mgr.info("demo").digest)
                    except RuntimeError as error:
                        self.fail(f"closed service blocked re-enable: {error}")
                    self.assertTrue(mgr.loaded["demo"].api.active)
            finally:
                ctx.extension_services.clear()


class ExtensionPublicationRollbackReaderTests(unittest.TestCase):
    def test_publication_control_error_and_state_rollback_survive_failed_settings_reader(self):
        from fastapi import FastAPI

        for existing in (False, True):
            with self.subTest(existing=existing), retirement_fixture() as (ctx, mgr, folder):
                source = RETIREMENT_SOURCE.replace(
                    "\ndef deactivate():",
                    '\n    @mio.router.get("/ping")\n    def ping(): return {}\ndef deactivate():',
                )
                (folder / "main.py").write_text(source, encoding="utf-8")
                apps = []
                for prefix in ("/api/ext", "/api/v2/ext"):
                    app = FastAPI()
                    app.state.ctx = SimpleNamespace(extensions=mgr)
                    mgr.apps.append((app, prefix, None))
                    apps.append(app)
                mgr.refresh_routes()
                if existing:
                    mgr.enable("demo", mgr.info("demo").digest)
                owner = mgr.loaded.get("demo")
                settings = ctx.settings
                previous = settings().extensions
                routes = [list(app.routes) for app in apps]
                contributions = ctx.registry.all("text_provider")
                (folder / "main.py").write_text(
                    source + "\n# reviewed rollback update\n", encoding="utf-8"
                )
                pin = mgr.info("demo").digest
                first = SystemExit(91)
                later = OSError("rollback settings read failed")

                def failed_settings():
                    raise later

                def fail_publication(*args, **kwargs):
                    ctx.settings = failed_settings
                    raise first

                try:
                    with patch.object(apps[1], "include_router", side_effect=fail_publication):
                        try:
                            mgr.enable("demo", pin)
                        except BaseException as error:
                            caught = error
                        else:
                            caught = None
                finally:
                    ctx.settings = settings
                with self.subTest("original exception"):
                    self.assertIs(caught, first)
                with self.subTest("persisted rollback"):
                    self.assertEqual(settings().extensions, previous)
                self.assertIs(mgr.loaded.get("demo"), owner)
                self.assertEqual(ctx.registry.all("text_provider"), contributions)
                self.assertEqual([list(app.routes) for app in apps], routes)
