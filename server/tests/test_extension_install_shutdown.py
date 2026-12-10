"""Real package import and module-owned shutdown resource boundaries."""

import io
import json
import sys
import tempfile
import threading
import unittest
import zipfile
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from mio_server.extensions.manager import ExtensionManager
from mio_server.jobs import JobEngine, ResourcePool
from mio_server.settings import load
from mio_server.storage import SQLiteStore


def package(ext_id, main, cleanup=None):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr(
            "mio-extension.json", json.dumps({"id": ext_id, "name": ext_id, "main": "main.py"})
        )
        archive.writestr("main.py", main)
        if cleanup is not None:
            archive.writestr("cleanup.py", cleanup)
    return output.getvalue()


@contextmanager
def workspace():
    with tempfile.TemporaryDirectory(prefix="mio-install-shutdown-") as temporary:
        root = Path(temporary)
        store = SQLiteStore(root / "store.sqlite")
        engine = JobEngine(root / "jobs.sqlite", pool=ResourcePool(), autostart=False)
        ctx = SimpleNamespace(
            data_dir=root,
            store=store,
            engine=engine,
            registry=engine.registry,
            extension_services={},
            settings=lambda: load(store),
        )
        manager = ExtensionManager(ctx)
        ctx.extensions = manager
        try:
            yield ctx, manager, root
        finally:
            try:
                manager.close()
            finally:
                engine.close()
                store.close()


class ExtensionInstallShutdownTests(unittest.TestCase):
    def test_replacement_retirement_cannot_import_unreviewed_new_package(self):
        with workspace() as (ctx, manager, root):
            marker = root / "unreviewed-code-ran.txt"
            old_marker = root / "reviewed-cleanup-ran.txt"
            manager.install(
                package(
                    "audit-demo",
                    "def activate(mio): pass\n"
                    "def deactivate():\n"
                    "    from .cleanup import run\n"
                    "    run()\n",
                    "from pathlib import Path\n"
                    f"def run(): Path({str(old_marker)!r}).write_text('old')\n",
                )
            )
            manager.enable("audit-demo", manager.info("audit-demo").digest)
            self.assertIn("audit-demo", manager.loaded)
            self.assertNotIn("mio_ext_audit-demo.cleanup", sys.modules)
            result = manager.install(
                package(
                    "audit-demo",
                    "def activate(mio): pass\n",
                    "from pathlib import Path\n"
                    f"Path({str(marker)!r}).write_text('unreviewed')\n"
                    "def run(): pass\n",
                ),
                replace=True,
            )
            self.assertEqual(result.status, "disabled")
            self.assertFalse(ctx.settings().extensions["audit-demo"].enabled)
            with self.subTest("trust boundary"):
                self.assertFalse(marker.exists(), "replacement executed before digest review")
            with self.subTest("reviewed retirement"):
                self.assertTrue(old_marker.exists(), "retirement did not use the reviewed old code")

    def test_close_deactivates_all_module_threads_preserves_first_and_is_repeatable(self):
        with workspace() as (ctx, manager, root):
            ctx.shutdown_error = SystemExit(93)
            source = (
                "import threading\n"
                "stop = threading.Event()\n"
                "worker = None\n"
                "calls = 0\n"
                "def activate(mio):\n"
                "    global worker, context\n"
                "    context = mio.internal\n"
                "    worker = threading.Thread(target=stop.wait, daemon=False)\n"
                "    worker.start()\n"
                "def deactivate():\n"
                "    global calls\n"
                "    calls += 1\n"
                "    stop.set()\n"
                "    worker.join(2)\n"
                "    ERROR\n"
            )
            modules = []
            try:
                for ext_id, error in (
                    ("first-owner", "raise context.shutdown_error"),
                    ("second-owner", "pass"),
                ):
                    manager.install(package(ext_id, source.replace("ERROR", error)))
                    manager.enable(ext_id, manager.info(ext_id).digest)
                    modules.append(manager.loaded[ext_id].module)
                self.assertEqual(len(modules), 2)
                self.assertTrue(all(module.worker.is_alive() for module in modules))
                self.assertTrue(all(not module.worker.daemon for module in modules))
                try:
                    manager.close()
                except BaseException as error:
                    caught = error
                else:
                    caught = None
                with self.subTest("first hook error"):
                    self.assertIs(caught, ctx.shutdown_error)
                with self.subTest("threads"):
                    self.assertTrue(all(module.stop.is_set() for module in modules))
                    self.assertTrue(all(not module.worker.is_alive() for module in modules))
                with self.subTest("hooks"):
                    self.assertEqual([module.calls for module in modules], [1, 1])
                manager.close()
                with self.subTest("repeat close"):
                    self.assertEqual([module.calls for module in modules], [1, 1])
                self.assertFalse(manager._bytecode_policy)
            finally:
                # Never leave a real non-daemon fixture thread waiting after a red assertion.
                for module in modules:
                    module.stop.set()
                for module in modules:
                    module.worker.join(2)
                ctx.shutdown_error = None


