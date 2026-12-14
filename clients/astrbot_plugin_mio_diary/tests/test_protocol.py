"""Offline protocol regressions; no AstrBot runtime or remote service is used."""

from __future__ import annotations

import importlib.util
import json
import sys
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

_PATH = Path(__file__).parents[1] / "core" / "protocol.py"
_SPEC = importlib.util.spec_from_file_location("diary_protocol", _PATH)
protocol = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(protocol)


class ProtocolTests(unittest.TestCase):
    def block(self, value):
        return protocol.START + json.dumps(value, ensure_ascii=False) + protocol.END

    def test_preserves_persona_markup(self):
        body = "提示词是：月下的小鹿。<Tag>保留防线</Tag>\n【立绘】其他插件【/立绘】\n【选项】等你【属性面板】亲密度3"
        visible, payloads, errors = protocol.parse_blocks(
            body + self.block({"prompt": "银发少女递出鱼干", "title": "夜宵"})
        )
        self.assertEqual(visible, body)
        self.assertEqual(payloads[0]["prompt"], "银发少女递出鱼干")
        self.assertFalse(errors)

    def test_prompt_length_unlimited_and_references_deduplicated(self):
        prompt = "描写空间与人物。" * 20000 + "refer_image(2) refer_image(1) refer_image(2)"
        payload = protocol.normalize_payload({"prompt": prompt, "refs": {"ref_panels": ["1", 1]}})
        self.assertEqual(payload["prompt"], prompt)
        self.assertEqual(payload["refs"]["ref_panels"], [1, 2])

    def test_fenced_json_and_mild_type_drift(self):
        raw = {
            "worthy": "true",
            "prompt": "少女与青年看向窗外",
            "refs": {"referer_qqs": [12345]},
        }
        visible, payloads, errors = protocol.parse_blocks(
            "还在下雨呢。" + protocol.START + "```json\n" + json.dumps(raw) + "\n```" + protocol.END
        )
        self.assertEqual(visible, "还在下雨呢。")
        self.assertEqual(payloads[0]["refs"]["referer_qqs"], ["12345"])
        self.assertFalse(errors)

    def test_truncated_json_is_hidden_with_feedback(self):
        visible, payloads, errors = protocol.parse_blocks(
            "别担心。" + protocol.START + '{"prompt":"半'
        )
        self.assertEqual(visible, "别担心。")
        self.assertFalse(payloads)
        self.assertIn("截断", errors[0])
        for length in range(2, len(protocol.START)):
            self.assertEqual(protocol.strip_blocks("看这里" + protocol.START[:length]), "看这里")

    def test_malformed_complete_json_does_not_break_reply(self):
        visible, payloads, errors = protocol.parse_blocks(
            "可读正文" + protocol.START + "{invalid json}" + protocol.END
        )
        self.assertEqual(visible, "可读正文")
        self.assertEqual(payloads, [])
        self.assertEqual(len(errors), 1)

    def test_malformed_block_preserves_visible_middle_and_next_valid_record(self):
        for malformed in ("not-json", "{invalid json}", "{'prompt':'bad'}"):
            text = (
                "Before."
                + protocol.START
                + malformed
                + protocol.END
                + "VISIBLE_MIDDLE.<Tag>保留</Tag>【选项】继续"
                + self.block({"prompt": "neutral"})
                + "After."
            )
            with self.subTest(malformed=malformed):
                visible, payloads, errors = protocol.parse_blocks(text)
                self.assertEqual(visible, "Before.VISIBLE_MIDDLE.<Tag>保留</Tag>【选项】继续After.")
                self.assertEqual(protocol.strip_blocks(text), visible)
                self.assertEqual([value["prompt"] for value in payloads], ["neutral"])
                self.assertEqual(len(errors), 1)

    def test_multiple_malformed_blocks_have_independent_balanced_boundaries(self):
        malformed = (
            "not-json",
            "{'prompt':'bad " + protocol.END + " private tail'}",
            "bad " + protocol.START + "nested" + protocol.END + "private tail",
            '```json\n{"prompt": null}\n```',
        )
        text = "Before."
        for number, body in enumerate(malformed):
            text += protocol.START + body + protocol.END + f"<Tag>visible{number}</Tag>"
        text += self.block({"prompt": "neutral"}) + "After."
        visible, payloads, errors = protocol.parse_blocks(text)
        self.assertEqual(
            visible,
            "Before." + "".join(f"<Tag>visible{i}</Tag>" for i in range(len(malformed))) + "After.",
        )
        self.assertEqual(protocol.strip_blocks(text), visible)
        self.assertEqual([value["prompt"] for value in payloads], ["neutral"])
        self.assertEqual(len(errors), len(malformed))

    def test_broken_inner_quotes_hide_tail_and_preserve_next_record(self):
        malformed = (
            '{"prompt":"bad "Oops ' + protocol.END + ' PRIVATE_TAIL"}',
            "{'prompt':'don't " + protocol.END + " PRIVATE_TAIL'}",
        )
        for body in malformed:
            for suffix in (
                "After.",
                "<Tag>VISIBLE_MIDDLE</Tag>" + self.block({"prompt": "neutral"}) + "After.",
            ):
                text = "Before." + protocol.START + body + protocol.END + suffix
                with self.subTest(body=body, suffix=suffix):
                    visible, payloads, errors = protocol.parse_blocks(text)
                    self.assertEqual(
                        visible,
                        "Before." + protocol.strip_blocks(suffix),
                    )
                    self.assertNotIn("PRIVATE_TAIL", visible)
                    self.assertEqual(protocol.strip_blocks(text), visible)
                    self.assertEqual(
                        [value["prompt"] for value in payloads],
                        ["neutral"] if protocol.START in suffix else [],
                    )
                    self.assertEqual(len(errors), 1)

    def test_whitespace_reference_and_unsupported_function_rejected(self):
        self.assertEqual(
            protocol.normalize_payload({"prompt": "refer_image ( 1 )"})["refs"]["ref_panels"], [1]
        )
        for prompt in (
            "refer_image(99 extra)",
            "refer_image(panel_123)",
            "refer_image((1))",
            "refer_image(1",
            "refer_image()",
        ):
            with self.subTest(prompt=prompt), self.assertRaises(ValueError):
                protocol.normalize_payload({"prompt": prompt})

    def test_closer_inside_json_string_never_exposes_private_tail(self):
        for field in ("prompt", "text", "speaker", "title"):
            for marker in (protocol.END, protocol.START + "nested" + protocol.END):
                raw = {
                    "prompt": "safe",
                    "title": "InternalTitle",
                    "dialogues": [{"speaker": "鹿", "text": "晚安"}],
                }
                if field in {"speaker", "text"}:
                    raw["dialogues"][0][field] += marker + " private internal tail"
                else:
                    raw[field] += marker + " private internal tail"
                text = "Visible." + self.block(raw) + "<Tag>外部正文</Tag>【选项】继续"
                with self.subTest(field=field, marker=marker):
                    visible, payloads, errors = protocol.parse_blocks(text)
                    self.assertEqual(visible, "Visible.<Tag>外部正文</Tag>【选项】继续")
                    self.assertEqual(protocol.strip_blocks(text), visible)
                    self.assertEqual(payloads, [])
                    self.assertTrue(errors)

    def test_string_escapes_json_fences_and_multiple_blocks_preserve_boundaries(self):
        value = {"prompt": '人物说出引号 " ，身旁路径 C:\\scene\\，结尾\\', "title": "夜色"}
        fenced = protocol.START + "```json\n" + json.dumps(value) + "\n```" + protocol.END
        text = (
            "前文<Tag>保留</Tag>"
            + fenced
            + "中间【属性面板】"
            + self.block({"prompt": "雨天"})
            + "结尾"
        )
        visible, payloads, errors = protocol.parse_blocks(text)
        self.assertEqual(visible, "前文<Tag>保留</Tag>中间【属性面板】结尾")
        self.assertEqual(payloads[0]["prompt"], value["prompt"])
        self.assertEqual(len(payloads), 2)
        self.assertFalse(errors)

    def test_malformed_nested_and_partial_blocks_fail_closed(self):
        samples = (
            protocol.START + "{'prompt':'bad " + protocol.END + " private tail'}" + protocol.END,
            protocol.START + '{"prompt": "quote never closes ' + protocol.END + "private tail",
            protocol.START
            + "bad "
            + protocol.START
            + "nested"
            + protocol.END
            + "private tail"
            + protocol.END,
        )
        for raw in samples:
            with self.subTest(raw=raw):
                visible, payloads, errors = protocol.parse_blocks("Visible." + raw)
                self.assertEqual(visible, "Visible.")
                self.assertFalse(payloads)
                self.assertTrue(errors)
        for delimiter in (protocol.START, protocol.END):
            for size in range(2, len(delimiter)):
                self.assertEqual(protocol.strip_blocks("Visible." + delimiter[:size]), "Visible.")

    def test_history_uses_same_string_aware_protocol_boundary(self):
        raw = self.block(
            {"prompt": "safe " + protocol.END + " private tail", "title": "InternalTitle"}
        )
        req = SimpleNamespace(
            contexts=[{"role": "assistant", "content": "Visible." + raw}],
            conversation=SimpleNamespace(
                history=json.dumps([{"role": "assistant", "content": raw}])
            ),
        )
        protocol.clean_history(req)
        self.assertEqual(req.contexts[0]["content"], "Visible.")
        self.assertEqual(json.loads(req.conversation.history)[0]["content"], "")

    def test_multipart_history_strips_split_delimiters_without_touching_user_or_images(self):
        image = {"type": "image_url", "image_url": {"url": "https://example.invalid/trusted.png"}}
        for cut in (7, 22, 45):
            raw = (
                "Visible.<Tag>保留</Tag>"
                + self.block({"prompt": "PRIVATE_ARCHIVE"})
                + "【选项】继续"
            )
            parts = [
                {"type": "text", "text": raw[:cut]},
                image,
                {"type": "text", "text": raw[cut:]},
            ]
            history = [{"role": "assistant", "content": parts}, {"role": "user", "content": parts}]
            req = SimpleNamespace(
                contexts=history, conversation=SimpleNamespace(history=json.dumps(history))
            )
            protocol.clean_history(req)
            for cleaned in (req.contexts, json.loads(req.conversation.history)):
                with self.subTest(cut=cut, history=cleaned):
                    text = "".join(part.get("text", "") for part in cleaned[0]["content"])
                    self.assertEqual(text, "Visible.<Tag>保留</Tag>【选项】继续")
                    self.assertEqual(cleaned[0]["content"][1], image)
                    self.assertEqual(cleaned[1]["content"], parts)
                    self.assertNotIn("PRIVATE_ARCHIVE", text)

    def test_reference_sources_reject_untrusted_urls_and_unicode_digits(self):
        for refs in (
            {"url": "http://127.0.0.1/private"},
            {"message_image_sources": ["https://example.org/arbitrary.png"]},
            {"referer_qqs": ["１２３４５"]},
            {"ref_panels": [0]},
            {"ref_panels": [True]},
            {"ref_history_ids": ["../../h_01"]},
        ):
            with self.subTest(refs=refs), self.assertRaises(ValueError):
                protocol.normalize_payload({"prompt": "中性画面", "refs": refs})

    def test_authored_values_reject_nested_control_markers_only(self):
        marker = "[[MIO_DIARY]]隐藏内容[[/MIO_DIARY]]"
        for field in ("title", "prompt", "speaker", "text"):
            payload = {
                "prompt": "中性画面",
                "title": "夜色",
                "dialogues": [{"speaker": "小鹿", "text": "晚上好"}],
            }
            if field in {"speaker", "text"}:
                payload["dialogues"][0][field] += marker
            else:
                payload[field] += marker
            with self.subTest(field=field), self.assertRaises(ValueError):
                protocol.normalize_payload(payload)
        ordinary = "<Tag>其他人设防线</Tag>【选项】聊天正文"
        self.assertEqual(protocol.normalize_payload({"prompt": ordinary})["prompt"], ordinary)

    def test_false_worthy_and_dialogue_separation(self):
        self.assertFalse(protocol.normalize_payload({"worthy": False})["worthy"])
        normalized = protocol.normalize_payload(
            {
                "prompt": "青年举伞",
                "dialogues": [{"speaker": "青年", "text": "一起走吧", "kind": "speech"}],
            }
        )
        self.assertNotIn("一起走吧", normalized["prompt"])
        self.assertEqual(normalized["dialogues"][0]["text"], "一起走吧")

    def test_clean_history_is_role_and_boundary_scoped(self):
        block = self.block({"prompt": "小鹿奔跑"})
        req = SimpleNamespace(
            contexts=[
                {"role": "user", "content": "不要删用户引用 " + block},
                {
                    "role": "assistant",
                    "content": [
                        {"type": "text", "text": "<Tag>保留</Tag>" + block},
                        {"type": "image_url", "image_url": {"url": "data:test"}},
                    ],
                },
            ],
            conversation=SimpleNamespace(
                history=json.dumps(
                    [{"role": "assistant", "content": "【选项】继续" + block}],
                    ensure_ascii=False,
                )
            ),
        )
        before = req.contexts
        protocol.clean_history(req)
        self.assertIn(protocol.START, req.contexts[0]["content"])
        self.assertEqual(req.contexts[1]["content"][0]["text"], "<Tag>保留</Tag>")
        self.assertEqual(req.contexts[1]["content"][1], before[1]["content"][1])
        self.assertEqual(json.loads(req.conversation.history)[0]["content"], "【选项】继续")
        self.assertIn(protocol.START, before[1]["content"][0]["text"])

    def test_malformed_history_is_preserved(self):
        req = SimpleNamespace(contexts=None, conversation=SimpleNamespace(history="{bad"))
        protocol.clean_history(req)
        self.assertEqual(req.conversation.history, "{bad")


class HookAndToolTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.prefix = "_diary_hook_tests"
        package = types.ModuleType(cls.prefix)
        package.__path__ = [str(_PATH.parent.parent)]

        class FunctionTool:
            def __init__(self, **kwargs):
                self.__dict__.update(kwargs)

        class Plain:
            def __init__(self, text):
                self.text = text

        def decorator(*args, **kwargs):
            return lambda function: function

        modules = {
            cls.prefix: package,
            "astrbot": types.ModuleType("astrbot"),
            "astrbot.api": types.ModuleType("astrbot.api"),
            "astrbot.api.event": types.ModuleType("astrbot.api.event"),
            "astrbot.api.message_components": types.ModuleType("astrbot.api.message_components"),
            "astrbot.api.provider": types.ModuleType("astrbot.api.provider"),
            "astrbot.api.star": types.ModuleType("astrbot.api.star"),
            "astrbot.core.agent.tool": types.ModuleType("astrbot.core.agent.tool"),
            cls.prefix + ".core.service": types.ModuleType(cls.prefix + ".core.service"),
        }
        modules["astrbot.api"].AstrBotConfig = dict
        modules["astrbot.api"].logger = Mock()
        modules["astrbot.api.event"].AstrMessageEvent = object
        modules["astrbot.api.event"].filter = SimpleNamespace(
            on_llm_request=decorator,
            on_llm_response=decorator,
            on_decorating_result=decorator,
            command=decorator,
        )
        modules["astrbot.api.message_components"].Plain = Plain
        modules["astrbot.api.provider"].LLMResponse = object
        modules["astrbot.api.provider"].ProviderRequest = object
        modules["astrbot.api.star"].Star = object
        modules["astrbot.api.star"].Context = object
        modules["astrbot.api.star"].StarTools = object
        modules["astrbot.api.star"].register = decorator
        modules["astrbot.core.agent.tool"].FunctionTool = FunctionTool
        modules[cls.prefix + ".core.service"].DiaryService = object
        cls.modules_patch = patch.dict(sys.modules, modules)
        cls.modules_patch.start()
        cls.main = importlib.import_module(cls.prefix + ".main")
        cls.tool_module = importlib.import_module(cls.prefix + ".core.tools")
        cls.Plain = Plain

    @classmethod
    def tearDownClass(cls):
        cls.modules_patch.stop()
        for name in list(sys.modules):
            if name.startswith(cls.prefix):
                del sys.modules[name]

    async def asyncSetUp(self):
        self.service = SimpleNamespace(
            tool_allowed=AsyncMock(return_value=True),
            capture_enabled=AsyncMock(return_value=True),
            request_context=AsyncMock(return_value="真实幕数1；上一轮因冷却剩余20秒未入库"),
            capture=AsyncMock(return_value="已记录"),
            feedback=AsyncMock(),
            status=AsyncMock(return_value="draft #1"),
            history=AsyncMock(return_value="h_01"),
            edit=AsyncMock(return_value="已修稿"),
            generate=AsyncMock(return_value="已提交"),
        )
        self.tools = self.tool_module.build_tools(self.service)
        self.plugin = self.main.MioDiary.__new__(self.main.MioDiary)
        self.plugin.service = self.service
        self.plugin.tools = self.tools
        self.plugin.context = SimpleNamespace(
            get_config=Mock(return_value={"provider_settings": {}})
        )
        extras = {}
        self.event = SimpleNamespace(
            unified_msg_origin="bot-A:GroupMessage:1",
            get_extra=lambda key, default=None: extras.get(key, default),
            set_extra=lambda key, value: extras.__setitem__(key, value),
        )

    async def test_request_preserves_persona_and_injects_feedback(self):
        persona = "提示词是：<Tag>保留防线</Tag>【选项】继续"
        req = SimpleNamespace(contexts=[], conversation=None, system_prompt=persona, func_tool=None)
        await self.plugin.on_llm_request(self.event, req)
        self.assertTrue(req.system_prompt.startswith(persona))
        self.assertIn("冷却剩余20秒", req.system_prompt)
        self.assertIn(protocol.START, req.system_prompt)
        self.assertTrue(self.event.get_extra("_mio_diary_capture"))

    async def test_streaming_never_consumes_feedback_or_requests_blocks(self):
        self.plugin.context.get_config.return_value = {
            "provider_settings": {"streaming_response": True}
        }
        req = SimpleNamespace(contexts=[], conversation=None, system_prompt="小鹿", func_tool=None)
        await self.plugin.on_llm_request(self.event, req)
        self.assertNotIn(protocol.START, req.system_prompt)
        self.assertIn("关闭流式", req.system_prompt)
        self.service.request_context.assert_not_awaited()
        self.assertFalse(self.event.get_extra("_mio_diary_capture"))

    async def test_disabled_session_preserves_prompt(self):
        self.service.capture_enabled.return_value = False
        req = SimpleNamespace(
            contexts=[], conversation=None, system_prompt="云清浅", func_tool=None
        )
        await self.plugin.on_llm_request(self.event, req)
        self.assertEqual(req.system_prompt, "云清浅")
        self.service.request_context.assert_not_awaited()

    async def test_response_and_decoration_capture_once(self):
        raw = "晚安。" + protocol.START + '{"prompt":"少女倚窗看月亮"}' + protocol.END
        self.event.set_extra("_mio_diary_capture", True)
        response = SimpleNamespace(completion_text=raw, is_chunk=False)
        await self.plugin.on_llm_response(self.event, response)
        self.assertEqual(response.completion_text, "晚安。")
        result = SimpleNamespace(chain=[self.Plain(raw)])
        self.event.get_result = lambda: result
        await self.plugin.on_decorating_result(self.event)
        self.assertEqual(result.chain[0].text, "晚安。")
        self.service.capture.assert_awaited_once()

    async def test_multiple_records_submit_first_and_report_extras_once_across_hooks(self):
        self.event.set_extra("_mio_diary_capture", True)
        records = [
            protocol.START + json.dumps({"prompt": prompt}) + protocol.END
            for prompt in ("少女倚窗", "青年撑伞")
        ]
        raw = "正文。" + "".join(records)
        response = SimpleNamespace(completion_text=raw, is_chunk=False)
        await self.plugin.on_llm_response(self.event, response)
        self.assertEqual(response.completion_text, "正文。")
        self.assertEqual(self.service.capture.await_count, 1)
        self.assertEqual(self.service.capture.await_args.args[1]["prompt"], "少女倚窗")
        self.service.feedback.assert_awaited_once()
        self.assertIn("未入库", self.service.feedback.await_args.args[1])
        self.assertIn("幕数", self.service.feedback.await_args.args[1])

        # A decorator may see the original complete response, including split blocks.
        result = SimpleNamespace(chain=[self.Plain(raw[:20]), self.Plain(raw[20:])])
        self.event.get_result = lambda: result
        await self.plugin.on_decorating_result(self.event)
        self.assertEqual("".join(component.text for component in result.chain), "正文。")
        self.service.capture.assert_awaited_once()
        self.service.feedback.assert_awaited_once()

        result.chain = [self.Plain(records[1])]
        await self.plugin.on_decorating_result(self.event)
        self.assertEqual(result.chain, [])
        self.service.capture.assert_awaited_once()
        self.service.feedback.assert_awaited_once()

    async def test_decoration_uses_first_valid_record_and_rejects_extra_records(self):
        self.event.set_extra("_mio_diary_capture", True)
        invalid = protocol.START + '{"prompt":42}' + protocol.END
        records = [
            protocol.START + json.dumps({"prompt": prompt}) + protocol.END
            for prompt in ("少女倚窗", "青年撑伞")
        ]
        raw = "正文。" + invalid + "".join(records)
        result = SimpleNamespace(chain=[self.Plain(raw)])
        self.event.get_result = lambda: result
        await self.plugin.on_decorating_result(self.event)
        self.assertEqual(result.chain[0].text, "正文。")
        self.service.capture.assert_awaited_once()
        self.assertEqual(self.service.capture.await_args.args[1]["prompt"], "少女倚窗")
        feedback = [call.args[1] for call in self.service.feedback.await_args_list]
        self.assertEqual(len(feedback), 2)
        self.assertEqual(sum("其余 1 条记录未入库" in message for message in feedback), 1)

    def test_instructions_limit_each_response_to_one_archive_block(self):
        self.assertIn("每次回复最多附带 1 个", protocol.INSTRUCTIONS)
        self.assertIn("写进 prompt", protocol.INSTRUCTIONS)
        self.assertNotIn("不要让图像模型绘制台词", protocol.INSTRUCTIONS)

    async def test_malformed_record_reports_without_chat_failure(self):
        self.event.set_extra("_mio_diary_capture", True)
        response = SimpleNamespace(completion_text="你好" + protocol.START + "{bad" + protocol.END)
        await self.plugin.on_llm_response(self.event, response)
        self.assertEqual(response.completion_text, "你好")
        self.service.feedback.assert_awaited_once()

    async def test_response_and_split_components_hide_nested_json_delimiters(self):
        self.event.set_extra("_mio_diary_capture", True)
        raw = (
            "Visible."
            + protocol.START
            + json.dumps(
                {
                    "prompt": "safe " + protocol.END + " secret internal tail",
                    "title": "InternalTitle",
                }
            )
            + protocol.END
        )
        response = SimpleNamespace(completion_text=raw, is_chunk=False)
        await self.plugin.on_llm_response(self.event, response)
        self.assertEqual(response.completion_text, "Visible.")
        result = SimpleNamespace(chain=[self.Plain(raw[:26]), self.Plain(raw[26:])])
        self.event.get_result = lambda: result
        await self.plugin.on_decorating_result(self.event)
        self.assertEqual("".join(component.text for component in result.chain), "Visible.")
        self.service.capture.assert_not_awaited()

    async def test_reasoning_and_presaved_reasoning_clean_even_when_capture_disabled(self):
        private = (
            protocol.START
            + json.dumps(
                {"prompt": "safe " + protocol.END + " secret tail", "title": "InternalTitle"}
            )
            + protocol.END
        )
        self.event.set_extra("_mio_diary_capture", False)
        self.event.set_extra("_llm_reasoning_content", "普通推理" + private + "保留结论")
        response = SimpleNamespace(
            completion_text="正常答复", reasoning_content="普通推理" + private + "保留结论"
        )
        await self.plugin.on_llm_response(self.event, response)
        self.assertEqual(response.completion_text, "正常答复")
        self.assertEqual(response.reasoning_content, "普通推理保留结论")
        self.assertEqual(self.event.get_extra("_llm_reasoning_content"), "普通推理保留结论")
        self.event.set_extra("_llm_reasoning_content", "稍后插入的推理" + private)
        result = SimpleNamespace(chain=[self.Plain("没有归档块的正文")])
        self.event.get_result = lambda: result
        await self.plugin.on_decorating_result(self.event)
        self.assertEqual(self.event.get_extra("_llm_reasoning_content"), "稍后插入的推理")
        self.assertEqual(result.chain[0].text, "没有归档块的正文")
        self.service.capture.assert_not_awaited()

    async def test_tools_take_origin_only_from_run_context(self):
        wrapper = SimpleNamespace(context=SimpleNamespace(event=self.event))
        progress = next(t for t in self.tools if t.name == "diary_check_progress")
        self.assertEqual(await progress.call(wrapper), "draft #1")
        self.service.status.assert_awaited_once_with(self.event)
        result = await progress.call(wrapper, umo="another-group")
        self.assertIn("未知工具参数", result)
        self.assertEqual(self.service.status.await_count, 1)
        self.service.tool_allowed.return_value = False
        self.assertIn("无权", await progress.call(wrapper))

    async def test_edit_tool_does_not_accept_boolean_or_unsafe_refs(self):
        wrapper = SimpleNamespace(context=SimpleNamespace(event=self.event))
        edit = next(t for t in self.tools if t.name == "diary_edit_panel")
        self.assertIn("幕号", await edit.call(wrapper, number=True, prompt="画面"))
        self.assertIn("外部", await edit.call(wrapper, number=1, refs={"url": "http://localhost"}))
        self.service.edit.assert_not_awaited()
        await edit.call(wrapper, number=1, prompt="中性画面", retry=True)
        self.service.edit.assert_awaited_once_with(self.event, 1, prompt="中性画面", retry=True)

    async def test_permission_filter_does_not_mutate_global_toolset(self):
        class ToolSet:
            def __init__(self, tools):
                self.tools = list(tools)

            def remove_tool(self, name):
                self.tools = [t for t in self.tools if t.name != name]

        original = ToolSet(self.tools)
        self.service.tool_allowed.side_effect = lambda event, write=False: not write
        req = SimpleNamespace(contexts=[], conversation=None, system_prompt="", func_tool=original)
        await self.plugin.on_llm_request(self.event, req)
        self.assertEqual(len(original.tools), 4)
        self.assertEqual(
            {t.name for t in req.func_tool.tools},
            {"diary_check_progress", "diary_list_history"},
        )


if __name__ == "__main__":
    unittest.main()
