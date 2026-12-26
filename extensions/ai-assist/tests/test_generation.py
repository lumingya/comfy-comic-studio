"""Generation context, dispatch limits and receipts using a synthetic local workspace."""

import io
import threading
from unittest.mock import Mock

from mio_server.auth import issue
from mio_server.extensions.public import LLMError
from PIL import Image

from .test_service import AssistCase


class GenerationTests(AssistCase):
    route = "/api/ext/ai-assist/settings"

    def setUp(self):
        super().setUp()
        self.enable()
        self.service = self.ctx.extension_services["ai-assist"]
        self.cid = self.conversation()
        self.endpoint = f"/api/ext/ai-assist/conversations/{self.cid}"

    def settings(self):
        config = self.ok(self.client.get(self.route))
        config.pop("storage_path")
        return config

    def configure(self, **fields):
        config = self.settings()
        config["generation"].update(fields)
        return self.ok(self.client.put(self.route, json=config))["generation"]

    def test_validates_limits_and_rejects_stale_whole_settings(self):
        old = self.settings()
        self.assertEqual(
            old["generation"],
            {
                "history_turns": None,
                "history_images": True,
                "max_calls": 12,
                "retries": 0,
                "retry_delay_seconds": 2,
                "retry_statuses": [429, 503],
            },
        )
        for changes in (
            {"history_turns": -1},
            {"history_turns": 101},
            {"history_turns": False},
            {"max_calls": 13},
            {"max_calls": 0},
            {"retries": 6},
            {"retry_delay_seconds": 61},
            {"retry_statuses": [399]},
            {"retry_statuses": [600]},
            {"retry_statuses": []},
            {"retry_statuses": [429] * 201},
        ):
            with self.subTest(changes=changes):
                self.ok(self.client.put(self.route, json={**old, "generation": changes}), 422)
        new = self.settings()
        new["permissions"]["scopes"] = ["read"]
        new["generation"].update(history_turns=0, retry_statuses=[503, 429, 503])
        saved = self.ok(self.client.put(self.route, json=new))
        self.assertNotEqual(saved["settings_revision"], old["settings_revision"])
        self.assertEqual(saved["generation"]["retry_statuses"], [503, 429])
        old["active_channel_id"] = ""
        changed = self.ok(self.client.put(self.route, json=old), 409)
        self.assertEqual(changed["kind"], "assist_settings_changed")
        self.assertEqual(self.ok(self.client.get(self.route)), saved)

    def test_generation_check_rejects_stale_send_but_can_recover_a_receipt(self):
        self.service.chat = Mock(return_value={"content": "收到"})
        generation = self.configure(history_turns=0, history_images=False)
        body = {
            "content": "第二幕",
            "idempotency_key": "received",
            "expected_generation": generation,
        }
        self.ok(self.client.post(self.endpoint + "/messages", json=body), 202)
        original = self.settled(self.cid)
        self.configure(history_turns=None, history_images=True)
        self.assertEqual(
            self.ok(self.client.post(self.endpoint + "/messages", json=body), 202), original
        )
        body["idempotency_key"] = "new"
        conflict = self.ok(self.client.post(self.endpoint + "/messages", json=body), 409)
        self.assertEqual(conflict["kind"], "assist_generation_changed")
        self.assertFalse(self.service.request_receipt(self.cid, "new")["found"])
        self.assertEqual(self.service.get(self.cid), original)
        self.service.chat.assert_called_once()

    def test_checks_the_preview_before_send_but_not_when_recovering_a_receipt(self):
        self.service.chat = Mock(return_value={"content": "收到"})
        body = {
            "content": "第一幕",
            "idempotency_key": "original",
            "expected_last_message_id": "",
        }
        url = self.endpoint + "/messages"
        self.ok(self.client.post(url, json=body), 202)
        original = self.settled(self.cid)
        self.assertEqual(self.ok(self.client.post(url, json=body), 202), original)
        body.update(idempotency_key="next", content="第二幕")
        for last in ("", original["messages"][0]["id"]):
            body["expected_last_message_id"] = last
            conflict = self.ok(self.client.post(url, json=body), 409)
            self.assertEqual(conflict["kind"], "assist_context_changed")
            self.assertFalse(self.service.request_receipt(self.cid, "next")["found"])
            self.assertEqual(self.service.get(self.cid), original)
        self.service.chat.assert_called_once()
        body["expected_last_message_id"] = original["messages"][-1]["id"]
        self.ok(self.client.post(url, json=body), 202)
        self.settled(self.cid)
        self.assertEqual(self.service.chat.call_count, 2)

    def test_history_keeps_whole_turns_without_reading_omitted_images(self):
        image = io.BytesIO()
        Image.new("RGB", (2, 2)).save(image, format="PNG")
        fresh = self.service.upload(image.getvalue(), "current.png")
        data = self.service.store.get(self.cid)
        data["messages"] = [
            {"role": "user", "content": "第一幕", "attachment_ids": ["missing-1"]},
            {"role": "assistant", "content": "已收到"},
            {"role": "user", "content": "第二幕", "attachment_ids": ["missing-2"]},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": "prev"}],
                "provider_state": {"opaque": "state"},
            },
            {"role": "tool", "tool_call_id": "prev", "content": "{}"},
            {"role": "assistant", "content": "已完成"},
        ]
        self.service.store.put(data)
        self.service.chat = Mock(return_value={"content": "继续"})
        self.configure(history_turns=1, history_images=False)
        self.ok(
            self.client.post(
                self.endpoint + "/messages",
                json={
                    "content": "第三幕",
                    "idempotency_key": "current",
                    "attachment_ids": [fresh["id"]],
                },
            ),
            202,
        )
        done = self.settled(self.cid)
        self.assertEqual(len(done["messages"]), 8)
        sent = self.service.chat.call_args.args[1]
        self.assertEqual(
            [m["role"] for m in sent], ["system", "user", "assistant", "tool", "assistant", "user"]
        )
        self.assertEqual(sent[1]["content"], "第二幕\n[已省略 1 张历史图片]")
        self.assertEqual(sent[2]["provider_state"], {"opaque": "state"})
        self.assertEqual(sent[3]["tool_call_id"], "prev")
        self.assertEqual(sent[-1]["content"][-1]["type"], "image_url")
        self.configure(history_turns=0, history_images=True)
        self.send(self.cid)
        self.assertEqual(self.settled(self.cid)["run"]["status"], "completed")
        self.assertEqual(
            [m["role"] for m in self.service.chat.call_args.args[1]], ["system", "user"]
        )

    def test_retry_after_approval_keeps_original_policy_and_never_replays_tool(self):
        frozen = self.configure(history_turns=0, retries=2, retry_delay_seconds=40)
        calls, delays = [], []

        def record_wait(delay):
            run = self.service.get(self.cid)["run"]
            delays.append((delay, run["retry_pending"], run["retries_used"]))

        def chat(channel, messages, *args, **kwargs):
            calls.append((channel["id"], messages))
            if len(calls) == 1:
                return self.call()
            self.service.stops[self.cid].wait = record_wait
            if len(calls) <= 3:
                raise LLMError("稍后再试", status=429 if len(calls) == 2 else 503, sent=True)
            return {"content": "新画册已建好"}

        self.service.chat = chat
        self.send(self.cid)
        waiting = self.settled(self.cid)["run"]
        self.assertEqual(waiting["status"], "waiting_approval")
        self.configure(retries=0, max_calls=1)
        self.switch_channel()
        self.ok(
            self.client.post(
                self.endpoint + "/approval",
                json={
                    "call_id": waiting["pending_calls"][0]["id"],
                    "approved": True,
                },
            ),
            202,
        )
        run = self.settled(self.cid)["run"]
        self.assertEqual(run["generation"], frozen)
        self.assertEqual((run["status"], run["rounds"], run["retries_used"]), ("completed", 4, 2))
        self.assertIsNone(run["retry_pending"])
        self.assertEqual(
            delays,
            [
                (40, {"attempt": 1, "status": 429, "delay_seconds": 40}, 0),
                (60, {"attempt": 2, "status": 503, "delay_seconds": 60}, 1),
            ],
        )
        self.assertEqual([c[0] for c in calls], ["fake"] * 4)
        self.assertEqual([m["role"] for m in calls[1][1]], ["system", "user", "assistant", "tool"])
        self.assertEqual(calls[1:], [calls[1]] * 3)
        self.assertEqual(len(self.ctx.store.list_series()), 1)

    def test_no_automatic_retry_by_default_or_for_ambiguous_or_unlisted_failures(self):
        refused = LLMError("限流", status=429, sent=True)
        for i, problem in enumerate(
            (
                refused,
                LLMError("请求结果未知", sent=None),
                LLMError("JSON 无效", sent=True),
                LLMError("被拒绝", status=403, sent=True),
                TimeoutError("上游超时"),
            )
        ):
            if i == 1:
                self.configure(retries=2, retry_delay_seconds=1)
            self.service.chat = Mock(side_effect=problem)
            self.send(self.cid, str(i))
            run = self.settled(self.cid)["run"]
            self.assertEqual((run["status"], run["rounds"], run["retries_used"]), ("failed", 1, 0))
            self.assertEqual(run["error"], str(problem))
            self.service.chat.assert_called_once()

    def test_call_limit_keeps_last_http_error_and_accounts_for_tools(self):
        self.configure(retries=5, max_calls=2, retry_statuses=[418])

        def limited(*args, **kwargs):
            self.service.stops[self.cid].wait = lambda delay: False
            raise LLMError("HTTP 418", status=418, sent=True)

        self.service.chat = limited
        self.send(self.cid)
        run = self.settled(self.cid)["run"]
        self.assertEqual((run["rounds"], run["retries_used"], run["error"]), (2, 1, "HTTP 418"))
        self.configure(max_calls=1)
        self.service.chat = Mock(return_value=self.call())
        self.send(self.cid, "two")
        waiting = self.settled(self.cid)["run"]
        self.ok(
            self.client.post(
                self.endpoint + "/approval",
                json={
                    "call_id": waiting["pending_calls"][0]["id"],
                    "approved": True,
                },
            ),
            202,
        )
        done = self.settled(self.cid)["run"]
        self.assertEqual(done["status"], "failed")
        self.assertIn("1 次模型调用上限", done["error"])
        self.assertEqual(len(self.ctx.store.list_series()), 1)
        self.service.chat.assert_called_once()

    def test_stop_and_channel_replacement_interrupt_a_pending_retry(self):
        self.configure(retries=2, retry_delay_seconds=60)
        for action in ("stop", "replace"):
            waiting = threading.Event()

            def limited(*args, **kwargs):
                stop = self.service.stops[self.cid]
                wait = stop.wait

                def pause(seconds):
                    waiting.set()
                    return wait(seconds)

                stop.wait = pause
                raise LLMError("HTTP 429", status=429, sent=True)

            self.service.chat = Mock(side_effect=limited)
            self.send(self.cid, action)
            self.assertTrue(waiting.wait(3))
            if action == "stop":
                self.ok(self.client.post(self.endpoint + "/stop"))
            else:
                config = self.settings()
                config["channels"][0]["model"] = "replacement"
                self.ok(self.client.put(self.route, json=config))
            run = self.settled(self.cid)["run"]
            self.assertEqual(run["status"], "stopped" if action == "stop" else "failed")
            self.assertIsNone(run["retry_pending"])
            self.assertEqual(run["retries_used"], 0)
            self.service.chat.assert_called_once()

    def test_revoked_render_scope_stops_before_retry_dispatch(self):
        self.configure(retries=1)
        token, raw = issue("limited", ["read", "render"])
        self.ctx.store.put_doc(token)

        def revoke(seconds):
            token.scopes = ["read"]
            self.ctx.store.put_doc(token)

        def limited(*args, **kwargs):
            self.service.stops[self.cid].wait = revoke
            raise LLMError("HTTP 429", status=429, sent=True)

        self.service.chat = Mock(side_effect=limited)
        self.ok(
            self.client.post(
                f"/api/v2/ext/ai-assist/conversations/{self.cid}/messages",
                headers={"Authorization": "Bearer " + raw},
                json={"content": "新一话", "idempotency_key": "send"},
            ),
            202,
        )
        run = self.settled(self.cid)["run"]
        self.assertEqual((run["status"], run["rounds"], run["retries_used"]), ("failed", 1, 0))
        self.assertIn("已撤销生成权限", run["error"])
        self.assertIsNone(run["retry_pending"])
        self.service.chat.assert_called_once()