class ExtensionInstallPublishFailureTests(unittest.TestCase):
    def test_failed_replacement_preserves_reviewed_owner_and_lazy_import(self):
        for stage in ("rename", "save_state"):
            for error_type in (OSError, SystemExit):
                with (
                    self.subTest(stage=stage, error=error_type.__name__),
                    workspace() as (ctx, manager, root),
                ):
                    marker = root / "candidate.txt"
                    old_main = "def activate(mio): pass\ndef lazy():\n    from .cleanup import run\n    return run()\n"
                    manager.install(
                        package("publish-demo", old_main, "def run(): return 'reviewed'\n")
                    )
                    manager.enable("publish-demo", manager.info("publish-demo").digest)
                    owner = manager.loaded["publish-demo"]
                    state = ctx.settings().extensions["publish-demo"].model_copy(deep=True)
                    target = manager.root / "publish-demo"
                    first = error_type("injected publish failure")
                    rename = Path.rename

                    def failed_rename(path, destination):
                        if (
                            Path(destination) == target
                            and path != target
                            and path.name != "previous"
                        ):
                            raise first
                        return rename(path, destination)

                    candidate = package(
                        "publish-demo",
                        "def activate(mio): pass\n",
                        "from pathlib import Path\n"
                        + f"Path({str(marker)!r}).write_text('candidate')\n"
                        + "def run(): return 'unreviewed'\n",
                    )
                    injection = (
                        patch.object(Path, "rename", failed_rename)
                        if stage == "rename"
                        else patch.object(manager, "_save_state", side_effect=first)
                    )
                    with injection:
                        with self.assertRaises(error_type) as caught:
                            manager.install(candidate, replace=True)
                    self.assertIs(caught.exception, first)
                    self.assertIs(manager.loaded.get("publish-demo"), owner)
                    self.assertTrue(owner.api.active)
                    with self.subTest("state"):
                        self.assertEqual(ctx.settings().extensions["publish-demo"], state)
                    with self.subTest("files"):
                        self.assertTrue((target / "main.py").exists())
                        if (target / "main.py").exists():
                            self.assertEqual(
                                (target / "main.py").read_text(encoding="utf-8"), old_main
                            )
                    with self.subTest("lazy import"):
                        try:
                            result = owner.module.lazy()
                        except (ImportError, OSError) as error:
                            self.fail(f"reviewed lazy import unavailable: {error}")
                        self.assertEqual(result, "reviewed")
                    self.assertFalse(marker.exists())


class ExtensionBackgroundImportRollbackTests(unittest.TestCase):
    def test_background_first_subpackage_import_survives_publish_rollback(self):
        for paused in (False, True):
            for error_type in (OSError, SystemExit):
                with (
                    self.subTest(paused=paused, error=error_type.__name__),
                    workspace() as (ctx, manager, root),
                ):
                    marker = root / "candidate-imported.txt"
                    entered = threading.Event()
                    release = threading.Event()
                    ctx.import_entered = entered
                    ctx.import_release = release
                    main = "def activate(mio):\n    global context\n    context = mio.internal\ndef lazy():\n    from . import sub\n    return sub\ndef late():\n    from .sub.late import VALUE\n    return VALUE\n"

                    def archive(candidate=False):
                        output = io.BytesIO()
                        with zipfile.ZipFile(output, "w") as z:
                            z.writestr(
                                "mio-extension.json",
                                json.dumps(
                                    dict(id="thread-import", name="Thread import", main="main.py")
                                ),
                            )
                            z.writestr("main.py", main)
                            init = "from .. import context\ncontext.import_entered.set()\ncontext.import_release.wait(5)\n"
                            if candidate:
                                init = (
                                    "from pathlib import Path\n"
                                    + f"Path({str(marker)!r}).write_text('candidate')\n"
                                )
                            z.writestr("sub/__init__.py", init)
                            z.writestr(
                                "sub/late.py",
                                "VALUE = 'candidate'\n" if candidate else "VALUE = 'reviewed'\n",
                            )
                        return output.getvalue()

                    manager.install(archive())
                    manager.enable("thread-import", manager.info("thread-import").digest)
                    owner = manager.loaded["thread-import"]
                    previous = ctx.settings().extensions["thread-import"].model_copy(deep=True)
                    errors = []
                    worker = None
                    first = error_type("publish rollback during background import")

                    def background():
                        try:
                            owner.module.lazy()
                        except BaseException as error:
                            errors.append(error)

                    def fail_save(*args, **kwargs):
                        nonlocal worker
                        worker = threading.Thread(target=background, daemon=False)
                        worker.start()
                        self.assertTrue(entered.wait(3), "subpackage import did not reach barrier")
                        if not paused:
                            release.set()
                            worker.join(3)
                            self.assertFalse(worker.is_alive())
                        raise first

                    try:
                        with patch.object(manager, "_save_state", side_effect=fail_save):
                            with self.assertRaises(error_type) as caught:
                                manager.install(archive(candidate=True), replace=True)
                        self.assertIs(caught.exception, first)
                        release.set()
                        worker.join(3)
                        self.assertFalse(worker.is_alive())
                        self.assertEqual(errors, [])
                        self.assertIs(manager.loaded["thread-import"], owner)
                        self.assertTrue(owner.api.active)
                        self.assertEqual(ctx.settings().extensions["thread-import"], previous)
                        self.assertEqual(owner.module.late(), "reviewed")
                        self.assertFalse(marker.exists())
                    finally:
                        release.set()
                        if worker is not None:
                            worker.join(6)


