"""Real HTTP, file persistence and mocked model boundaries; never invoke paid services."""

import asyncio
import io
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from mio_server.api import create_app
from mio_server.auth import issue
from mio_server.context import AppContext
from PIL import Image
from tests.api_harness import ApiCase

from ..core.storage import ConversationStore
from .test_portable import released_extensions


class AssistCase(ApiCase):
    def setUp(self):
        self.enterContext(released_extensions())
        super().setUp()

    def enable(self):
        info = next(
            item
            for item in self.ok(self.client.get("/api/extensions"))["items"]
            if item["id"] == "ai-assist"
        )
        self.assertTrue(info["builtin"])
        self.ok(
            self.client.post("/api/extensions/ai-assist/enable", json={"digest": info["digest"]})
        )
        self.config()

    def config(self, scopes=None, confirm=True):
        return self.ok(
            self.client.put(
                "/api/ext/ai-assist/settings",
                json={
                    "active_channel_id": "fake",
                    "channels": [
                        {
                            "id": "fake",
                            "provider": "openai",
                            "base_url": "http://fake/v1",
                            "api_key": "test-secret",
                            "model": "test",
                        }
                    ],
                    "permissions": {
                        "scopes": scopes or ["read", "write"],
                        "confirm_mutations": confirm,
                    },
                },
            )
        )

    def switch_channel(self):
        route = "/api/ext/ai-assist/settings"
        config = self.ok(self.client.get(route))
        config.pop("storage_path")
        config["active_channel_id"] = "second"
        config["channels"].append(
            {"id": "second", "model": "another", "base_url": "http://second/v1"}
        )
        self.ok(self.client.put(route, json=config))

    def conversation(self):
        return self.ok(self.client.post("/api/ext/ai-assist/conversations", json={}), 201)["id"]

    def send(self, cid, key="one"):
        return self.ok(
            self.client.post(
                f"/api/ext/ai-assist/conversations/{cid}/messages",
                json={"content": "创建一本画册", "idempotency_key": key},
            ),
            202,
        )

    def settled(self, cid):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            data = self.ctx.extension_services["ai-assist"].get(cid)
            if (
                data["run"]["status"] != "running"
                and cid not in self.ctx.extension_services["ai-assist"].workers
            ):
                return data
            time.sleep(0.01)
        self.fail("AI run did not settle")

    @staticmethod
    def call(operation="POST /series", body=None):
        return {
            "content": "",
            "tool_calls": [
                {
                    "id": "function-1",
                    "name": "mio_call_operation",
                    "arguments": {
                        "operation": operation,
                        "body": body if body is not None else {"title": "测试画册"},
                    },
                }
            ],
        }


