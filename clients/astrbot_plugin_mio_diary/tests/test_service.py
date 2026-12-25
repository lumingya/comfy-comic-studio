"""Offline durable-driver, permission and session race regressions."""

from __future__ import annotations

import asyncio
import copy
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core.client import ClientError  # noqa: E402
from core.config import configuration  # noqa: E402
from core.delivery import Delivery, DeliveryError  # noqa: E402
from core.service import DiaryService  # noqa: E402
from core.store import Store, _Journal  # noqa: E402


class Event:
    unified_msg_origin = "qq-main:GroupMessage:42"
    role = "admin"

    def __init__(self, self_id="10001", sender="20001"):
        self.self_id, self.sender = self_id, sender

    def get_self_id(self):
        return self.self_id

    def get_platform_name(self):
        return "aiocqhttp"

    def get_sender_id(self):
        return self.sender

    def get_sender_name(self):
        return "群友"


class FakeClient:
    def __init__(self):
        self.calls = []
        self.panels, self.jobs = {}, {}
        self.render_count = 0
        self.job_state = "completed"
        self.lost_render_response = False
        self.board = None
        self.assemblies = {}
        self.concurrency = None
        self.bible = {
            "characters": [{"id": "existing", "name": "司机", "age": 38}],
            "locations": [],
            "props": [],
            "styles": [],
        }

    async def request(self, method, path, body=None, params=None):
        self.calls.append((method, path, copy.deepcopy(body)))
        if method == "POST" and path == "/workshop/storyboards":
            assert body["panels"], "Mio rejects assembly of empty storyboards"
            self.board = copy.deepcopy(body)
            return {"id": "board_test"}
        if path == "/workshop/assemble":
            receipt = body["idempotency_key"]
            if receipt not in self.assemblies:
                self.assemblies[receipt] = copy.deepcopy(body)
                self.panels = {p["id"]: p for p in self.board["panels"]}
                self.concurrency = body["concurrency"]
            assert self.assemblies[receipt] == body, "Assembly replay changed its frozen intent"
            return {"series": {"id": "series_test"}, "episode": {"id": "episode_test"}}
        if path == "/series/series_test":
            if method == "GET":
                return {"bible": copy.deepcopy(self.bible), "concurrency": self.concurrency}
            if method == "PATCH" and body.get("bible"):
                self.bible = copy.deepcopy(body["bible"])
            if method == "PATCH" and "concurrency" in body:
                self.concurrency = body["concurrency"]
            return {}
        if method == "GET" and path == "/episodes/episode_test":
            return {
                "panels": list(self.panels.values()),
                "takes": [
                    {"panel_id": p["id"], "status": "adopted", "asset_id": "asset_" + p["id"]}
                    for p in self.panels.values()
                ],
            }
        if path == "/episodes/episode_test/panels" and method == "POST":
            self.panels[body["panel"]["id"]] = body["panel"]
            return {"panels": list(self.panels.values())}
        if path.startswith("/episodes/episode_test/panels/") and method == "PATCH":
            self.panels[path.split("/")[-1]].update(body["changes"])
            return {}
        if path == "/episodes/episode_test/render":
            receipt = body["idempotency_key"]
            if receipt not in self.jobs:
                self.render_count += 1
                self.jobs[receipt] = {
                    "id": "job_" + str(self.render_count),
                    "body": copy.deepcopy(body),
                }
            result = self.jobs[receipt]
            if self.lost_render_response:
                self.lost_render_response = False
                raise ClientError("unknown", uncertain=True)
            return {"id": result["id"]}
        if path.startswith("/jobs/"):
            job = next((j for j in self.jobs.values() if j["id"] == path.split("/")[-1]), None)
            if job:
                state = {"completed": "complete", "blocked": "uncertain", "failed": "failed"}.get(
                    self.job_state, "running"
                )
                return {
                    "state": self.job_state,
                    "items": [
                        {
                            "state": state,
                            "input": {"meta": {"panel_id": pid}},
                            "error": {"message": "node failed"}
                            if state in {"uncertain", "failed"}
                            else None,
                        }
                        for pid in job["body"]["panel_ids"]
                    ],
                }
            return {"state": "completed", "items": []}
        return {}

    async def close(self):
        pass


class ServiceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.context = SimpleNamespace(persona_manager=None)
        self.service = DiaryService(
            self.context,
            {
                "mio": {"workflow_id": "workflow_test", "delivery_mode": "both"},
                "capture": {
                    "min_interval_seconds": 0,
                    "min_turns_between_records": 0,
                    "auto_generate_threshold": 0,
                    "min_generate_interval_seconds": 0,
                },
            },
            Path(self.temp.name),
        )
        await self.service.client.close()
        await self.service.media.close()
        self.client = FakeClient()
        self.service.client = self.client
        self.service.media = SimpleNamespace(collect=AsyncMock(return_value=[]), close=AsyncMock())
        self.service.delivery = SimpleNamespace(
            export_html=AsyncMock(return_value={"id": "export_test"}),
            download_export=AsyncMock(return_value=Path(self.temp.name) / "work.html"),
            send_html=AsyncMock(),
            send_frames=AsyncMock(),
        )
        self.event = Event()

    async def asyncTearDown(self):
        await self.service.close()
        self.temp.cleanup()

    async def record(self, prompt="两位青年在雨中等车", refs=None, event=None):
        return await self.service.capture(
            event or self.event,
            {
                "title": "等车",
                "prompt": prompt,
                "refs": refs or {},
                "dialogues": [{"speaker": "青年", "text": "车快来了。", "kind": "speech"}],
            },
        )

    async def state(self, event=None):
        return (await self.service._state(event or self.event))[1]

    async def finish_task(self):
        key, _ = await self.service._state(self.event)
        task = self.service.tasks.get(key)
        if task:
            await asyncio.wait_for(task, timeout=2)

    async def reload_service(self, concurrency):
        old = self.service
        await old.close()
        config = copy.deepcopy(old.config)
        config["mio"]["concurrency"] = concurrency
        self.service = DiaryService(self.context, config, Path(self.temp.name))
        await self.service.client.close()
        await self.service.media.close()
        self.service.client = self.client
        self.service.media = SimpleNamespace(collect=AsyncMock(return_value=[]), close=AsyncMock())
        self.service.delivery = old.delivery

    async def test_batch_capture_uses_no_compute(self):
        await self.record()
        self.assertEqual(self.client.calls, [])
        self.assertEqual((await self.state())["panels"][0]["status"], "draft")

    async def _failed_dependency_chain(self):
        await self.record()
        await self.record("refer_image(1) 青年回头")
        await self.record("refer_image(2) 青年上车")
        original = self.client.request

        async def request(method, path, body=None, params=None):
            result = await original(method, path, body, params)
            if method == "GET" and path == "/jobs/job_1":
                result["state"] = "failed"
                for index, item in enumerate(result["items"]):
                    item.update(
                        state="skipped" if index else "failed",
                        error={
                            "kind": "dependency_blocked" if index else "render_error",
                            "message": "前置任务未完成" if index else "node failed",
                        },
                    )
            return result

        self.client.request = request
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "failed")

    async def test_batch_dependency_blocked_recovers_after_edit_without_retry(self):
        await self._failed_dependency_chain()
        await self.service.edit(self.event, 1, prompt="修正后的等车画面", retry=False)
        self.assertIn("已安排", await self.service.generate(self.event))
        await self.finish_task()
        self.assertEqual(len((await self.state())["history"]), 3)
        self.assertEqual(self.client.render_count, 2)
        self.service.delivery.send_frames.assert_awaited_once()

    async def test_batch_dependency_blocked_recovers_after_upstream_retry(self):
        await self._failed_dependency_chain()
        await self.service.edit(self.event, 1, prompt="修正后的等车画面", retry=True)
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "completed")
        self.assertIn("已安排", await self.service.generate(self.event))
        await self.finish_task()
        self.assertEqual(len((await self.state())["history"]), 3)
        self.assertEqual(self.client.render_count, 3)
        self.service.delivery.send_frames.assert_awaited_once()

    async def test_dependency_blocked_keeps_failed_or_uncertain_source_blocked(self):
        await self._failed_dependency_chain()
        self.assertIn("失败幕", await self.service.generate(self.event))
        key, state = await self.service._state(self.event)
        state["panels"][0]["status"] = "uncertain"
        await self.service.store.save(key, state)
        self.assertIn("不确定任务", await self.service.generate(self.event))
        self.assertEqual(self.client.render_count, 1)

    async def test_dependency_blocked_generate_after_source_already_completed(self):
        await self._failed_dependency_chain()
        key, state = await self.service._state(self.event)
        state["panels"][0].update(status="completed", error="")
        await self.service.store.save(key, state)
        self.assertIn("已安排", await self.service.generate(self.event))
        await self.finish_task()
        self.assertEqual(len((await self.state())["history"]), 3)
        self.assertEqual(self.client.render_count, 2)

    async def test_poll_own_cancellation_and_unrelated_skip_remain_failed(self):
        await self._failed_dependency_chain()
        original = self.client.request

        async def request(method, path, body=None, params=None):
            result = await original(method, path, body, params)
            if path == "/jobs/job_1":
                result["items"][1].update(state="canceled", error={"kind": "user_canceled"})
                result["items"][2].update(state="skipped", error={"kind": "other_reason"})
            return result

        self.client.request = request
        key, state = await self.service._state(self.event)
        state["job"] = state["last_job"]
        await self.service._poll(key, state)
        self.assertEqual([p["status"] for p in state["panels"]], ["failed"] * 3)

    async def test_frame_recovery_skips_confirmed_ids_across_reload(self):
        for _ in range(5):
            await self.record()
        original_ids = [p["id"] for p in (await self.state())["panels"]]
        # Non-contiguous acknowledgements must not be interpreted as a prefix.
        confirmed = [original_ids[0], original_ids[2]]
        error = DeliveryError("lost acknowledgement", uncertain=True)
        error.delivered_panel_ids = confirmed
        error.rejected_panel_ids = [original_ids[1]]
        self.service.delivery.send_frames.side_effect = error
        await self.service.generate(self.event)
        await self.finish_task()
        state = await self.state()
        self.assertEqual(state["phase"], "uncertain")
        self.assertEqual(set(state["delivered_panel_ids"]), set(confirmed))
        self.assertEqual(state["rejected_panel_ids"], [original_ids[1]])
        await self.reload_service(concurrency=1)
        self.service.delivery.send_frames.reset_mock(side_effect=True)
        await self.service.initialize()
        self.service.delivery.send_frames.assert_not_awaited()
        self.assertIn("已安排", await self.service.generate(self.event))
        await self.finish_task()
        call = self.service.delivery.send_frames.await_args
        self.assertEqual(set(call.kwargs["delivered_panel_ids"]), set(confirmed))
        self.assertEqual([p["id"] for p in call.args[2]], original_ids)
        self.assertEqual(len((await self.state())["history"]), 5)
        self.assertEqual(self.client.render_count, 1)

    async def test_polish_missing_fields_is_clear_and_atomic(self):
        await self.record()
        self.service.config["capture"]["polish_before_render"] = True
        for missing in ("prompt", "dialogues"):
            with self.subTest(missing=missing):
                proposed = {"number": 1, "prompt": "润色", "dialogues": []}
                proposed.pop(missing)
                provider = SimpleNamespace(
                    text_chat=AsyncMock(
                        return_value=SimpleNamespace(completion_text=json.dumps([proposed]))
                    )
                )
                self.context.get_using_provider_async = AsyncMock(return_value=provider)
                state = await self.state()
                before = copy.deepcopy(state)
                with self.assertRaisesRegex(ValueError, missing):
                    await self.service._polish(state)
                self.assertEqual(state, before)
        self.assertEqual(self.client.render_count, 0)

    async def test_real_frame_batches_resume_only_unconfirmed_panels(self):
        await self._frame_batch_resume()

    async def test_frame_checkpoint_write_failure_preserves_confirmed_ids(self):
        await self._frame_batch_resume(fail_checkpoint=True)

    async def _frame_batch_resume(self, fail_checkpoint=False):
        for _ in range(5):
            await self.record()
        ids = [p["id"] for p in (await self.state())["panels"]]
        delivery = Delivery(
            self.context, self.client, Path(self.temp.name), {"forward_batch_size": 2}
        )
        delivery._send = AsyncMock(side_effect=[True, DeliveryError("lost ack", uncertain=True)])

        async def download(method, path, destination, params=None):
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(b"offline image")
            return destination

        self.client.download = AsyncMock(side_effect=download)
        self.service.delivery.send_frames = delivery.send_frames
        if fail_checkpoint:
            original_save = self.service.store.save
            failed = False

            async def save(key, state, *args):
                nonlocal failed
                if state.get("delivered_panel_ids") and not failed:
                    failed = True
                    raise OSError("temporary write failure")
                await original_save(key, state, *args)

            self.service.store.save = save
        components = SimpleNamespace(
            Image=SimpleNamespace(fromFileSystem=lambda path: SimpleNamespace(file=path)),
            Plain=lambda text: SimpleNamespace(text=text),
        )
        # Plain batches use the same durable receipt path as QQ Nodes; no SDK/network.
        self.event.get_platform_name = lambda: "telegram"
        with patch.dict(sys.modules, {"astrbot.api.message_components": components}):
            await self.service.generate(self.event, mode="forward")
            await self.finish_task()
            state = await self.state()
            self.assertEqual(state["delivered_panel_ids"], ids[:2])
            self.assertEqual(state["phase"], "uncertain")
            expected_calls = 1 if fail_checkpoint else 2
            self.assertEqual(delivery._send.await_count, expected_calls)
            self.service.config["capture"]["allow_ai_trigger"] = True
            self.assertIn("需用户核对", await self.service.generate(self.event, ai=True))
            await self.reload_service(concurrency=1)
            await self.service.initialize()
            self.assertEqual(delivery._send.await_count, expected_calls)
            self.client.download.reset_mock()
            delivery._send.reset_mock(side_effect=True)
            delivery._send.return_value = True
            await self.service.generate(self.event, mode="forward")
            await self.finish_task()
        self.assertEqual(len((await self.state())["history"]), 5)
        self.assertEqual(delivery._send.await_count, 2)
        self.assertEqual(
            [call.args[1].split("/")[-2] for call in self.client.download.await_args_list],
            ids[2:],
        )
        self.assertEqual(self.client.render_count, 1)

    async def test_delivery_checkpoint_survives_cancel_before_error_handler(self):
        await self.record()
        await self.record()
        ids = [p["id"] for p in (await self.state())["panels"]]
        checkpointed = asyncio.Event()

        async def send(*args, on_progress, **kwargs):
            await on_progress([ids[1]], [ids[0]])
            checkpointed.set()
            await asyncio.Event().wait()

        self.service.delivery.send_frames.side_effect = send
        await self.service.generate(self.event)
        await asyncio.wait_for(checkpointed.wait(), timeout=2)
        await self.reload_service(concurrency=1)
        self.assertEqual((await self.state())["delivered_panel_ids"], [ids[1]])
        await self.service.initialize()
        self.assertEqual((await self.state())["phase"], "uncertain")
        self.assertEqual((await self.state())["rejected_panel_ids"], [ids[0]])
        self.assertEqual(self.client.render_count, 1)

    async def test_own_skip_or_failure_needs_its_own_edit(self):
        await self._failed_dependency_chain()
        key, state = await self.service._state(self.event)
        state["panels"][1].update(status="failed", error="own failure")
        await self.service.store.save(key, state)
        await self.service.edit(self.event, 1, prompt="修正画面")
        self.assertIn("失败幕", await self.service.generate(self.event))
        self.assertEqual((await self.state())["panels"][2]["status"], "dependency_blocked")

    async def test_same_session_parallel_capture_cannot_bypass_interval(self):
        self.service.config["capture"]["min_interval_seconds"] = 60
        await asyncio.gather(self.record(), self.record(), self.record())
        state = await self.state()
        self.assertEqual(len(state["panels"]), 1)
        self.assertTrue(state["pending_feedback"])
        injected = await self.service.request_context(self.event, None)
        self.assertIn("60", injected)
        self.assertIn("真实草稿", injected)
        self.assertEqual((await self.state())["pending_feedback"], [])

    async def test_locked_sqlite_write_yields_and_cancellation_keeps_session_order(self):
        await self.state()
        blocker = sqlite3.connect(Path(self.temp.name) / "diary.sqlite3")
        blocker.execute("BEGIN IMMEDIATE")
        first = asyncio.create_task(self.service.feedback(self.event, "first"))
        second = None
        try:
            # A blocked SQLite write must not prevent timers or cancellation from
            # running. A synchronous implementation exhausts busy_timeout here.
            for _ in range(5):
                await asyncio.sleep(0.01)
                self.assertFalse(first.done())
            first.cancel()
            second = asyncio.create_task(self.service.feedback(self.event, "second"))
            await asyncio.sleep(0.03)
            self.assertFalse(first.done())
            self.assertFalse(second.done())
        finally:
            blocker.rollback()
            blocker.close()
            with self.assertRaises(asyncio.CancelledError):
                await first
            if second is not None:
                await second
        self.assertEqual((await self.state())["pending_feedback"], ["first", "second"])

    async def test_turn_cooldown_and_limit_and_blocked_feedback(self):
        self.service.config["capture"]["min_turns_between_records"] = 2
        await self.record()
        await self.record()
        self.assertIn("轮", (await self.state())["pending_feedback"][-1])
        await self.service.request_context(self.event, None)
        await self.service.request_context(self.event, None)
        self.service.config["capture"]["max_draft_panels"] = 1
        await self.record()
        self.assertIn("上限", (await self.state())["pending_feedback"][-1])
        self.service.config["capture"]["max_draft_panels"] = 5
        self.service.config["capture"]["blocked_keywords"] = ["秘密词"]
        await self.record("秘密词在画面中")
        self.assertIn("敏感词", (await self.state())["pending_feedback"][-1])

    async def test_reference_validation_does_not_create_fake_number(self):
        await self.record("refer_image(99)")
        self.assertEqual((await self.state())["panels"], [])
        self.assertIn("参考幕号", (await self.state())["pending_feedback"][-1])
        await self.record()
        await self.record("refer_image(1)", {"ref_panels": [1]})
        self.assertEqual((await self.state())["panels"][1]["refs"]["ref_panels"], [1])

    async def test_bot_self_id_isolates_same_umo(self):
        await self.record()
        other = Event(self_id="10002")
        self.assertEqual((await self.state(other))["panels"], [])
        self.assertNotEqual(self.service.identity(other)[0], self.service.identity(self.event)[0])

    async def test_message_id_deduplicates_parallel_turns_and_capture_per_bot(self):
        self.event.message_obj = SimpleNamespace(message_id="platform-message-1")
        duplicates = [Event() for _ in range(4)]
        for event in duplicates:
            event.message_obj = SimpleNamespace(message_id="platform-message-1")
        await asyncio.gather(*(self.service.request_context(event, None) for event in duplicates))
        await asyncio.gather(*(self.record(event=event) for event in duplicates))
        self.assertEqual((await self.state())["turn"], 1)
        self.assertEqual(len((await self.state())["panels"]), 1)
        self.service.media.collect.assert_awaited_once()
        other = Event(self_id="10002")
        other.message_obj = SimpleNamespace(message_id="platform-message-1")
        await self.service.request_context(other, None)
        await self.record(event=other)
        self.assertEqual((await self.state(other))["turn"], 1)
        self.assertEqual(len((await self.state(other))["panels"]), 1)

    async def test_message_receipts_survive_restart_and_completed_batch_reset(self):
        self.event.message_obj = SimpleNamespace(message_id="lasting-message")
        await self.service.request_context(self.event, None)
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(len((await self.state())["history"]), 1)
        old = self.service
        await old.close()
        self.service = DiaryService(self.context, old.config, Path(self.temp.name))
        await self.service.initialize()
        await self.service.request_context(self.event, None)
        self.assertIn("重复事件", await self.record())
        self.assertEqual((await self.state())["turn"], 1)
        self.assertEqual((await self.state())["panels"], [])
        self.assertEqual(len((await self.state())["history"]), 1)

    async def test_rejected_capture_does_not_consume_message_receipt(self):
        await self.record()
        self.service.config["capture"]["min_interval_seconds"] = 60
        event = Event()
        event.message_obj = SimpleNamespace(message_id="initially-cooled")
        self.assertIn("最小记录间隔", await self.record(event=event))
        key, state = await self.service._state(event)
        state["last_record"] -= 61
        await self.service.store.save(key, state)
        self.assertEqual(await self.record(event=event), "已记录")
        self.assertEqual(len((await self.state())["panels"]), 2)

    async def test_control_markers_rejected_and_legacy_status_json_stays_valid(self):
        await self.record("画面[[MIO_DIARY]]隐藏内容[[/MIO_DIARY]]")
        self.assertEqual((await self.state())["panels"], [])
        self.assertIn("不能包含", (await self.state())["pending_feedback"][-1])
        await self.record()
        key, state = await self.service._state(self.event)
        state["panels"][0]["title"] = "旧标题[[MIO_DIARY]]隐藏内容[[/MIO_DIARY]]"
        state["members"]["123"] = "昵称[[MIO_DIARY]]隐藏内容[[/MIO_DIARY]]"
        await self.service.store.save(key, state)
        status = await self.service.status(self.event, preview=True)
        history = await self.service.history(self.event)
        self.assertEqual(json.loads(status)["panels"][0]["title"], "旧标题")
        self.assertEqual(json.loads(history)["members"]["123"], "昵称")
        self.assertNotIn("[[MIO_DIARY]]", status + history)

    async def test_malformed_reference_is_feedback_and_whitespace_reference_binds(self):
        await self.record()
        for prompt in ("refer_image(99 extra)", "refer_image(panel_unknown)", "refer_image((1))"):
            await self.record(prompt)
            self.assertEqual(len((await self.state())["panels"]), 1)
            self.assertIn("引用函数格式", (await self.state())["pending_feedback"][-1])
        await self.record("refer_image ( 1 ) 青年抬头")
        self.assertEqual((await self.state())["panels"][1]["refs"]["ref_panels"], [1])
        await self.service.generate(self.event)
        await self.finish_task()
        prompt = list(self.client.panels.values())[1]["overrides"]["raw_prompt"]
        self.assertNotIn("refer_image", prompt)
        self.assertIn("图1", prompt)

    async def test_generated_series_speaker_map_preserves_existing_bible(self):
        await self.record()
        await self.service.capture(
            self.event,
            {"prompt": "驾驶员微笑", "dialogues": [{"speaker": "司机", "text": "请上车。"}]},
        )
        await self.service.generate(self.event)
        await self.finish_task()
        characters = self.client.bible["characters"]
        self.assertEqual(characters[0], {"id": "existing", "name": "司机", "age": 38})
        self.assertEqual(len(characters), 2)
        bodies = list(self.client.panels.values())
        self.assertEqual(bodies[1]["dialogues"][0]["speaker_id"], "existing")
        speaker = next(c for c in characters if c["name"] == "青年")
        self.assertEqual(bodies[0]["dialogues"][0]["speaker_id"], speaker["id"])

    async def test_saved_template_keeps_visible_speaker_without_mutating_workshop_bible(self):
        self.service.config["capture"]["save_as_storyboard_template"] = True
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        templates = [
            body
            for method, path, body in self.client.calls
            if method == "PATCH" and path.startswith("/workshop/storyboards/")
        ]
        self.assertEqual(len(templates), 1)
        self.assertEqual(templates[0]["panels"][0]["dialogues"][0]["text"], "青年：车快来了。")
        self.assertNotIn("speaker_id", templates[0]["panels"][0]["dialogues"][0])
        self.assertFalse(any(path.endswith("/strip/layout") for _, path, _ in self.client.calls))

    async def test_whitelist_and_default_permissions_apply_to_auto_and_realtime(self):
        user = Event()
        user.role = "member"
        self.service.config["capture"]["auto_generate_threshold"] = 1
        self.service.config["capture"]["generation_mode"] = "realtime"
        await self.record(event=user)
        self.assertEqual(self.client.render_count, 0)
        self.assertFalse((await self.state())["panels"][0]["render_requested"])
        self.assertIn("没有生成权限", await self.service.generate(user))
        self.assertFalse(await self.service.tool_allowed(user, write=True))
        self.service.config["permissions"]["session_whitelist"] = ["unrelated"]
        self.assertFalse(await self.service.capture_enabled(self.event))

    async def test_onebot_raw_group_roles_require_matching_trusted_event_identity(self):
        event = Event()
        event.role = "member"
        event.get_group_id = lambda: "42"
        for role in ("owner", "admin", "member"):
            event.message_obj = SimpleNamespace(
                sender=SimpleNamespace(user_id="20001", nickname="群友"),
                raw_message={
                    "message_type": "group",
                    "self_id": 10001,
                    "group_id": 42,
                    "sender": {"user_id": 20001, "role": role},
                },
            )
            with self.subTest(role=role):
                self.assertEqual(self.service._generation_allowed(event), role != "member")
        event.message_obj.raw_message["sender"]["role"] = "owner"
        for field, value in (("self_id", 999), ("group_id", 999), ("message_type", "private")):
            old = event.message_obj.raw_message[field]
            event.message_obj.raw_message[field] = value
            self.assertFalse(self.service._admin(event))
            event.message_obj.raw_message[field] = old
        event.message_obj.raw_message["sender"]["user_id"] = 999
        self.assertFalse(self.service._admin(event))
        event.message_obj.raw_message["sender"]["user_id"] = 20001
        event.get_platform_name = lambda: "telegram"
        self.assertFalse(self.service._admin(event))
        event.role = "admin"
        self.assertTrue(self.service._admin(event))

    async def test_batch_dag_mapping_and_both_deliveries(self):
        await self.record()
        self.service.media.collect.return_value = [{"asset_id": "avatar", "label": "QQ头像"}]
        await self.record("refer_image(1) 的青年转头", {"ref_panels": [1]})
        original = (await self.state())["panels"]
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(self.client.render_count, 1)
        bodies = list(self.client.panels.values())
        self.assertEqual(
            bodies[1]["references"], [{"panel_id": original[0]["id"]}, {"asset_id": "avatar"}]
        )
        self.assertIn("图1", bodies[1]["overrides"]["raw_prompt"])
        self.assertIn("图2=QQ头像", bodies[1]["overrides"]["raw_prompt"])
        self.assertEqual((await self.state())["panels"], [])
        self.assertEqual([h["id"] for h in (await self.state())["history"]], ["h_01", "h_02"])
        self.service.delivery.send_html.assert_awaited_once()
        self.service.delivery.send_frames.assert_awaited_once()

    async def test_realtime_waits_for_previous_and_failure_feedback(self):
        self.service.config["capture"]["generation_mode"] = "realtime"
        self.client.job_state = "failed"
        await self.record()
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "failed")
        self.assertIn("node failed", (await self.state())["pending_feedback"][-1])
        self.assertIn("失败幕", await self.service.generate(self.event))
        self.client.job_state = "completed"
        await self.service.edit(self.event, 1, prompt="青年在晴天等车", retry=True)
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "completed")
        await self.record("refer_image(1) 青年上车")
        await self.finish_task()
        self.assertEqual(self.client.render_count, 3)
        self.assertEqual((await self.state())["panels"][1]["status"], "completed")

    async def test_lost_submission_response_reuses_frozen_idempotency_key(self):
        self.client.lost_render_response = True
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        frozen = copy.deepcopy((await self.state())["job"]["body"])
        self.assertIsNone((await self.state())["job"]["id"])
        await self.service.initialize()
        await self.finish_task()
        self.assertEqual(self.client.render_count, 1)
        submitted = [b for m, p, b in self.client.calls if p.endswith("/render")]
        self.assertEqual(submitted, [frozen, frozen])

    async def test_rejected_assembly_retries_original_concurrency_before_render(self):
        self.service.config["mio"]["concurrency"] = 5
        original = self.client.request
        attempts = []

        async def request(method, path, body=None, params=None):
            if method == "POST" and path == "/workshop/assemble":
                attempts.append(copy.deepcopy(body))
                if len(attempts) == 1:
                    raise ClientError("permission denied", status=403)
            return await original(method, path, body, params)

        self.client.request = request
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(self.client.render_count, 0)
        self.assertIsNone(self.client.concurrency)
        self.assertTrue((await self.state())["finalize"])
        self.service.config["mio"]["concurrency"] = 2
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(attempts, [attempts[0], attempts[0]])
        self.assertEqual(attempts[0]["concurrency"], 5)
        self.assertEqual(self.client.concurrency, 5)
        self.assertEqual(self.client.render_count, 1)

    async def test_lost_assembly_ack_reload_replays_frozen_concurrency(self):
        self.service.config["mio"]["concurrency"] = 5
        original = self.client.request
        lost = True

        async def request(method, path, body=None, params=None):
            nonlocal lost
            result = await original(method, path, body, params)
            if method == "POST" and path == "/workshop/assemble" and lost:
                lost = False
                raise ClientError("lost assembly acknowledgement", uncertain=True)
            return result

        self.client.request = request
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        state = await self.state()
        frozen = copy.deepcopy(state["assembly_body"])
        self.assertNotIn("episode_id", state)
        self.assertTrue(state["finalize"])
        self.assertEqual(self.client.render_count, 0)
        await self.reload_service(concurrency=2)
        await self.service.initialize()
        await self.finish_task()
        attempts = [b for m, p, b in self.client.calls if p == "/workshop/assemble"]
        self.assertEqual(attempts, [frozen, frozen])
        self.assertEqual(frozen["concurrency"], 5)
        self.assertEqual(len(self.client.assemblies), 1)
        self.assertEqual(self.client.concurrency, 5)
        self.assertEqual(self.client.render_count, 1)

    async def test_cancelled_assembly_recovers_atomic_configuration_after_reload(self):
        self.service.config["mio"]["concurrency"] = 5
        original = self.client.request
        accepted = asyncio.Event()
        paused = True

        async def request(method, path, body=None, params=None):
            nonlocal paused
            result = await original(method, path, body, params)
            if method == "POST" and path == "/workshop/assemble" and paused:
                paused = False
                accepted.set()
                await asyncio.Event().wait()
            return result

        self.client.request = request
        await self.record()
        await self.service.generate(self.event)
        await asyncio.wait_for(accepted.wait(), timeout=2)
        key = self.service.identity(self.event)[0]
        task = self.service.tasks[key]
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        state = await self.state()
        self.assertEqual(state["phase"], "assembling")
        self.assertEqual(self.client.render_count, 0)
        await self.reload_service(concurrency=2)
        await self.service.initialize()
        await self.finish_task()
        attempts = [b for m, p, b in self.client.calls if p == "/workshop/assemble"]
        self.assertEqual(attempts, [attempts[0], attempts[0]])
        self.assertEqual(attempts[0]["concurrency"], 5)
        self.assertEqual(self.client.concurrency, 5)
        self.assertEqual(self.client.render_count, 1)

    async def test_realtime_append_preserves_mio_manual_concurrency(self):
        self.service.config["capture"]["generation_mode"] = "realtime"
        self.service.config["mio"]["concurrency"] = 5
        await self.record()
        await self.finish_task()
        self.assertEqual(self.client.concurrency, 5)
        self.client.concurrency = 3
        self.service.config["mio"]["concurrency"] = 2
        await self.record("青年终于等到车")
        await self.finish_task()
        self.assertEqual(self.client.concurrency, 3)
        self.assertEqual(self.client.render_count, 2)
        self.assertEqual(len(self.client.assemblies), 1)
        patches = [
            b
            for m, p, b in self.client.calls
            if m == "PATCH" and p.startswith("/series/") and "concurrency" in b
        ]
        self.assertEqual(patches, [])

    async def test_uncertain_never_automatically_resubmits(self):
        self.client.job_state = "blocked"
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "uncertain")
        self.assertIn("不确定任务", await self.service.generate(self.event))
        self.assertIn("不确定", await self.service.edit(self.event, 1, prompt="新画面", retry=True))
        await self.service.initialize()
        self.assertEqual(self.client.render_count, 1)
        self.client.job_state = "completed"
        await self.service.status(self.event)
        self.assertEqual((await self.state())["panels"][0]["status"], "completed")
        self.assertEqual(self.client.render_count, 1)

    async def test_saved_result_is_synced_without_replacing_an_edited_sibling(self):
        original = self.client.request
        pending = True

        async def request(method, path, body=None, params=None):
            result = await original(method, path, body, params)
            if path == "/jobs/job_1":
                result["state"] = "failed"
                first, other = result["items"]
                if pending:
                    first.update(state="failed", idx=0, error={"message": "private text"})
                    result["items"].append({**first, "idx": 1, "save_status": "ready"})
                other.update(state="failed", error={"message": "invalid input"})
            return result

        self.client.request = request
        await self.record()
        await self.record("车站")
        await self.service.generate(self.event)
        await self.finish_task()
        panel = (await self.state())["panels"][0]
        self.assertEqual(panel["status"], "save_pending")
        self.assertIsNone(panel["asset_id"])
        self.assertIn("/jobs?job=job_1&item=1", panel["error"])
        self.assertNotIn("private text", panel["error"])
        self.assertIn("重新保存", await self.service.generate(self.event, ai=True))
        self.assertIn(
            "重新保存", await self.service.edit(self.event, 1, prompt="新画面", retry=True)
        )
        await self.service.edit(self.event, 2, prompt="新车站")
        pending = False
        self.client.calls.clear()
        progress = json.loads(await self.service.status(self.event))
        first, other = progress["panels"]
        self.assertEqual(first["status"], "completed")
        self.assertTrue(first["asset_id"])
        self.assertEqual(other["status"], "draft")
        self.assertEqual(self.client.render_count, 1)
        self.assertTrue(all(m == "GET" for m, *_ in self.client.calls))

    async def test_realtime_reviews_survive_new_jobs_restart_and_transient_errors(self):
        self.service.config["capture"]["generation_mode"] = "realtime"
        original = self.client.request
        step = "pending"

        async def request(method, path, body=None, params=None):
            result = await original(method, path, body, params)
            if path == "/jobs/job_1" and step == "pending":
                result["state"] = "failed"
                result["items"][0].update(idx=0, state="failed", save_status="unavailable")
            if path == "/jobs/job_2" and step == "pending":
                result["state"] = "canceled"
                result["items"][0].update(idx=0, state="canceled", sent=True)
            if path == "/episodes/episode_test" and step == "offline":
                raise ClientError("lost read")
            if path == "/episodes/episode_test" and step == "no_pick":
                result["takes"] = []
            return result

        self.client.request = request
        for prompt in ("雨天", "车站", "车灯"):
            await self.record(prompt)
            await self.finish_task()
        await self.reload_service(2)
        await self.service.initialize()
        first, second, third = (await self.state())["panels"]
        self.assertIn("恢复原执行器", first["error"])
        self.assertIn("发出后取消", second["error"])
        self.assertIn("/jobs?job=job_2&item=0", second["error"])
        self.assertEqual(third["status"], "completed")
        self.assertIn("核对", await self.service.edit(self.event, 2, retry=True))
        self.client.calls.clear()
        step = "offline"
        status = json.loads(await self.service.status(self.event))
        self.assertEqual(
            [p["status"] for p in status["panels"]], ["save_pending", "uncertain", "completed"]
        )
        step = "no_pick"
        status = json.loads(await self.service.status(self.event))
        self.assertEqual(status["panels"][0]["status"], "awaiting_adoption")
        self.assertIn("采用画面", await self.service.edit(self.event, 1, retry=True))
        step = "saved"
        status = json.loads(await self.service.status(self.event))
        self.assertTrue(all(p["status"] == "completed" and p["asset_id"] for p in status["panels"]))
        self.assertTrue(all(m == "GET" and p != "/jobs/job_3" for m, p, _ in self.client.calls))
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(self.client.render_count, 3)
        self.service.delivery.send_frames.assert_awaited_once()

    async def test_daily_quota_preserves_drafts(self):
        self.service.config["permissions"]["daily_image_quota"] = 0
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(self.client.render_count, 0)
        self.assertEqual((await self.state())["panels"][0]["status"], "draft")
        self.assertIn("日出图配额", (await self.state())["pending_feedback"][-1])
        self.assertFalse((await self.state())["finalize"])

    async def test_static_render_rejection_can_be_fixed_without_unknown_retry(self):
        original = self.client.request

        async def reject(method, path, body=None, params=None):
            if path.endswith("/render"):
                raise ClientError("invalid graph", status=400)
            return await original(method, path, body, params)

        self.client.request = reject
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "failed")
        self.assertNotIn("job", (await self.state()))
        self.assertFalse((await self.state())["finalize"])
        self.client.request = original
        await self.service.edit(self.event, 1, prompt="修正描述", retry=True)
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "completed")

    async def test_paused_job_cannot_be_replaced_by_edit(self):
        self.client.job_state = "paused"
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual((await self.state())["panels"][0]["status"], "uncertain")
        self.assertIn("不确定", await self.service.edit(self.event, 1, prompt="new", retry=True))

    async def test_deleting_reference_source_rejected_and_numbers_remain_stable(self):
        await self.record()
        await self.record("refer_image(1)")
        self.assertIn("下游", await self.service.remove(self.event, 1))
        await self.service.remove(self.event, 2)
        await self.record()
        self.assertEqual([p["number"] for p in (await self.state())["panels"]], [1, 3])

    async def test_delivery_restart_requires_explicit_recovery_and_does_not_render(self):
        await self.record()
        self.service.delivery.send_frames.side_effect = RuntimeError("platform rejected")
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual((await self.state())["phase"], "uncertain")
        self.assertTrue((await self.state())["html_sent"])
        self.service.delivery.send_frames.side_effect = None
        await self.service.initialize()
        self.assertEqual(self.client.render_count, 1)
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(self.client.render_count, 1)
        self.service.delivery.send_html.assert_awaited_once()
        self.assertEqual(len((await self.state())["history"]), 1)

    async def test_uncertain_delivery_ai_feedback_uses_valid_manual_recovery_command(self):
        await self.record()
        self.service.delivery.send_frames.side_effect = RuntimeError("platform rejected")
        await self.service.generate(self.event)
        await self.finish_task()
        self.service.config["capture"]["allow_ai_trigger"] = True

        reply = await self.service.generate(self.event, ai=True)

        self.assertIn("/漫记 生成", reply)
        self.assertNotIn("/漫记 生成 恢复", reply)
        self.assertEqual((await self.state())["phase"], "uncertain")
        self.assertEqual(self.client.render_count, 1)

    async def test_explicit_delivery_mode_recovery_skips_failed_html_without_new_render(self):
        await self.record()
        self.service.delivery.send_html.side_effect = RuntimeError("file too large")
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual((await self.state())["phase"], "uncertain")
        self.assertTrue((await self.state())["finalize"])
        await self.service.generate(self.event, mode="forward")
        await self.finish_task()
        self.assertEqual(self.client.render_count, 1)
        self.service.delivery.send_html.assert_awaited_once()
        self.service.delivery.send_frames.assert_awaited_once()
        self.assertEqual(len((await self.state())["history"]), 1)

    async def test_progress_refresh_recovers_transient_poll_failure_without_resubmission(self):
        original = self.client.request
        fail_once = True

        async def request(method, path, body=None, params=None):
            nonlocal fail_once
            if method == "GET" and path.startswith("/jobs/") and fail_once:
                fail_once = False
                raise ClientError("temporary outage")
            return await original(method, path, body, params)

        self.client.request = request
        await self.record()
        await self.service.generate(self.event)
        await self.finish_task()
        job_id = (await self.state())["job"]["id"]
        self.assertEqual((await self.state())["panels"][0]["status"], "queued")
        self.client.job_state = "failed"
        progress = json.loads(await self.service.status(self.event))
        self.assertEqual(progress["panels"][0]["status"], "failed")
        self.assertIn("node failed", progress["panels"][0]["error"])
        self.assertEqual((await self.state())["last_job"]["id"], job_id)
        self.assertEqual(self.client.render_count, 1)
        self.assertTrue(
            any("node failed" in item for item in (await self.state())["pending_feedback"])
        )

    async def test_request_context_refreshes_existing_job_failure_feedback(self):
        await self.record()
        key, state = await self.service._state(self.event)
        state.update(episode_id="episode_test", series_id="series_test", phase="rendering")
        panel = state["panels"][0]
        self.client.panels[panel["id"]] = self.service._panel_body(panel, state)
        self.client.jobs["receipt"] = {"id": "job_existing", "body": {"panel_ids": [panel["id"]]}}
        state["job"] = {
            "id": "job_existing",
            "numbers": [1],
            "body": {"idempotency_key": "receipt"},
        }
        panel["status"] = "queued"
        await self.service.store.save(key, state)
        self.client.job_state = "failed"
        injected = await self.service.request_context(self.event, None)
        self.assertIn("node failed", injected)
        self.assertEqual(self.client.render_count, 0)

    async def test_lost_export_ack_reload_uses_exact_saved_template_and_key(self):
        await self.record()
        self.service.config["mio"]["default_html_template"] = "template-A"
        requests = []
        accepted = {}

        async def export_html(episode_id, template_id, idempotency_key):
            intent = (episode_id, template_id, idempotency_key)
            requests.append(intent)
            accepted.setdefault(idempotency_key, intent)
            self.assertEqual(accepted[idempotency_key], intent)
            if len(requests) == 1:
                raise ClientError("lost export acknowledgement", uncertain=True)
            return {"id": "export_durable"}

        self.service.delivery.export_html.side_effect = export_html
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertTrue((await self.state())["finalize"])
        self.assertEqual((await self.state())["export_intent"]["template_id"], "template-A")
        old = self.service
        await old.close()
        updated_config = copy.deepcopy(old.config)
        updated_config["mio"]["default_html_template"] = "template-B"
        self.service = DiaryService(self.context, updated_config, Path(self.temp.name))
        await self.service.client.close()
        await self.service.media.close()
        self.service.client = self.client
        self.service.media = SimpleNamespace(collect=AsyncMock(return_value=[]), close=AsyncMock())
        self.service.delivery = SimpleNamespace(
            export_html=AsyncMock(side_effect=export_html),
            download_export=AsyncMock(return_value=Path(self.temp.name) / "work.html"),
            send_html=AsyncMock(),
            send_frames=AsyncMock(),
        )
        await self.service.initialize()
        await self.finish_task()
        self.assertEqual(requests, [requests[0], requests[0]])
        self.assertEqual(len(accepted), 1)
        self.assertEqual(self.client.render_count, 1)
        self.assertEqual(len((await self.state())["history"]), 1)

    async def test_polish_validates_all_before_mutating(self):
        await self.record()
        await self.record("refer_image(1) 青年回头")
        self.service.config["capture"]["polish_before_render"] = True
        provider = SimpleNamespace(
            text_chat=AsyncMock(
                return_value=SimpleNamespace(
                    completion_text=json.dumps(
                        [
                            {"number": 1, "prompt": "阳光下的青年", "dialogues": []},
                            {"number": 2, "prompt": "refer_image(99)", "dialogues": []},
                        ]
                    )
                )
            )
        )
        self.context.get_using_provider_async = AsyncMock(return_value=provider)
        await self.service.generate(self.event)
        await self.finish_task()
        self.assertEqual(self.client.render_count, 0)
        self.assertEqual((await self.state())["panels"][0]["prompt"], "两位青年在雨中等车")