class ExtensionCloseErrorPriorityTests(unittest.TestCase):
    def test_later_owner_control_error_takes_priority_over_earlier_cleanup_error(self):
        with workspace() as (ctx, manager, root):
            ctx.shutdown_events = []
            first = SystemExit(93)
            ctx.shutdown_error = first
            for ext_id, hook in (
                ("priority-first", "pass"),
                ("priority-second", "raise context.shutdown_error"),
            ):
                main = (
                    "def activate(mio):\n    global context\n    context = mio.internal\n"
                    "def deactivate():\n"
                    f"    context.shutdown_events.append({ext_id!r})\n"
                    f"    {hook}\n"
                )
                manager.install(package(ext_id, main))
                manager.enable(ext_id, manager.info(ext_id).digest)
            self.assertEqual(set(manager.loaded), {"priority-first", "priority-second"})
            unregister = ctx.registry.unregister_source

            def unregister_then_fail(source):
                unregister(source)
                if source == "ext:priority-first":
                    raise RuntimeError("first owner registry cleanup notification failed")

            with patch.object(ctx.registry, "unregister_source", side_effect=unregister_then_fail):
                try:
                    manager.close()
                except BaseException as error:
                    caught = error
                else:
                    caught = None
            self.assertEqual(ctx.shutdown_events, ["priority-first", "priority-second"])
            self.assertEqual(manager.loaded, {})
            self.assertEqual(ctx.extension_services, {})
            self.assertFalse(manager._bytecode_policy)
            self.assertNotIn("mio_ext_priority-first", sys.modules)
            self.assertNotIn("mio_ext_priority-second", sys.modules)
            self.assertIs(caught, first)
            self.assertEqual(caught.code, 93)

    def test_later_same_owner_control_error_takes_priority_over_registry_error(self):
        with workspace() as (ctx, manager, root):
            ctx.shutdown_events = []
            main = (
                "def activate(mio):\n    global context\n    context = mio.internal\n"
                "def deactivate(): context.shutdown_events.append('deactivated')\n"
            )
            manager.install(package("priority-single", main))
            manager.enable("priority-single", manager.info("priority-single").digest)
            first = SystemExit(94)
            unregister = ctx.registry.unregister_source
            refresh = ctx.engine.refresh_executor_jobs

            def unregister_then_fail(source):
                unregister(source)
                raise RuntimeError("registry cleanup notification failed")

            def failed_refresh():
                raise first

            try:
                ctx.engine.refresh_executor_jobs = failed_refresh
                with patch.object(
                    ctx.registry, "unregister_source", side_effect=unregister_then_fail
                ):
                    try:
                        manager.close()
                    except BaseException as error:
                        caught = error
                    else:
                        caught = None
            finally:
                ctx.engine.refresh_executor_jobs = refresh
            self.assertEqual(ctx.shutdown_events, ["deactivated"])
            self.assertEqual(manager.loaded, {})
            self.assertFalse(manager._bytecode_policy)
            self.assertNotIn("mio_ext_priority-single", sys.modules)
            self.assertIs(caught, first)
            self.assertEqual(caught.code, 94)


