"""An extension's wrappers become callable only after its entire activation commits."""

import threading
from types import SimpleNamespace
from unittest.mock import patch

from starlette.concurrency import run_in_threadpool

from mio_server.jobs import JobConflict

from .api_harness import ApiCase
from .test_extensions import write_ext


class ExtensionPublicationTests(ApiCase):
    def test_core_reads_remain_available_while_reviewed_package_is_retained(self):
        digest = self.install()
        retaining, release = threading.Event(), threading.Event()
        failures = []

        def retain(*args):
            retaining.set()
            if not release.wait(5):
                raise AssertionError("test did not release package retention")

        def enable():
            try:
                self.ctx.extensions.enable("publication", digest)
            except Exception as exc:
                failures.append(exc)

        with patch("mio_server.extensions.trust.remember_package", side_effect=retain):
            thread = threading.Thread(target=enable)
            thread.start()
            try:
                self.assertTrue(retaining.wait(2))
                response = self.client.post("/api/series", json={"title": "During retention"})
                self.assertEqual(response.status_code, 409, response.text)
                responses = {
                    path: self.client.get(f"/api{path}").status_code
                    for path in (
                        "/update",
                        "/settings",
                        "/extension-surfaces",
                        "/series?deleted=false",
                        "/jobs?active=true&limit=100",
                        "/themes",
                    )
                }
            finally:
                release.set()
                thread.join(6)
        self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(responses, dict.fromkeys(responses, 200))

    def api_targets(self):
        token = self.ok(
            self.client.post(
                "/api/tokens", json={"name": "publication", "scopes": ["read", "write", "admin"]}
            ),
            201,
        )["token"]
        return (("/api", {}), ("/api/v2", {"Authorization": f"Bearer {token}"}))

    def install(self):
        write_ext(
            self.ctx.extensions.root,
            "publication",
            "def activate(mio): pass\n",
            themes=[],
            sfx_presets={},
            slice_presets=[],
        )
        return self.ctx.extensions.info("publication").digest

    def transition(self, *, fail, replacement=False):
        manager = self.ctx.extensions
        digest = self.install()
        targets = self.api_targets()
        read_paths = ("/settings", "/instances")
        calls = []
        if replacement:

            async def original(next, ctx, payload):
                calls.append("old")
                return await next(payload=payload.model_copy(update={"title": "Old"}))

            def previous(api, manifest):
                api.operation("POST /series")(original)
                return SimpleNamespace()

            with patch.object(manager, "_run_main", side_effect=previous):
                self.assertEqual(manager.enable("publication", digest).status, "active")

        registered, release = threading.Event(), threading.Event()
        statuses, failures = [], []

        def activate(api, manifest):
            @api.operation("POST /series")
            async def unpublished(next, ctx, payload):
                calls.append("new")
                return await next(payload=payload.model_copy(update={"title": "New"}))

            registered.set()
            if not release.wait(5):
                raise AssertionError("test did not finish activation")
            if fail:
                raise RuntimeError("deliberate activation failure")
            return SimpleNamespace()

        def enable():
            try:
                statuses.append(manager.enable("publication", digest).status)
            except Exception as exc:
                failures.append(exc)

        with patch.object(manager, "_run_main", side_effect=activate):
            thread = threading.Thread(target=enable)
            thread.start()
            try:
                self.assertTrue(registered.wait(2))
                for prefix, headers in targets:
                    with self.subTest(prefix=prefix, path="/series"):
                        response = self.client.post(
                            f"{prefix}/series", json={"title": "During"}, headers=headers
                        )
                        self.assertEqual(response.status_code, 409, response.text)
                        self.assertEqual(response.json()["kind"], "conflict")
                        self.assertEqual(response.headers.get("Retry-After"), "1")
                    for path in read_paths:
                        with self.subTest(prefix=prefix, path=path):
                            response = self.client.get(f"{prefix}{path}", headers=headers)
                            self.ok(response)
                            self.assertNotIn("Retry-After", response.headers)
                self.assertEqual(calls, [])
                self.assertEqual(len(self.ctx.store.list_series()), 0)
            finally:
                release.set()
                thread.join(6)
        self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(statuses, ["active" if replacement or not fail else "error"])
        after = self.ok(self.client.post("/api/series", json={"title": "After"}), 201)
        if not fail:
            self.assertEqual((after["title"], calls), ("New", ["new"]))
        elif replacement:
            self.assertEqual((after["title"], calls), ("Old", ["old"]))
        else:
            self.assertEqual((after["title"], calls), ("After", []))
        with (
            patch("mio_server.extensions.manager.BUILTIN_ROOT", manager.root),
            patch(
                "mio_server.extensions.marketplace._download",
                side_effect=AssertionError("unexpected remote catalog request"),
            ),
        ):
            for prefix, headers in targets:
                for path in (*read_paths, "/extension-market"):
                    with self.subTest(recovered_prefix=prefix, path=path):
                        response = self.client.get(f"{prefix}{path}", headers=headers)
                        self.ok(response)
                        self.assertNotIn("Retry-After", response.headers)
                        if path == "/extension-market":
                            self.assertEqual(response.json()["source"]["url"], "")
        self.assertEqual(manager._catalog_transitions, 0)
        self.assertEqual(manager._catalog_operations, set())

    def read_wrapper_transition(self, *, replace_existing):
        manager = self.ctx.extensions
        digest = self.install()
        targets = self.api_targets()
        calls = []

        def register(api, name):
            @api.operation("GET /series")
            async def wrapped(next, ctx, **arguments):
                calls.append(name)
                return await next(**arguments)

        if replace_existing:
            with patch.object(
                manager, "_run_main", side_effect=lambda api, _: register(api, "old")
            ):
                self.assertEqual(manager.enable("publication", digest).status, "active")

        changing, release = threading.Event(), threading.Event()
        failures, statuses = [], []

        def activate(api, manifest):
            if not replace_existing:
                register(api, "new")
            changing.set()
            if not release.wait(5):
                raise AssertionError("test did not release wrapped read activation")
            if replace_existing:
                raise RuntimeError("restore the previously published wrapper")

        def enable():
            try:
                statuses.append(manager.enable("publication", digest).status)
            except Exception as exc:
                failures.append(exc)

        with patch.object(manager, "_run_main", side_effect=activate):
            thread = threading.Thread(target=enable)
            thread.start()
            try:
                self.assertTrue(changing.wait(2))
                self.assertEqual(
                    bool(self.ctx.registry.layers("operation", "GET /series")), not replace_existing
                )
                for prefix, headers in targets:
                    with self.subTest(prefix=prefix):
                        response = self.client.get(f"{prefix}/series", headers=headers)
                        self.assertEqual(response.status_code, 409, response.text)
                        self.assertEqual(response.headers.get("Retry-After"), "1")
                        self.ok(self.client.get(f"{prefix}/settings", headers=headers))
                self.assertEqual(calls, [])
            finally:
                release.set()
                thread.join(6)
        self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(statuses, ["active"])
        for prefix, headers in targets:
            self.ok(self.client.get(f"{prefix}/series", headers=headers))
        self.assertEqual(calls, ["old" if replace_existing else "new"] * len(targets))
        self.assertEqual(manager._catalog_transitions, 0)
        self.assertEqual(manager._catalog_operations, set())

    def test_new_read_wrapper_is_not_executed_before_publication(self):
        self.read_wrapper_transition(replace_existing=False)

    def test_removed_read_wrapper_does_not_fall_back_during_failed_reactivation(self):
        self.read_wrapper_transition(replace_existing=True)

    def test_failed_activation_never_executes_its_unpublished_wrapper(self):
        self.transition(fail=True)

    def test_successful_activation_publishes_only_after_activate_returns(self):
        self.transition(fail=False)

    def test_failed_reactivation_preserves_old_policy_without_temporary_core_fallback(self):
        self.transition(fail=True, replacement=True)

    def test_ordinary_job_conflict_has_no_retry_hint(self):
        async def conflict(next, ctx, payload):
            raise JobConflict("ordinary job conflict")

        self.ctx.registry.register("operation", "POST /series", conflict, source="test:conflict")
        for prefix, headers in self.api_targets():
            with self.subTest(prefix=prefix):
                response = self.client.post(
                    f"{prefix}/series", json={"title": "Conflict"}, headers=headers
                )
                self.assertEqual(response.status_code, 409, response.text)
                self.assertEqual(response.json()["kind"], "conflict")
                self.assertNotIn("Retry-After", response.headers)

    def test_activation_can_call_local_http_without_waiting_on_itself(self):
        digest = self.install()
        responses = []

        def activate(api, manifest):
            responses.append(self.client.get("/api/series").status_code)
            return SimpleNamespace()

        with patch.object(self.ctx.extensions, "_run_main", side_effect=activate):
            self.assertEqual(self.ctx.extensions.enable("publication", digest).status, "active")
        self.assertEqual(responses, [200])
        self.assertEqual(self.client.get("/api/series").status_code, 200)

    def test_ordinary_operation_lock_does_not_block_http_reads(self):
        finished = threading.Event()
        responses = []

        def read():
            try:
                responses.append(self.client.get("/api/series").status_code)
            finally:
                finished.set()

        with self.ctx.engine.hold_operation():
            thread = threading.Thread(target=read)
            thread.start()
            finished_without_releasing_operation = finished.wait(2)
        thread.join(3)
        self.assertFalse(thread.is_alive())
        self.assertTrue(finished_without_releasing_operation)
        self.assertEqual(responses, [200])

    def test_started_async_wrapper_can_finish_while_its_source_is_disabled(self):
        digest = self.install()
        started, release = threading.Event(), threading.Event()
        responses, failures = [], []

        def activate(api, manifest):
            @api.operation("POST /series")
            async def old(next, ctx, payload):
                started.set()
                if not await run_in_threadpool(release.wait, 5):
                    raise AssertionError("test did not release async wrapper")
                return await next(payload=payload.model_copy(update={"title": "Captured"}))

            return SimpleNamespace()

        with patch.object(self.ctx.extensions, "_run_main", side_effect=activate):
            self.ctx.extensions.enable("publication", digest)

        def request():
            try:
                responses.append(self.client.post("/api/series", json={"title": "Before"}))
            except Exception as exc:
                failures.append(exc)

        thread = threading.Thread(target=request)
        thread.start()
        try:
            self.assertTrue(started.wait(2))
            self.assertEqual(self.ctx.extensions.disable("publication").status, "disabled")
        finally:
            release.set()
            thread.join(6)
        self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(self.ok(responses[0], 201)["title"], "Captured")
        self.assertEqual(
            self.ok(self.client.post("/api/series", json={"title": "Plain"}), 201)["title"], "Plain"
        )
