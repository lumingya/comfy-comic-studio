"""Classify image-service failures independently of their delivery evidence."""

from __future__ import annotations

import json
import math
import re
from datetime import UTC, datetime
from email.utils import format_datetime, parsedate_to_datetime

ERROR_CODE_PATTERN = r"^[A-Za-z0-9_.-]{1,64}$"

_MESSAGES = {
    "content_filter": "渠道拒绝生成图片，请修改提示词后再提交。",
    "quota_exhausted": "渠道配额已用尽，请检查可用额度。",
    "auth_error": "渠道拒绝访问，请检查密钥和模型权限。",
    "invalid_request": "渠道不接受这次请求，请检查模型、提示词和参考图。",
    "invalid_tool_arguments": "渠道返回的工具参数无效。",
    "rate_limited": "请求受到渠道限流。",
    "server_error": "渠道服务暂时不可用。",
    "timeout": "等待渠道响应超时。",
    "network_error": "无法完成与渠道的网络通信。",
    "stream_ended": "渠道在返回完整图片前中断了响应。",
    "empty_response": "渠道返回空响应，未收到图片。",
    "invalid_response": "无法从渠道响应中读取图片，请检查模型和渠道类型。",
    "download_error": "渠道已返回图片，但下载失败。请先核对渠道结果。",
}


def job_message(detail: dict) -> str:
    """Keep arbitrary provider bodies, prompts and signed image URLs out of job events."""
    message = _MESSAGES.get(detail["code"], "图像渠道返回了未识别的错误，请检查渠道状态。")
    status = detail.get("status")
    return f"HTTP {status} · {message}" if status and status >= 400 else message


_REFUSAL = re.compile(
    r"content[-_ ](?:filter|policy)|safety (?:system|policy|guidelines)|"
    r"(?:cannot|can['’]t|unable to) (?:generate|create|help with) (?:this|that|the requested)|"
    r"违反.{0,8}(?:政策|规定|准则)|(?:无法|不能)(?:为你|为您)?(?:生成|创建|绘制)这|"
    r"请修改提示词|内容审核未通过|触发.{0,5}(?:违禁词|敏感词)",
    re.I,
)


def missing_image(choice: dict, text: str) -> str:
    reason = str(choice.get("finish_reason", "")).lower().replace("-", "_")
    if (
        reason in {"content_filter", "safety"}
        or choice["message"].get("refusal")
        or _REFUSAL.search(text[:512])
    ):
        return "content_filter"
    if reason == "length":
        return "stream_ended"
    if reason == "tool_calls":
        return "invalid_tool_arguments"
    return "invalid_response" if text.strip() else "empty_response"


def _category(status: int | None, provider_code: str, message: str) -> str:
    code = provider_code.lower().replace("-", "_")
    if code in {
        "moderation_blocked",
        "safety",
        "content_filter",
        "content_policy_violation",
    } or _REFUSAL.search(message):
        return "content_filter"
    if code in {"insufficient_quota", "quota_exceeded", "billing_hard_limit_reached"} or re.search(
        r"insufficient quota|exceeded your current quota|spend limit reached|余额不足|配额已用尽",
        message,
        re.I,
    ):
        return "quota_exhausted"
    if code in {"invalid_tool_arguments", "invalid_tool_call_arguments"}:
        return "invalid_tool_arguments"
    if status in (401, 403) or code in {"invalid_api_key", "authentication_error"}:
        return "auth_error"
    if status == 429 or code in {"rate_limit_exceeded", "rate_limit_error", "rate_limited"}:
        return "rate_limited"
    if status == 408 or code in {"request_timeout", "timeout"}:
        return "timeout"
    if (status and status >= 500) or code in {"server_error", "internal_error"}:
        return "server_error"
    if (status and 400 <= status < 500) or code == "invalid_request_error":
        return "invalid_request"
    return "invalid_response" if status == 200 else "unknown"


def _retry_after_seconds(value: object) -> int | None:
    if not isinstance(value, str):
        return None
    value = value.strip(" \t")
    if re.fullmatch(r"[0-9]{1,5}", value):
        delay = int(value)
    elif len(value) == 29 and value.endswith(" GMT"):
        try:
            deadline = parsedate_to_datetime(value)
            # The email parser also accepts incomplete dates. Require HTTP's IMF-fixdate.
            if format_datetime(deadline, usegmt=True) != value:
                return None
        except (ValueError, OverflowError, IndexError):
            return None
        delay = math.ceil((deadline - datetime.now(UTC)).total_seconds())
    else:
        return None
    return delay if 0 < delay <= 86400 else None


def provider_error(status: int | None, body: str = "", headers=None) -> tuple[dict, str]:
    """Separate a persistable classification from the in-memory message used by retry rules."""
    provider_code = ""
    if body.startswith("{") and len(body) <= 65536:
        try:
            payload = json.loads(body)
        except (ValueError, RecursionError):
            payload = {}
        error = payload.get("error", payload.get("detail", payload))
        body = ""
        if isinstance(error, dict):
            value = error.get("code")
            if value is None:
                value = error.get("type")
            if isinstance(value, (str, int)) and not isinstance(value, bool):
                if re.fullmatch(ERROR_CODE_PATTERN, str(value)):
                    provider_code = str(value)
            body = error.get("message") if isinstance(error.get("message"), str) else ""
        elif isinstance(error, str):
            body = error
    elif body.startswith(("{", "[")):
        # Don't match arbitrary echoed request fields in an oversized or unstructured payload.
        body = ""
    detail: dict = {"code": _category(status, provider_code, body[:512])}
    if provider_code:
        detail["provider_code"] = provider_code
    if headers:
        delay = _retry_after_seconds(headers.get("Retry-After"))
        if delay is not None:
            detail["retry_after_seconds"] = delay
    return detail, body[:65536]