class ExtensionServiceDeactivatePriorityTests(unittest.TestCase):
    def test_service_runtime_error_cannot_mask_first_module_control_exception(self):
        for cross_owner in (False, True):
            for error_type in (SystemExit, KeyboardInterrupt):
                with (
                    self.subTest(cross_owner=cross_owner, error=error_type.__name__),
                    workspace() as (ctx, manager, root),
                ):
                    first = error_type(95)
                    later = SystemExit(96)
                    ctx.first_control = first
                    ctx.later_control = later
                    ctx.deactivate_events = []
                    source = (
                        "class Service:\n"
                        "    busy = False\n"
                        "    def close(self): raise RuntimeError('service ordinary shutdown failure')\n"
                        "def activate(mio):\n"
                        "    global context\n"
                        "    context = mio.internal\n"
                        "    mio.service(Service())\n"
                        "def deactivate():\n"
                        "    context.deactivate_events.append('first')\n"
                        "    raise context.first_control\n"
                    )
                    manager.install(package("service-priority", source))
                    manager.enable("service-priority", manager.info("service-priority").digest)
                    if cross_owner:
                        second = (
                            "def activate(mio):\n"
                            "    global context\n"
                            "    context = mio.internal\n"
                            "def deactivate():\n"
                            "    context.deactivate_events.append('second')\n"
                            "    raise context.later_control\n"
                        )
                        manager.install(package("later-priority", second))
                        manager.enable("later-priority", manager.info("later-priority").digest)
                    self.assertEqual(len(manager.loaded), 2 if cross_owner else 1)
                    api = manager.loaded["service-priority"].api
                    stop_services = api.stop_services

                    def fail_after_service_cleanup():
                        stop_services()
                        raise RuntimeError("stop_services boundary failure")

                    with patch.object(api, "stop_services", side_effect=fail_after_service_cleanup):
                        try:
                            manager.close()
                        except BaseException as error:
                            caught = error
                        else:
                            caught = None
                    self.assertEqual(
                        ctx.deactivate_events, ["first", "second"] if cross_owner else ["first"]
                    )
                    self.assertEqual(manager.loaded, {})
                    self.assertEqual(ctx.extension_services, {})
                    self.assertFalse(manager._bytecode_policy)
                    self.assertNotIn("mio_ext_service-priority", sys.modules)
                    self.assertNotIn("mio_ext_later-priority", sys.modules)
                    self.assertIs(caught, first)