class AssistTests(AssistCase):
    def test_builtin_disabled_masked_and_cannot_uninstall(self):
        self.ok(self.client.get("/api/ext/ai-assist/status"), 404)
        self.ok(self.client.post("/api/ext/ai-assist/conversations", json={}), 404)
        self.enable()
        config = self.ok(self.client.get("/api/ext/ai-assist/settings"))
        self.assertNotIn("test-secret", json.dumps(config))
        self.assertIn("conversations", config["storage_path"])
        self.assertNotIn("test-secret", self.client.get("/api/extensions/ai-assist/settings").text)
        self.ok(self.client.put("/api/extensions/ai-assist/settings", json={}))
        self.ok(self.client.delete("/api/extensions/ai-assist"), 400)
        config.pop("storage_path")
        config["channels"][0]["base_url"] = "http://different/v1"
        self.ok(self.client.put("/api/ext/ai-assist/settings", json=config), 400)

    def test_chat_preferences_and_channel_timeout_survive_reopening(self):
        self.enable()
        route = "/api/ext/ai-assist/settings"
        config = self.ok(self.client.get(route))
        self.assertEqual(config["preferences"]["send_shortcut"], "enter")
        config.pop("storage_path")
        config["preferences"] = {
            "history_position": "right",
            "wide_chat": True,
            "message_style": "document",
            "font_size": "large",
            "render_markdown": False,
            "send_shortcut": "ctrl_enter",
        }
        config["channels"][0]["timeout"] = 365
        saved = self.ok(self.client.put(route, json=config))
        service = self.ctx.extension_services["ai-assist"]
        self.assertEqual(service.channel()["timeout"], 365)
        reopened = ConversationStore(service.store.root).public_settings()
        self.assertEqual(saved, reopened)
        self.assertEqual(reopened["preferences"], config["preferences"])
        self.assertEqual(reopened["permissions"], config["permissions"])
        self.assertNotIn("test-secret", json.dumps(reopened))
        config["preferences"]["send_shortcut"] = "invalid"
        self.ok(self.client.put(route, json=config), 422)
        self.assertEqual(self.ok(self.client.get(route)), reopened)

    def test_chat_idempotency_and_persistence(self):
        self.enable()
        calls = []

        def chat(*args, **kwargs):
            calls.append(args)
            return {"content": "你好 test-secret", "tool_calls": []}

        self.ctx.extension_services["ai-assist"].chat = chat
        cid = self.conversation()
        first = self.send(cid)
        self.assertEqual(first["run"]["request_key"], "one")
        done = self.settled(cid)
        self.assertEqual(done["run"]["status"], "completed")
        self.assertEqual(done["messages"][-1]["content"], "你好 [redacted]")
        self.send(cid)
        self.assertEqual(len(calls), 1)
        reopened = ConversationStore(self.ctx.extension_services["ai-assist"].store.root)
        self.assertEqual(len(reopened.get(cid)["messages"]), 2)
        self.ok(
            self.client.patch(f"/api/ext/ai-assist/conversations/{cid}", json={"title": "新名称"})
        )
        receipt = self.ok(self.client.get(f"/api/ext/ai-assist/conversations/{cid}/requests/one"))
        self.assertEqual((receipt["found"], receipt["status"]), (True, "completed"))
        missing = self.ok(
            self.client.get(f"/api/ext/ai-assist/conversations/{cid}/requests/missing")
        )
        self.assertEqual((missing["found"], missing["status"]), (False, "not_found"))
        self.assertNotIn("requests", receipt["conversation"])
        self.ok(self.client.delete(f"/api/ext/ai-assist/conversations/{cid}"), 204)
        self.ok(self.client.get(f"/api/ext/ai-assist/conversations/{cid}"), 404)

    def test_withdraw_reserves_only_the_missing_key_even_after_reopening(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        calls = []

        def chat(*args, **kwargs):
            calls.append(1)
            return {"content": "收到"}

        service.chat = chat
        cid = self.conversation()
        route = f"/api/ext/ai-assist/conversations/{cid}"
        receipt = route + "/requests/missing"
        self.assertEqual(self.ok(self.client.get(receipt))["status"], "not_found")
        withdrawn = self.ok(self.client.post(receipt + "/withdraw"))
        self.assertEqual((withdrawn["found"], withdrawn["status"]), (False, "withdrawn"))
        self.assertEqual(withdrawn["conversation"]["messages"], [])
        self.assertNotIn("requests", withdrawn["conversation"])
        self.assertEqual(self.ok(self.client.post(receipt + "/withdraw")), withdrawn)
        service.store = ConversationStore(service.store.root)
        self.assertEqual(self.ok(self.client.get(receipt)), withdrawn)
        late = self.ok(
            self.client.post(
                route + "/messages",
                json={
                    "content": "旧消息",
                    "idempotency_key": "missing",
                    "expected_channel_id": "old",
                },
            ),
            409,
        )
        self.assertEqual(late["kind"], "assist_request_withdrawn")
        self.assertEqual(calls, [])
        self.assertEqual(service.get(cid), withdrawn["conversation"])
        self.send(cid, "edited")
        self.assertEqual(self.settled(cid)["run"]["status"], "completed")
        self.assertEqual(calls, [1])
        self.assertEqual(self.ok(self.client.get(receipt))["status"], "withdrawn")
        self.assertNotIn("requests", self.ok(self.client.get(route)))

    def test_withdraw_and_send_serialize_in_either_order(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        put = service.store.put
        for first_send in [False, True]:
            with self.subTest(first_send=first_send):
                cid = self.conversation()
                route = f"/api/ext/ai-assist/conversations/{cid}"
                receipt = route + "/requests/race"
                saving, competing, release = threading.Event(), threading.Event(), threading.Event()
                finish = threading.Event()
                canceled = []

                def chat(*args, cancel, **kwargs):
                    finish.wait(5)
                    canceled.append(cancel())
                    return {"content": "完成"}

                def delayed_put(data):
                    if not saving.is_set():
                        saving.set()
                        release.wait(5)
                    return put(data)

                def post(sending):
                    if sending != first_send:
                        competing.set()
                    if sending:
                        return self.client.post(
                            route + "/messages",
                            json={"content": "初稿", "idempotency_key": "race"},
                        )
                    return self.client.post(receipt + "/withdraw")

                service.chat = chat
                with patch.object(service.store, "put", delayed_put), ThreadPoolExecutor(2) as pool:
                    try:
                        first = pool.submit(post, first_send)
                        self.assertTrue(saving.wait(3))
                        second = pool.submit(post, not first_send)
                        self.assertTrue(competing.wait(3))
                        release.set()
                        sent, withdrawn = (first, second) if first_send else (second, first)
                        self.ok(sent.result(), 202 if first_send else 409)
                        result = self.ok(withdrawn.result())
                        self.assertEqual(result["found"], first_send)
                        self.assertEqual(result["status"], "running" if first_send else "withdrawn")
                    finally:
                        release.set()
                        finish.set()
                    done = self.settled(cid)
                self.assertEqual(canceled, [False] if first_send else [])
                self.assertEqual(done["run"]["status"], "completed" if first_send else "idle")
                self.assertEqual(
                    self.ok(self.client.post(receipt + "/withdraw"))["status"],
                    "completed" if first_send else "withdrawn",
                )

    def test_withdraw_requires_render_scope_and_bounds_the_key(self):
        self.enable()
        cid = self.conversation()
        path = f"/ext/ai-assist/conversations/{cid}/requests/"
        key = "k" * 128
        self.ok(self.client.post("/api" + path + key + "a/withdraw"), 422)
        token, raw = issue("limited", ["read", "write"])
        self.ctx.store.put_doc(token)
        headers = {"Authorization": "Bearer " + raw}
        route = "/api/v2" + path + key
        self.ok(self.client.post(route + "/withdraw", headers=headers), 403)
        self.assertEqual(self.ok(self.client.get(route, headers=headers))["status"], "not_found")
        token, raw = issue("allowed", ["read", "write", "render"])
        self.ctx.store.put_doc(token)
        headers = {"Authorization": "Bearer " + raw}
        result = self.ok(self.client.post(route + "/withdraw", headers=headers))
        self.assertEqual(result["status"], "withdrawn")

    def test_real_operation_confirmation_and_no_duplicate_approval(self):
        self.enable()
        replies = iter([self.call(), {"content": "创建完成", "tool_calls": []}])
        self.ctx.extension_services["ai-assist"].chat = lambda *a, **kw: next(replies)
        cid = self.conversation()
        self.send(cid)
        waiting = self.settled(cid)
        self.assertEqual(waiting["run"]["status"], "waiting_approval")
        self.assertEqual(self.ctx.store.list_series(), [])
        call = waiting["run"]["pending_calls"][0]
        endpoint = f"/api/ext/ai-assist/conversations/{cid}/approval"
        self.ok(
            self.client.post(endpoint, json={"call_id": call["id"], "approved": True}),
            202,
        )
        done = self.settled(cid)
        self.assertEqual(done["run"]["status"], "completed", done)
        self.assertEqual(len(self.ctx.store.list_series()), 1)
        self.ok(
            self.client.post(endpoint, json={"call_id": call["id"], "approved": True}),
            202,
        )
        self.assertEqual(len(self.ctx.store.list_series()), 1)

    def test_delayed_dispatch_and_approval_stay_on_the_accepted_channel(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        original = self.conversation()
        other = self.conversation()
        ready, release = threading.Event(), threading.Event()
        calls = []
        messages = service._messages

        def delay(data):
            if data["id"] == original and data["messages"][-1]["role"] == "user":
                ready.set()
                release.wait(5)
            return messages(data)

        def chat(channel, history, *args, **kwargs):
            calls.append((channel["id"], history[-1]["role"]))
            if calls[-1] == ("fake", "user"):
                return self.call()
            return {"content": "收到"}

        service.chat = chat
        with patch.object(service, "_messages", delay):
            try:
                self.send(original)
                self.assertTrue(ready.wait(3))
                self.assertEqual(service.get(original)["run"]["rounds"], 0)
                self.switch_channel()
                self.send(other)
                self.assertEqual(self.settled(other)["run"]["status"], "completed")
            finally:
                release.set()
            waiting = self.settled(original)["run"]
        self.assertEqual((waiting["status"], waiting["channel_id"]), ("waiting_approval", "fake"))
        self.ok(
            self.client.post(
                f"/api/ext/ai-assist/conversations/{original}/approval",
                json={"call_id": waiting["pending_calls"][0]["id"], "approved": True},
            ),
            202,
        )
        self.assertEqual(self.settled(original)["run"]["status"], "completed")
        self.assertEqual(calls, [("second", "user"), ("fake", "user"), ("fake", "tool")])
        self.assertEqual(len(self.ctx.store.list_series()), 1)
        self.assertEqual(service._run_channels, {})
        for record in (waiting, service.get(original), service.store.get(original)):
            self.assertNotIn("test-secret", json.dumps(record))
            self.assertNotIn("http://fake/v1", json.dumps(record))

    def test_expected_channel_rejects_stale_send_but_keeps_old_receipts(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        calls = []

        def chat(channel, *args, **kwargs):
            calls.append(channel["id"])
            return {"content": "收到"}

        service.chat = chat
        cid = self.conversation()
        endpoint = f"/api/ext/ai-assist/conversations/{cid}/messages"
        request = {"content": "初稿", "idempotency_key": "old", "expected_channel_id": "fake"}
        accepted = self.ok(self.client.post(endpoint, json=request), 202)
        original = self.settled(cid)
        self.switch_channel()
        duplicate = self.ok(self.client.post(endpoint, json=request), 202)
        self.assertEqual(duplicate["run"]["id"], accepted["run"]["id"])
        request["idempotency_key"] = "new"
        conflict = self.ok(self.client.post(endpoint, json=request), 409)
        self.assertEqual(conflict["kind"], "assist_channel_changed")
        self.assertIn("渠道已切换", conflict["detail"])
        self.assertEqual(service.get(cid), original)
        self.assertFalse(service.request_receipt(cid, "new")["found"])
        request["expected_channel_id"] = "second"
        self.ok(self.client.post(endpoint, json=request), 202)
        self.assertEqual(self.settled(cid)["run"]["status"], "completed")
        self.assertEqual(calls, ["fake", "second"])

    def test_channel_revision_tracks_only_server_side_destination_changes(self):
        self.enable()
        route = "/api/ext/ai-assist/settings"
        store = self.ctx.extension_services["ai-assist"].store
        config = self.ok(self.client.get(route))
        config.pop("storage_path")
        revision = config["channels"][0]["revision"]
        self.assertNotEqual(revision, "initial")
        config["channels"][0].update(name="改名", timeout=150, revision="forged")
        config["preferences"]["wide_chat"] = True
        saved = self.ok(self.client.put(route, json=config))
        self.assertEqual(saved["channels"][0]["revision"], revision)
        self.assertEqual(ConversationStore(store.root).public_settings(), saved)
        for field, value in (
            ("model", "another"),
            ("api_key", "updated"),
            ("base_url", "http://other/v1"),
            ("provider", "deepseek"),
        ):
            with self.subTest(field=field):
                config["settings_revision"] = saved["settings_revision"]
                config["channels"][0].update({field: value, "revision": revision})
                saved = self.ok(self.client.put(route, json=config))
                new_revision = saved["channels"][0]["revision"]
                self.assertNotEqual(new_revision, revision)
                revision = new_revision
        cleared = self.ok(self.client.put(route, json={}))
        config["settings_revision"] = cleared["settings_revision"]
        config["channels"][0]["revision"] = revision
        replacement = self.ok(self.client.put(route, json=config))
        self.assertNotEqual(replacement["channels"][0]["revision"], revision)

    def test_existing_channel_without_revision_is_stable_across_reads_and_unrelated_saves(self):
        self.enable()
        store = self.ctx.extension_services["ai-assist"].store
        data = store.settings().model_dump()
        data["channels"][0].pop("revision")
        data.pop("settings_revision")
        data.pop("generation")
        (store.root / "config.json").write_text(json.dumps(data), encoding="utf-8")
        self.assertEqual(store.public_settings()["channels"][0]["revision"], "initial")
        self.assertEqual(store.public_settings()["settings_revision"], "initial")
        self.assertEqual(store.public_settings()["generation"]["retries"], 0)
        settings = store.settings()
        settings.mode = "page"
        saved = store.save_settings(settings)
        self.assertEqual(saved["channels"][0]["revision"], "initial")
        settings.channels[0].model = "new"
        changed = store.save_settings(settings)
        self.assertNotEqual(changed["channels"][0]["revision"], "initial")

    def test_pending_message_cannot_follow_a_replaced_channel_with_the_same_id(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        calls = []

        def chat(channel, *args, **kwargs):
            calls.append(channel)
            return {"content": "完成"}

        service.chat = chat
        cid = self.conversation()
        endpoint = f"/api/ext/ai-assist/conversations/{cid}/messages"
        settings = service.store.public_settings()
        channel = settings["channels"][0]
        request = {
            "content": "初稿",
            "idempotency_key": "accepted",
            "expected_channel_id": channel["id"],
            "expected_channel_revision": channel["revision"],
        }
        self.ok(self.client.post(endpoint, json=request), 202)
        original = self.settled(cid)
        self.assertEqual(original["run"]["status"], "completed")
        self.assertNotIn("revision", calls[0])
        providers = sys.modules[type(service).__module__].providers
        with patch.object(providers, "discover_models", return_value=[]) as models:
            self.ok(self.client.post("/api/ext/ai-assist/models", json=channel))
            self.assertNotIn("revision", models.call_args.args[0])
        settings.pop("storage_path")
        channel["model"] = "new"
        saved = self.ok(self.client.put("/api/ext/ai-assist/settings", json=settings))
        self.assertEqual(self.ok(self.client.post(endpoint, json=request), 202), original)
        request["idempotency_key"] = "unsent"
        conflict = self.ok(self.client.post(endpoint, json=request), 409)
        self.assertEqual(conflict["kind"], "assist_channel_changed")
        self.assertFalse(service.request_receipt(cid, "unsent")["found"])
        self.assertEqual(service.get(cid), original)
        self.assertEqual(len(calls), 1)
        request["expected_channel_revision"] = saved["channels"][0]["revision"]
        self.ok(self.client.post(endpoint, json=request), 202)
        self.assertEqual(self.settled(cid)["run"]["status"], "completed")
        self.assertEqual([call["model"] for call in calls], ["test", "new"])

    def test_changed_or_removed_channel_invalidates_waiting_tool_before_approval(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        service.chat = lambda *a, **kw: self.call()
        for field, value in (
            ("model", "different"),
            ("provider", "deepseek"),
            ("api_key", "changed"),
            ("base_url", "http://second/v1"),
            ("channels", []),
        ):
            with self.subTest(field=field):
                self.config()
                cid = self.conversation()
                self.send(cid)
                call = self.settled(cid)["run"]["pending_calls"][0]
                config = service.store.settings()
                if field == "channels":
                    config.active_channel_id = ""
                    config.channels = []
                else:
                    setattr(config.channels[0], field, value)
                service.store.save_settings(config)
                self.config()  # A replacement with identical fields cannot revive the old run.
                stopped = service.get(cid)["run"]
                self.assertEqual(stopped["status"], "failed")
                self.assertEqual(stopped["error_kind"], "assist_channel_changed")
                self.assertNotIn(cid, service._run_channels)
                self.ok(
                    self.client.post(
                        f"/api/ext/ai-assist/conversations/{cid}/approval",
                        json={"call_id": call["id"], "approved": True},
                    ),
                    409,
                )
                self.assertEqual(self.ctx.store.list_series(), [])

    def test_changed_channel_discards_late_response_without_running_tools(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        entered, release = threading.Event(), threading.Event()
        canceled = []

        def chat(channel, *args, cancel, **kwargs):
            entered.set()
            release.wait(5)
            canceled.append(cancel())
            return self.call()

        service.chat = chat
        cid = self.conversation()
        self.send(cid)
        try:
            self.assertTrue(entered.wait(3))
            config = service.store.settings()
            config.channels[0].model = "changed"
            service.store.save_settings(config)
        finally:
            release.set()
        stopped = self.settled(cid)
        self.assertEqual(canceled, [True])
        self.assertEqual(stopped["run"]["error_kind"], "assist_channel_changed")
        self.assertEqual(stopped["run"]["pending_calls"], [])
        self.assertEqual([m["role"] for m in stopped["messages"]], ["user"])
        self.assertEqual(self.ctx.store.list_series(), [])

    def test_deny_and_http_request_validation(self):
        self.enable()
        self.config(confirm=False)
        replies = iter([self.call(body={"title": 42}), {"content": "输入无效", "tool_calls": []}])
        self.ctx.extension_services["ai-assist"].chat = lambda *a, **kw: next(replies)
        cid = self.conversation()
        self.send(cid)
        done = self.settled(cid)
        receipt = done["run"]["pending_calls"][0]
        self.assertEqual(receipt["result"]["status"], 422)
        self.assertEqual(self.ctx.store.list_series(), [])

    def test_model_cannot_escalate_grants_or_read_credentials(self):
        self.enable()
        self.config(scopes=["read", "write", "render", "admin"], confirm=False)
        replies = iter(
            [
                self.call("PUT /ext/ai-assist/settings", {}),
                {"content": "未获授权", "tool_calls": []},
            ]
        )
        self.ctx.extension_services["ai-assist"].chat = lambda *a, **kw: next(replies)
        cid = self.conversation()
        self.send(cid)
        done = self.settled(cid)
        self.assertIn("未获授权", done["run"]["pending_calls"][0]["result"]["error"])
        catalog = self.ok(self.client.get("/api/ext/ai-assist/tools"))["items"]
        for item in catalog:
            if item["path"].startswith("/tokens") or (
                item["path"] == "/settings" and item["method"] != "GET"
            ):
                self.assertFalse(item["allowed"])
                self.assertFalse(item["configurable"])
                self.assertTrue(item["reason"])

    def test_receipt_survives_reopen_without_replaying_a_request(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        calls = []

        def chat(*args, **kwargs):
            calls.append(1)
            return {"content": "完成", "tool_calls": []}

        service.chat = chat
        cid = self.conversation()
        self.send(cid, "first")
        self.settled(cid)
        self.send(cid, "second")
        self.settled(cid)
        service.store = ConversationStore(service.store.root)
        old = self.ok(self.client.get(f"/api/ext/ai-assist/conversations/{cid}/requests/first"))
        self.assertEqual((old["found"], old["status"]), (True, "accepted"))
        recent = self.ok(self.client.get(f"/api/ext/ai-assist/conversations/{cid}/requests/second"))
        self.assertEqual(recent["status"], "completed")
        self.send(cid, "first")
        self.assertEqual(calls, [1, 1])
        self.assertEqual(len(old["conversation"]["messages"]), 4)

    def test_safe_system_reads_remain_sanitized_and_self_disable_cannot_be_indirect(self):
        self.enable()
        self.config(scopes=["read", "write", "admin"], confirm=False)
        bridge = self.ctx.extension_services["ai-assist"].bridge
        response = asyncio.run(bridge.execute({"operation": "GET /settings"}, ["admin"]))
        self.assertEqual(response["status"], 200)
        self.assertNotIn("test-secret", json.dumps(response))
        with self.assertRaisesRegex(ValueError, "用户直接"):
            asyncio.run(
                bridge.execute(
                    {
                        "operation": "POST /extensions/{ext_id}/disable",
                        "path_parameters": {"ext_id": "ai-assist"},
                    },
                    ["admin"],
                )
            )

    def test_catalog_reads_are_available_but_code_and_secret_operations_are_human_owned(self):
        self.enable()
        service = self.ctx.extension_services["ai-assist"]
        settings = service.store.settings()
        settings.permissions.scopes = ["read", "write", "render", "admin"]
        forbidden = (
            ("POST", "/extension-market/package/install"),
            ("PUT", "/extension-market/source"),
            ("POST", "/extensions/package/enable"),
            ("PATCH", "/settings"),
            ("POST", "/tokens"),
            ("POST", "/update/download"),
            ("POST", "/backups/restore-plans/package/apply"),
        )
        settings.permissions.allow_operations = [f"{method} {path}" for method, path in forbidden]
        service.store.save_settings(settings)
        for method, path in forbidden:
            with self.subTest(path=path):
                operation = {
                    "id": f"{method} {path}",
                    "method": method,
                    "path": path,
                    "scope": "admin",
                }
                self.assertTrue(service.bridge.restriction(operation))
                self.assertFalse(service.bridge.allowed(operation))

        for method, path in (
            ("GET", "/settings"),
            ("GET", "/extension-market"),
            ("GET", "/extension-market/package"),
            ("GET", "/extensions"),
            ("GET", "/backups"),
            ("POST", "/update/check"),
            ("POST", "/backups"),
        ):
            with self.subTest(path=path):
                operation = {
                    "id": f"{method} {path}",
                    "method": method,
                    "path": path,
                    "scope": "admin",
                }
                self.assertFalse(service.bridge.restriction(operation))
                self.assertTrue(service.bridge.allowed(operation))

    def test_disabled_stops_inflight_and_keeps_images_independent(self):
        self.enable()
        entered, release = threading.Event(), threading.Event()

        def chat(*args, **kwargs):
            entered.set()
            release.wait(3)
            return self.call()

        service = self.ctx.extension_services["ai-assist"]
        service.chat = chat
        cid = self.conversation()
        self.send(cid)
        self.assertTrue(entered.wait(2))
        self.ok(self.client.delete(f"/api/ext/ai-assist/conversations/{cid}"), 409)
        self.ok(self.client.post("/api/extensions/ai-assist/disable"))
        release.set()
        release.set()
        time.sleep(0.05)
        done = service.get(cid)
        self.assertEqual(done["run"]["status"], "stopped")
        self.assertEqual(self.ctx.store.list_series(), [])
        self.assertIsNotNone(self.ctx.image_backend())

    def test_upload_and_model_image_content(self):
        self.enable()
        data = io.BytesIO()
        Image.new("RGB", (16, 16)).save(data, format="PNG")
        attachment = self.ok(
            self.client.post(
                "/api/ext/ai-assist/attachments",
                files={"file": ("image.png", data.getvalue(), "image/png")},
            ),
            201,
        )
        self.assertEqual(self.client.get(attachment["url"]).content, data.getvalue())
        messages = []

        def chat(channel, history, tools, **kwargs):
            messages.extend(history)
            return {"content": "图片已收到", "tool_calls": []}

        self.ctx.extension_services["ai-assist"].chat = chat
        cid = self.conversation()
        self.ok(
            self.client.post(
                f"/api/ext/ai-assist/conversations/{cid}/messages",
                json={
                    "content": "",
                    "attachment_ids": [attachment["id"]],
                    "idempotency_key": "image",
                },
            ),
            202,
        )
        self.settled(cid)
        self.assertTrue(
            messages[-1]["content"][-1]["image_url"]["url"].startswith("data:image/png;base64,")
        )
        self.ok(
            self.client.post(
                "/api/ext/ai-assist/attachments",
                files={"file": ("bad.png", b"not png", "image/png")},
            ),
            400,
        )

    def test_v2_scope_cannot_expand_through_chat(self):
        self.enable()
        self.config(scopes=["read", "write", "render", "admin"], confirm=False)
        token, raw = issue("limited", ["read", "write", "render"])
        self.ctx.store.put_doc(token)
        headers = {"Authorization": "Bearer " + raw}
        self.ok(self.client.get("/api/v2/ext/ai-assist/settings", headers=headers), 403)
        replies = iter(
            [
                self.call("POST /instances", {"name": "should not exist"}),
                {"content": "无权限", "tool_calls": []},
            ]
        )
        self.ctx.extension_services["ai-assist"].chat = lambda *a, **kw: next(replies)
        cid = self.conversation()
        self.ok(
            self.client.post(
                f"/api/v2/ext/ai-assist/conversations/{cid}/messages",
                headers=headers,
                json={"content": "添加服务", "idempotency_key": "remote"},
            ),
            202,
        )
        done = self.settled(cid)
        self.assertIn("未获授权", done["run"]["pending_calls"][0]["result"]["error"])

    def test_interrupted_receipt_is_not_replayed(self):
        self.enable()
        cid = self.conversation()
        data = self.ctx.extension_services["ai-assist"].store.get(cid)
        data["run"] = {
            "status": "running",
            "pending_calls": [{"status": "executing"}],
            "retry_pending": {"status": 429, "attempt": 1, "delay_seconds": 10},
        }
        self.ctx.extension_services["ai-assist"].store.put(data)
        reopened = ConversationStore(self.ctx.extension_services["ai-assist"].store.root)
        restored = reopened.get(cid)
        self.assertEqual(restored["run"]["status"], "interrupted")
        self.assertIsNone(restored["run"]["retry_pending"])
        self.assertEqual(restored["run"]["pending_calls"][0]["status"], "unknown")

    def test_safe_mode_skips_enabled_builtin(self):
        self.enable()
        self.ctx.extensions.unload("ai-assist")
        with patch.dict(os.environ, {"MIO_SAFE_MODE": "1"}):
            self.ctx.extensions.load_all()
        self.assertNotIn("ai-assist", self.ctx.extension_services)

    def test_rejected_call_does_not_run_or_repeat(self):
        self.enable()
        replies = iter([self.call(), {"content": "已取消", "tool_calls": []}])
        self.ctx.extension_services["ai-assist"].chat = lambda *a, **kw: next(replies)
        cid = self.conversation()
        self.send(cid)
        call = self.settled(cid)["run"]["pending_calls"][0]
        self.ok(
            self.client.post(
                f"/api/ext/ai-assist/conversations/{cid}/approval",
                json={"call_id": call["id"], "approved": False},
            ),
            202,
        )
        done = self.settled(cid)
        self.assertEqual(done["run"]["status"], "completed")
        self.assertEqual(done["run"]["pending_calls"][0]["status"], "rejected")
        self.assertEqual(self.ctx.store.list_series(), [])

    def test_one_operation_override_preserves_default_scope_and_token_ceiling(self):
        self.enable()
        cfg = self.ctx.extension_services["ai-assist"].store.settings()
        cfg.permissions.scopes = ["read"]
        cfg.permissions.allow_operations = ["POST /series"]
        self.ctx.extension_services["ai-assist"].store.save_settings(cfg)
        bridge = self.ctx.extension_services["ai-assist"].bridge
        self.assertTrue(bridge.allowed(bridge.operation("GET /series")))
        self.assertTrue(bridge.allowed(bridge.operation("POST /series")))
        self.assertFalse(bridge.allowed(bridge.operation("POST /series"), ["read"]))
        cfg.permissions.deny_operations = ["POST /series"]
        self.ctx.extension_services["ai-assist"].store.save_settings(cfg)
        self.assertFalse(bridge.allowed(bridge.operation("POST /series")))

    def test_uploaded_image_reaches_real_asset_api(self):
        self.enable()
        payload = io.BytesIO()
        Image.new("RGB", (16, 16)).save(payload, format="PNG")
        attachment = self.ctx.extension_services["ai-assist"].upload(
            payload.getvalue(), "original.png"
        )
        bridge = self.ctx.extension_services["ai-assist"].bridge
        result = asyncio.run(
            bridge.execute(
                {
                    "operation": "POST /assets",
                    "attachment_id": attachment["id"],
                    "query": {"filename": "original.png"},
                },
                ["write"],
            )
        )
        self.assertEqual(result["status"], 201)
        asset_id = result["result"]["id"]
        self.assertEqual(self.ctx.assets.read(asset_id), payload.getvalue())
        download = asyncio.run(
            bridge.execute(
                {
                    "operation": "GET /assets/{asset_id}",
                    "path_parameters": {"asset_id": asset_id},
                },
                ["read"],
            )
        )
        self.assertEqual(download["content_type"], "image/png")
        self.assertEqual(download["download_path"], f"/api/assets/{asset_id}")

    def test_unknown_mutation_result_stops_without_retry(self):
        self.enable()
        self.config(confirm=False)
        count = []

        def chat(*args, **kwargs):
            count.append(1)
            return self.call()

        self.ctx.extension_services["ai-assist"].chat = chat
        original = self.ctx.extension_services["ai-assist"].bridge.execute

        async def lost_response(args, scopes):
            await original(args, scopes)
            raise RuntimeError("response lost")

        self.ctx.extension_services["ai-assist"].bridge.execute = lost_response
        cid = self.conversation()
        self.send(cid)
        done = self.settled(cid)
        self.assertEqual(done["run"]["status"], "failed")
        self.assertEqual(done["run"]["pending_calls"][0]["status"], "unknown")
        self.assertEqual(len(self.ctx.store.list_series()), 1)
        self.assertEqual(len(count), 1)
        self.send(cid)
        self.assertEqual(len(self.ctx.store.list_series()), 1)

    def test_actual_operation_wrapper_runs_once(self):
        self.enable()
        calls = []

        async def wrap(next_operation, **arguments):
            calls.append(arguments["payload"].title)
            return await next_operation()

        self.ctx.registry.register("operation", "POST /series", wrap, source="test")
        result = asyncio.run(
            self.ctx.extension_services["ai-assist"].bridge.execute(
                {"operation": "POST /series", "body": {"title": "wrapped"}}, ["write"]
            )
        )
        self.assertEqual(result["status"], 201)
        self.assertEqual(calls, ["wrapped"])

    def test_permissions_rechecked_after_approval(self):
        self.enable()
        replies = iter([self.call(), {"content": "无权限", "tool_calls": []}])
        self.ctx.extension_services["ai-assist"].chat = lambda *a, **kw: next(replies)
        cid = self.conversation()
        self.send(cid)
        call = self.settled(cid)["run"]["pending_calls"][0]
        self.config(scopes=["read"])
        self.ok(
            self.client.post(
                f"/api/ext/ai-assist/conversations/{cid}/approval",
                json={"call_id": call["id"], "approved": True},
            ),
            202,
        )
        self.assertEqual(self.settled(cid)["run"]["pending_calls"][0]["status"], "failed")
        self.assertEqual(self.ctx.store.list_series(), [])

    def test_extension_operation_is_discovered_and_requires_exact_grant(self):
        from tests.test_extensions import write_ext

        self.enable()
        write_ext(self.ctx.extensions.root)
        info = self.ctx.extensions.info("demo")
        self.ctx.extensions.enable("demo", info.digest)
        create_app(self.ctx, serve_web=False)
        bridge = self.ctx.extension_services["ai-assist"].bridge
        operation = bridge.operation("GET /ext/demo/hello")
        self.assertFalse(bridge.allowed(operation))
        config = self.ctx.extension_services["ai-assist"].store.settings()
        config.permissions.allow_operations = [operation["id"]]
        self.ctx.extension_services["ai-assist"].store.save_settings(config)
        response = asyncio.run(bridge.execute({"operation": operation["id"]}, ["admin"]))
        self.assertEqual(response["result"]["hi"], "demo")
        self.ctx.extensions.disable("demo")
        with self.assertRaises(ValueError):
            asyncio.run(bridge.execute({"operation": operation["id"]}, ["admin"]))

    def test_default_text_client_is_gated_but_image_client_is_not(self):
        import tempfile

        with tempfile.TemporaryDirectory() as root:
            ctx = AppContext.create(Path(root) / "data", autostart=False, seed_instance=False)
            try:
                with self.assertRaisesRegex(Exception, "文本模型"):
                    ctx.llm_factory()
                self.assertIsNotNone(ctx.image_backend())
                executor = ctx.registry.get("job_executor", "cloud.render")
                self.assertIsNotNone(executor.llm_factory())
                info = ctx.extensions.info("ai-assist")
                ctx.extensions.enable("ai-assist", info.digest)
                self.assertTrue(ctx.extension_services["ai-assist"].enabled)
            finally:
                ctx.close()

    def test_server_error_after_mutation_does_not_continue_model_loop(self):
        self.enable()
        self.config(confirm=False)
        replies = []

        def chat(*args, **kwargs):
            replies.append(1)
            return self.call()

        self.ctx.extension_services["ai-assist"].chat = chat

        async def server_error(args, scopes):
            return {"status": 500, "result": {"detail": "unknown outcome"}}

        self.ctx.extension_services["ai-assist"].bridge.execute = server_error
        cid = self.conversation()
        self.send(cid)
        done = self.settled(cid)
        self.assertEqual(done["run"]["status"], "failed")
        self.assertEqual(done["run"]["pending_calls"][0]["status"], "unknown")
        self.assertEqual(len(replies), 1)
