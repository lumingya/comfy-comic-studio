"""Session-scoped AstrBot FunctionTools for the diary service."""

from __future__ import annotations

import json
from typing import Any

from astrbot.core.agent.tool import FunctionTool

from .protocol import normalize_payload

_DESCRIPTIONS = {
    "diary_check_progress": "查询当前会话真实分幕状态、失败原因、已完成 asset_id。",
    "diary_edit_panel": "修正当前会话指定分幕。待保存、待采用、结果未确认或发出后取消的幕须先在 Mio 处理，再查询进度同步。",
    "diary_list_history": "查询当前会话近期作品、可引用历史短 ID 与群友昵称 QQ 映射。",
    "diary_trigger_generate": "将当前会话已入库草稿生成并交付成片，受权限、幕数、冷却和配额保护。",
}


class DiaryTool(FunctionTool):
    """Route a tool to the event in the trusted AstrBot run context."""

    def __init__(self, service: Any, name: str):
        properties = {}
        required = []
        if name == "diary_edit_panel":
            properties = {
                "number": {"type": "integer", "minimum": 1},
                "prompt": {"type": "string", "minLength": 1},
                "dialogues": {"type": "array", "items": {"type": "object"}},
                "refs": {"type": "object"},
                "retry": {"type": "boolean", "default": False},
            }
            required = ["number"]
        elif name == "diary_trigger_generate":
            properties = {"mode": {"type": "string", "enum": ["html", "forward", "both"]}}
        super().__init__(
            name=name,
            description=_DESCRIPTIONS[name],
            parameters={
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": False,
            },
        )
        self.service = service

    async def call(self, context: Any, **kwargs) -> str:
        """Validate arguments and call the service for this run's event.

        Args:
            context: Trusted AstrBot ContextWrapper with AstrAgentContext.event.
            **kwargs: Model-supplied tool arguments.

        Returns:
            A safe JSON or text status with no cross-session capability.
        """
        event = getattr(getattr(context, "context", None), "event", None)
        write = self.name in {"diary_edit_panel", "diary_trigger_generate"}
        if event is None or not await self.service.tool_allowed(event, write=write):
            return json.dumps({"error": "当前会话或用户无权使用漫记工具"}, ensure_ascii=False)
        try:
            if set(kwargs) - set(self.parameters["properties"]):
                raise ValueError("包含未知工具参数")
            if self.name == "diary_check_progress":
                result = await self.service.status(event)
            elif self.name == "diary_list_history":
                result = await self.service.history(event)
            elif self.name == "diary_trigger_generate":
                mode = kwargs.get("mode")
                if mode is not None and mode not in {"html", "forward", "both"}:
                    raise ValueError("交付模式无效")
                result = await self.service.generate(event, mode=mode, ai=True)
            else:
                number = kwargs.get("number")
                if isinstance(number, bool) or not isinstance(number, int) or number < 1:
                    raise ValueError("幕号必须为从1开始的整数")
                retry = kwargs.get("retry", False)
                if not isinstance(retry, bool):
                    raise ValueError("retry 必须为布尔值")
                if not retry and not any(k in kwargs for k in ("prompt", "dialogues", "refs")):
                    raise ValueError("请提供画面、台词、参考图修改或明确重试")
                payload = normalize_payload(
                    {
                        "prompt": kwargs.get("prompt", "校验用画面"),
                        "dialogues": kwargs.get("dialogues", []),
                        "refs": kwargs.get("refs", {}),
                    }
                )
                edits = {
                    key: payload[key] for key in ("prompt", "dialogues", "refs") if key in kwargs
                }
                result = await self.service.edit(event, number, retry=retry, **edits)
            return result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
        except ValueError as exc:
            return json.dumps({"error": str(exc)}, ensure_ascii=False)
        except Exception:
            # Transport exceptions can contain authorization headers or remote payloads.
            return json.dumps(
                {"error": "漫记操作失败，请查询进度并检查服务连接"}, ensure_ascii=False
            )


def build_tools(service: Any) -> list[DiaryTool]:
    """Build the four diary tools.

    Args:
        service: DiaryService used for session and permission checks.

    Returns:
        Ready-to-register FunctionTool instances.
    """
    return [DiaryTool(service, name) for name in _DESCRIPTIONS]