class StoreTests(unittest.TestCase):
    def test_message_receipt_and_capture_state_share_a_transaction(self):
        with tempfile.TemporaryDirectory() as directory:
            store = _Journal(Path(directory) / "state.sqlite3")
            store.save("session", {"panels": []})
            store.db.execute(
                "CREATE TRIGGER reject_receipt BEFORE INSERT ON message_receipts BEGIN SELECT RAISE(ABORT,'test failure'); END"
            )
            with self.assertRaises(sqlite3.IntegrityError):
                store.save("session", {"panels": [1]}, ("capture", "digest"))
            self.assertEqual(store.load("session"), {"panels": []})
            self.assertFalse(store.has_receipt("session", "capture", "digest"))
            store.close()

    def test_quota_reservation_idempotent_across_reopen(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "state.sqlite3"
            store = _Journal(path)
            self.assertTrue(store.reserve("run1", 2, 3))
            store.close()
            store = _Journal(path)
            self.assertTrue(store.reserve("run1", 2, 3))
            self.assertFalse(store.reserve("run2", 2, 3))
            store.close()

    def test_operator_boolean_string_cannot_open_permissions(self):
        with self.assertRaises(ValueError):
            configuration({"permissions": {"generation_admin_only": "false"}})


class AsyncStoreTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "journal.sqlite3"
        self.store = Store(self.path)

    async def asyncTearDown(self):
        await self.store.close()
        self.temp.cleanup()

    async def test_parallel_receipts_quota_and_independent_loads_survive_reopen(self):
        await asyncio.gather(
            *(
                self.store.save(f"session-{i}", {"panels": [i]}, ("capture", f"receipt-{i}"))
                for i in range(12)
            )
        )
        self.assertEqual(
            await asyncio.gather(*(self.store.reserve("same-render", 2, 3) for _ in range(8))),
            [True] * 8,
        )
        self.assertTrue(await self.store.reserve("last-image", 1, 3))
        self.assertFalse(await self.store.reserve("over-quota", 1, 3))
        await self.store.close()
        self.store = Store(self.path)
        self.assertEqual(len(await self.store.all()), 12)
        for i in range(12):
            state = await self.store.load(f"session-{i}")
            self.assertEqual(state, {"panels": [i]})
            state["panels"].append("local edit")
            self.assertEqual(await self.store.load(f"session-{i}"), {"panels": [i]})
            self.assertTrue(await self.store.has_receipt(f"session-{i}", "capture", f"receipt-{i}"))
        self.assertTrue(await self.store.reserve("same-render", 2, 3))
        self.assertFalse(await self.store.reserve("over-quota", 1, 3))

    async def test_close_drains_blocked_save_and_rejects_new_work(self):
        await self.store.save("session", {"panels": []})
        blocker = sqlite3.connect(self.path)
        blocker.execute("BEGIN IMMEDIATE")
        saving = asyncio.create_task(
            self.store.save("session", {"panels": [1]}, ("capture", "durable"))
        )
        closing = None
        try:
            await asyncio.sleep(0.03)
            self.assertFalse(saving.done())
            closing = asyncio.create_task(self.store.close())
            await asyncio.sleep(0.03)
            closing.cancel()
            await asyncio.sleep(0.02)
            self.assertFalse(closing.done())
            with self.assertRaisesRegex(RuntimeError, "closed"):
                await self.store.load("session")
        finally:
            blocker.rollback()
            blocker.close()
            await saving
            if closing is not None:
                with self.assertRaises(asyncio.CancelledError):
                    await closing
        await self.store.close()
        self.store = Store(self.path)
        self.assertEqual(await self.store.load("session"), {"panels": [1]})
        self.assertTrue(await self.store.has_receipt("session", "capture", "durable"))

    async def test_failed_write_propagates_and_worker_keeps_serving(self):
        await self.store.save("session", {"panels": []})
        with self.assertRaises(TypeError):
            await self.store.save("session", {"invalid": object()}, ("capture", "failed"))
        self.assertEqual(await self.store.load("session"), {"panels": []})
        self.assertFalse(await self.store.has_receipt("session", "capture", "failed"))
        await self.store.save("session", {"panels": [1]}, ("capture", "successful"))
        self.assertTrue(await self.store.has_receipt("session", "capture", "successful"))


if __name__ == "__main__":
    unittest.main()