class ExtensionRollbackPriorityTests(unittest.TestCase):
    def test_install_control_exception_survives_state_restore_ordinary_failure(self):
        for error_type in (SystemExit, KeyboardInterrupt):
            with self.subTest(error=error_type.__name__), workspace() as (ctx, manager, root):
                old = package("rollback-install", "def activate(mio): pass\n")
                manager.install(old)
                manager.enable("rollback-install", manager.info("rollback-install").digest)
                first = error_type(101)
                with (
                    patch.object(manager, "_save_state", side_effect=first),
                    patch.object(
                        manager, "_restore_state", side_effect=RuntimeError("restore failed")
                    ),
                ):
                    try:
                        manager.install(
                            package("rollback-install", "def activate(mio): pass\n# candidate\n"),
                            replace=True,
                        )
                    except BaseException as error:
                        caught = error
                    else:
                        caught = None
                self.assertIs(caught, first)

    def test_install_rename_cleanup_failure_still_attempts_state_restore_and_keeps_backup(self):
        for failed_path in ("candidate", "previous"):
            with self.subTest(failed_path=failed_path), workspace() as (ctx, manager, root):
                manager.install(package("rename-rollback", "def activate(mio): pass\n"))
                first = SystemExit(102)
                rename = Path.rename
                target = manager.root / "rename-rollback"
                restore = manager._restore_state

                def fail_rollback_rename(path, destination):
                    if (
                        failed_path == "candidate"
                        and path == target
                        and Path(destination).name != "previous"
                    ) or (failed_path == "previous" and path.name == "previous"):
                        raise OSError("rollback rename failed")
                    return rename(path, destination)

                with (
                    patch.object(manager, "_save_state", side_effect=first),
                    patch.object(Path, "rename", fail_rollback_rename),
                    patch.object(manager, "_restore_state", wraps=restore) as restored,
                ):
                    try:
                        manager.install(
                            package("rename-rollback", "def activate(mio): pass\n# candidate\n"),
                            replace=True,
                        )
                    except BaseException as error:
                        caught = error
                    else:
                        caught = None
                with self.subTest("first exception"):
                    self.assertIs(caught, first)
                with self.subTest("state restore attempted"):
                    self.assertEqual(restored.call_count, 1)
                self.assertTrue(list(manager.root.rglob("previous/mio-extension.json")))

    def test_completed_activation_refresh_ordinary_error_cannot_mask_cleanup_control(self):
        from mio_server.extensions.sdk import ExtensionAPI

        with workspace() as (ctx, manager, root):
            manager.install(package("refresh-priority", "def activate(mio): pass\n"))
            first = SystemExit(103)
            stop = ExtensionAPI.stop_services

            def failed_stop(api):
                stop(api)
                raise first

            with (
                patch.object(
                    ctx.engine, "refresh_executor_jobs", side_effect=RuntimeError("refresh failed")
                ),
                patch.object(ExtensionAPI, "stop_services", failed_stop),
            ):
                try:
                    manager.enable("refresh-priority", manager.info("refresh-priority").digest)
                except BaseException as error:
                    caught = error
                else:
                    caught = None
            self.assertIs(caught, first)

    def test_restore_source_control_notification_overrides_ordinary_remove_notification(self):
        with workspace() as (ctx, manager, root):
            source = "ext:restore-priority"
            snapshot = manager._snapshot_source(source)
            unregister = ctx.registry.unregister_source
            first = KeyboardInterrupt("restore notification")

            def fail_remove(value):
                unregister(value)
                raise RuntimeError("remove notification")

            emit = ctx.registry.emit

            def fail_restored(event, payload):
                if payload.get("restored"):
                    raise first
                return emit(event, payload)

            with (
                patch.object(ctx.registry, "unregister_source", side_effect=fail_remove),
                patch.object(ctx.registry, "emit", side_effect=fail_restored),
            ):
                try:
                    manager._restore_source(source, snapshot)
                except BaseException as error:
                    caught = error
                else:
                    caught = None
            self.assertIs(caught, first)

    def test_enable_load_ordinary_error_cannot_mask_state_rollback_control(self):
        with workspace() as (ctx, manager, root):
            manager.install(package("enable-priority", "def activate(mio): pass\n"))
            first = KeyboardInterrupt("state rollback")
            with (
                patch.object(manager, "load", side_effect=RuntimeError("load failed")),
                patch.object(manager, "_restore_state", side_effect=first),
            ):
                try:
                    manager.enable("enable-priority", manager.info("enable-priority").digest)
                except BaseException as error:
                    caught = error
                else:
                    caught = None
            self.assertIs(caught, first)


class ExtensionFailedCandidateModuleCleanupTests(unittest.TestCase):
    def test_post_activate_failure_deactivates_candidate_module_thread(self):
        for stage in ("executor_refresh", "remember_package"):
            with self.subTest(stage=stage), workspace() as (ctx, manager, root):
                ctx.candidate_modules = []
                source = (
                    "import sys\nimport threading\n"
                    "stop = threading.Event()\nworker = None\ncalls = 0\n"
                    "def activate(mio):\n"
                    "    global worker\n"
                    "    mio.internal.candidate_modules.append(sys.modules[__name__])\n"
                    "    worker = threading.Thread(target=stop.wait, daemon=False)\n"
                    "    worker.start()\n"
                    "def deactivate():\n"
                    "    global calls\n"
                    "    calls += 1\n"
                    "    stop.set()\n"
                    "    worker.join(2)\n"
                )
                manager.install(package("failed-candidate", source))
                failure = RuntimeError("failure after candidate activate")
                injection = (
                    patch.object(ctx.engine, "refresh_executor_jobs", side_effect=failure)
                    if stage == "executor_refresh"
                    else patch("mio_server.extensions.trust.remember_package", side_effect=failure)
                )
                try:
                    with injection:
                        try:
                            manager.enable(
                                "failed-candidate", manager.info("failed-candidate").digest
                            )
                        except RuntimeError as error:
                            self.assertIs(error, failure)
                    self.assertEqual(len(ctx.candidate_modules), 1)
                    module = ctx.candidate_modules[0]
                    self.assertFalse(module.worker.daemon)
                    self.assertNotIn("failed-candidate", manager.loaded)
                    self.assertNotIn("mio_ext_failed-candidate", sys.modules)
                    with self.subTest("module retirement"):
                        self.assertEqual(module.calls, 1)
                    with self.subTest("thread resource"):
                        self.assertTrue(module.stop.is_set())
                        self.assertFalse(module.worker.is_alive())
                    manager.close()
                    with self.subTest("repeat close"):
                        self.assertEqual(module.calls, 1)
                        self.assertFalse(module.worker.is_alive())
                finally:
                    for module in ctx.candidate_modules:
                        module.stop.set()
                    for module in ctx.candidate_modules:
                        module.worker.join(3)
