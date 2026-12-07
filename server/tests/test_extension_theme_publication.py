"""Theme metadata and resources share the extension activation boundary."""

import base64
import json
import threading
from unittest.mock import patch

from .api_harness import ApiCase
from .test_extensions import write_ext


class ExtensionThemePublicationTests(ApiCase):
    theme_id = "publication-theme"

    def install(self):
        folder = write_ext(
            self.ctx.extensions.root,
            self.theme_id,
            "def activate(mio): pass\n",
            sfx_presets={},
            slice_presets=[],
        )
        (folder / "theme.json").write_text(
            json.dumps(
                {
                    "id": self.theme_id,
                    "name": "Publication Theme",
                    "mode": "light",
                    "tokens": {"accent": "#123456"},
                    "background": {"kind": "image", "file": "assets/paper.png"},
                    "style_file": "theme.css",
                    "script_file": "theme.js",
                }
            ),
            encoding="utf-8",
        )
        (folder / "theme.css").write_text("body { color: #123456; }", encoding="utf-8")
        (folder / "theme.js").write_text("void 0;", encoding="utf-8")
        (folder / "assets").mkdir()
        (folder / "assets/paper.png").write_bytes(
            base64.b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB14AAAAASUVORK5CYII="
            )
        )
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "theme reads", "scopes": ["read"]}),
            201,
        )["token"]
        self.targets = (("/api", {}), ("/api/v2", {"Authorization": f"Bearer {token}"}))
        return folder, self.ctx.extensions.info(self.theme_id).digest

    def snapshot(self):
        result = {}
        for prefix, headers in self.targets:
            response = self.client.get(f"{prefix}/themes", headers=headers)
            self.ok(response)
            result[f"{prefix}/themes"] = self.theme_id in {item["id"] for item in response.json()}
            self.assertNotIn("Retry-After", response.headers)
            for suffix in ("", "/style", "/script", "/assets/paper.png", "/package"):
                path = f"{prefix}/themes/{self.theme_id}{suffix}"
                result[path] = self.client.get(path, headers=headers).status_code
        return result

    def assert_available(self, snapshot, available):
        self.assertEqual(
            snapshot,
            {
                path: available if path.endswith("/themes") else 200 if available else 404
                for path in snapshot
            },
        )

    def retention_transition(self, *, reactivation):
        _, digest = self.install()
        manager = self.ctx.extensions
        if reactivation:
            self.assertEqual(manager.enable(self.theme_id, digest).status, "active")
            self.assert_available(self.snapshot(), True)
        retaining, release = threading.Event(), threading.Event()
        failures, statuses = [], []

        def retain(*args):
            retaining.set()
            if not release.wait(5):
                raise AssertionError("test did not release theme retention")
            raise OSError("deliberate theme trust snapshot failure")

        def enable():
            try:
                statuses.append(manager.enable(self.theme_id, digest).status)
            except Exception as exc:
                failures.append(exc)

        with patch("mio_server.extensions.trust.remember_package", side_effect=retain):
            thread = threading.Thread(target=enable)
            thread.start()
            try:
                self.assertTrue(retaining.wait(2))
                during = self.snapshot()
            finally:
                release.set()
                thread.join(6)
        self.assertFalse(thread.is_alive())
        self.assertEqual(failures, [])
        self.assertEqual(statuses, ["active" if reactivation else "error"])
        self.assert_available(during, False)
        self.assert_available(self.snapshot(), reactivation)
        if reactivation:
            self.assertEqual(manager.disable(self.theme_id).status, "disabled")
            self.assert_available(self.snapshot(), False)

    def test_unpublished_theme_is_hidden_when_activation_later_fails(self):
        self.retention_transition(reactivation=False)

    def test_reactivation_hides_inactive_theme_resources_until_rollback(self):
        self.retention_transition(reactivation=True)

    def test_changed_extension_cannot_expose_theme_metadata_or_resources(self):
        folder, digest = self.install()
        manager = self.ctx.extensions
        self.assertEqual(manager.enable(self.theme_id, digest).status, "active")
        self.assert_available(self.snapshot(), True)
        (folder / "theme.js").write_text("void 1;", encoding="utf-8")
        self.assertEqual(manager.info(self.theme_id).status, "changed")
        self.assert_available(self.snapshot(), False)
