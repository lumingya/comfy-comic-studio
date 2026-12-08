"""AstrBot hooks and commands for background comic diary archiving."""

from __future__ import annotations

import copy
import re

from astrbot.api import AstrBotConfig, logger
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.message_components import Plain
from astrbot.api.provider import LLMResponse, ProviderRequest
from astrbot.api.star import Context, Star, StarTools, register

from .core.protocol import INSTRUCTIONS, clean_history, parse_blocks, strip_blocks
from .core.service import DiaryService
from .core.tools import build_tools


@register("astrbot_plugin_mio_diary", "Mio", "伴随对话的剧场漫画日记", "1.0.0")
class MioDiary(Star):
    def __init__(self, context: Context, config: AstrBotConfig):
        super().__init__(context)
        self.service = DiaryService(
            context, dict(config), StarTools.get_data_dir("astrbot_plugin_mio_diary")
        )
        self.context = context
        self.tools = build_tools(self.service)

    async def initialize(self):
        """Restore persisted work and register session-checked tools."""
        await self.service.initialize()
        self.context.add_llm_tools(*self.tools)

    async def terminate(self):
        """Stop background polling while preserving recoverable state."""
        await self.service.close()
        manager = self.context.get_llm_tool_manager()
        for tool in self.tools:
            if manager.get_func(tool.name) is tool:
                manager.remove_func(tool.name)

    @filter.on_llm_request(priority=90)
    async def on_llm_request(self, event: AstrMessageEvent, req: ProviderRequest):
        """Append archive instructions after preserving the active persona.

        Args:
            event: Trusted origin and bot identity for the current message.
            req: Mutable provider request with its existing persona prompt.
        """
        try:
            clean_history(req)
            event.set_extra("_mio_diary_capture", False)
            readable = await self.service.tool_allowed(event)
            writable = readable and await self.service.tool_allowed(event, write=True)
            if req.func_tool is not None:
                # Copy the container before filtering globally registered tools
                # for this request's session and user permissions.
                local_tools = copy.copy(req.func_tool)
                local_tools.tools = list(req.func_tool.tools)
                for tool in self.tools:
                    write = tool.name in {"diary_edit_panel", "diary_trigger_generate"}
                    if not readable or (write and not writable):
                        local_tools.remove_tool(tool.name)
                req.func_tool = local_tools
            if not await self.service.capture_enabled(event):
                return
            settings = self.context.get_config(event.unified_msg_origin).get(
                "provider_settings", {}
            )
            streaming = bool(settings.get("streaming_response", False))
            override = event.get_extra("enable_streaming", None)
            if override is not None:
                streaming = bool(override)
            streaming = streaming or event.get_extra("action_type", None) == "live"
            if streaming:
                # AstrBot resolves streaming before this hook; changing its event flag
                # here would not stop token delivery. Do not request control blocks.
                req.system_prompt = (req.system_prompt or "") + (
                    "\n\n漫记后台归档在本轮流式或语音实时回复中暂停。"
                    "保持自然对话，不输出任何后台归档块；需要伴随记录时请关闭流式回复后再聊天。"
                )
                return
            state = await self.service.request_context(event, req)
            if not state:
                return
            req.system_prompt = (req.system_prompt or "") + "\n\n" + INSTRUCTIONS + "\n" + state
            event.set_extra("_mio_diary_capture", True)
        except Exception:
            logger.warning("Mio diary request preparation failed")

    @filter.on_llm_response(priority=90)
    async def on_llm_response(self, event: AstrMessageEvent, resp: LLMResponse):
        """Strip archive blocks before display and persist each submission once.

        Args:
            event: Current trusted chat event.
            resp: Complete model response supplied by AstrBot.
        """
        reasoning = event.get_extra("_llm_reasoning_content", None)
        if isinstance(reasoning, str):
            event.set_extra("_llm_reasoning_content", strip_blocks(reasoning))
        if resp is None:
            return
        reasoning = getattr(resp, "reasoning_content", None)
        if isinstance(reasoning, str):
            resp.reasoning_content = strip_blocks(reasoning)
        text = resp.completion_text or ""
        visible, payloads, errors = parse_blocks(text)
        if visible != text:
            resp.completion_text = visible
        if not event.get_extra("_mio_diary_capture", False) or getattr(resp, "is_chunk", False):
            return
        try:
            await self._capture_blocks(event, payloads, errors)
        except Exception:
            logger.warning("Mio diary response archive failed")

    async def _capture_blocks(self, event, payloads: list[dict], errors: list[str]):
        """Submit the first valid block and report ignored records once per event."""
        seen = event.get_extra("_mio_diary_seen", set())
        if payloads:
            first = repr(payloads[0])
            if first not in seen:
                await self.service.capture(event, payloads[0])
            # Mark extras too: a decorating hook must not recapture an ignored
            # block if another plugin has removed the first one from its result.
            seen.update(repr(payload) for payload in payloads)
            event.set_extra("_mio_diary_seen", seen)
        if len(payloads) > 1:
            errors = [
                *errors,
                f"本次回复仅提交首条有效漫记记录，其余 {len(payloads) - 1} 条记录未入库；"
                "不要将多余记录计入幕数，每次回复最多附带 1 个后台归档块。",
            ]
        feedback_seen = event.get_extra("_mio_diary_feedback_seen", set())
        for error in errors:
            if error not in feedback_seen:
                await self.service.feedback(event, error)
                feedback_seen.add(error)
                event.set_extra("_mio_diary_feedback_seen", feedback_seen)

    @filter.on_decorating_result(priority=100)
    async def on_decorating_result(self, event: AstrMessageEvent):
        """Remove residual archive fragments from the outgoing plain components.

        Args:
            event: Event containing the final decorated result.
        """
        reasoning = event.get_extra("_llm_reasoning_content", None)
        if isinstance(reasoning, str):
            event.set_extra("_llm_reasoning_content", strip_blocks(reasoning))
        result = event.get_result()
        if not result or not result.chain:
            return
        # Components may split a delimiter. Combine plain text for extraction,
        # while retaining all image/file components from other plugins.
        text = "".join(comp.text for comp in result.chain if isinstance(comp, Plain))
        visible, payloads, errors = parse_blocks(text)
        if visible == text:
            return
        used = False
        chain = []
        for comp in result.chain:
            if isinstance(comp, Plain):
                if not used and visible:
                    chain.append(Plain(visible))
                used = True
            else:
                chain.append(comp)
        result.chain = chain
        if event.get_extra("_mio_diary_capture", False):
            try:
                await self._capture_blocks(event, payloads, errors)
            except Exception:
                logger.warning("Mio diary decorated archive failed")

    @filter.command("漫记", alias={"diary"})
    async def diary(self, event: AstrMessageEvent):
        """Handle diary commands without truncating the new description.

        Args:
            event: Trusted event containing the original command text.
        """
        raw = event.get_message_str().strip()
        raw = re.sub(r"^[/!]*(?:漫记|diary)(?:\s+|$)", "", raw, count=1)
        parts = raw.split(maxsplit=1)
        action = parts[0] if parts else "状态"
        rest = parts[1].strip() if len(parts) > 1 else ""
        try:
            if action in {"状态", "列表", "status", "list"}:
                reply = await self.service.status(event)
            elif action in {"预览", "preview"}:
                reply = await self.service.status(event, preview=True)
            elif action in {"历史", "history"}:
                reply = await self.service.history(event)
            elif action in {"生成", "generate"}:
                if rest and rest not in {"html", "forward", "both"}:
                    raise ValueError("交付模式请选择 html、forward 或 both")
                reply = await self.service.generate(event, mode=rest or None)
            elif action in {"改", "edit"}:
                edit = rest.split(maxsplit=1)
                if len(edit) != 2 or not re.fullmatch(r"[0-9]+", edit[0], re.ASCII):
                    raise ValueError("用法：/漫记 改 幕号 新描述")
                reply = await self.service.edit(event, int(edit[0]), prompt=edit[1])
            elif action in {"删", "delete"}:
                if not re.fullmatch(r"[0-9]+", rest, re.ASCII):
                    raise ValueError("用法：/漫记 删 幕号")
                reply = await self.service.remove(event, int(rest))
            elif action in {"清空", "clear"}:
                reply = await self.service.remove(event)
            elif action in {"模式", "mode"}:
                if rest not in {"batch", "realtime"}:
                    raise ValueError("用法：/漫记 模式 batch 或 realtime")
                reply = await self.service.set_mode(event, rest)
            elif action in {"开关", "switch"}:
                if rest not in {"on", "off"}:
                    raise ValueError("用法：/漫记 开关 on 或 off")
                reply = await self.service.set_enabled(event, rest == "on")
            else:
                reply = "漫记：状态、预览、改 幕号 描述、删 幕号、清空、生成 [html|forward|both]、模式 batch|realtime、历史、开关 on|off"
        except ValueError as exc:
            reply = str(exc)
        except Exception:
            logger.warning("Mio diary command failed")
            reply = "漫记操作失败，请查询状态并检查 Mio 服务连接。"
        yield event.plain_result(str(reply))
