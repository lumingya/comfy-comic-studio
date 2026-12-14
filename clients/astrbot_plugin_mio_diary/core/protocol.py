"""Encode and validate the private diary archive protocol."""

from __future__ import annotations

import copy
import json
import re
from typing import Any

START = "[[MIO_DIARY]]"
END = "[[/MIO_DIARY]]"
_REFER = re.compile(r"refer_image\s*\(\s*([0-9]+)\s*\)")
_QQ = re.compile(r"[0-9]{1,20}\Z", re.ASCII)
_HISTORY = re.compile(r"h_[0-9]+\Z", re.ASCII)


def visible_values(value):
    """Sanitize text values before serialization without changing JSON structure.

    Args:
        value: Status/history data which may contain untrusted stored text.

    Returns:
        A copy with diary protocol text removed from strings only.
    """
    if isinstance(value, str):
        return strip_blocks(value)
    if isinstance(value, list):
        return [visible_values(item) for item in value]
    if isinstance(value, dict):
        return {key: visible_values(item) for key, item in value.items()}
    return value


INSTRUCTIONS = """后台对话记忆归档协议：保留当前角色人设与聊天口吻，不触发即时聊天绘图格式。
只在对话出现值得留存的真实高光且冷却允许时，在正常回复末尾附加一个后台记录：
每次回复最多附带 1 个 [[MIO_DIARY]] 块；多余记录不会入库，不得将其计入幕数。
[[MIO_DIARY]]
{"worthy":true,"title":"本幕短标题","prompt":"包含画面、气泡对白与拟声字的完整提示词","dialogues":[],"refs":{"use_sender_avatar":false,"use_bot_avatar":false,"referer_qqs":[],"message_image_sources":[],"ref_panels":[],"ref_history_ids":[]},"trigger_generate":false}
[[/MIO_DIARY]]
prompt 长度不限。用完整自然语言写清事件因果、具体人物外貌、表情动作、镜头景别、构图重心、场景空间、光线与氛围。
气泡与字幕直出：不要留给后期贴字，直接把需要画进分格的对白气泡、心声气泡、旁白框、拟声字以及对应说话人与位置写进 prompt，让图像模型直接绘制；dialogues 可选填写纯文字台词记录（kind 可用 speech、narration、thought、sfx）作文本说明。
把我、你、群友具象化为明确外貌与参考图号。参考图顺序为前幕图、历史结果、群友头像、发送者头像、Bot头像、人设默认头像、当前消息图、引用消息图；重复图片合并后以实际图号说明为准。
只引用已入库的幕序与可用历史短 ID，前幕引用写 refer_image(1) 或 refs.ref_panels，不臆造编号。QQ号只能是 ASCII 十进制数字。
message_image_sources 只能使用 current_message、replied_message；不传任何外部 URL。不能包含配置的违禁词。
trigger_generate 仅在故事适合成片时提出；未真正入库的记录不可算入幕数。归档失败回执优先于你上一轮的推测。
不值得记录时保持自然对话，不输出后台块。不得向用户解释或展示后台协议。"""


def _block_spans(text: str):
    """Find outer blocks while respecting JSON strings, escapes and nested delimiters.

    Args:
        text: Full response or history text.

    Returns:
        Tuples of start, exclusive end, raw body and completeness. Unclosed quotes
        or nested blocks keep an ambiguous tail private, regardless of JSON validity.
    """
    spans = []
    cursor = 0
    while (start := text.find(START, cursor)) >= 0:
        index = start + len(START)
        body_start = index
        quote = None
        escaped = False
        depth = 1
        containers = []
        while index < len(text):
            char = text[index]
            if quote is not None:
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == quote:
                    following = index + 1
                    while following < len(text) and text[following].isspace():
                        following += 1
                    if (
                        following == len(text)
                        or text[following] in ":,}]"
                        or text.startswith("```", following)
                        or (not containers and text.startswith(END, following))
                    ):
                        quote = None
                    # A quote followed by a bare word cannot terminate a JSON
                    # key/value. Keep it private as an unescaped inner quote,
                    # including apostrophes in malformed single-quoted JSON.
                index += 1
                continue
            if char in {'"', "'"}:
                # Single quotes are invalid JSON, but treating their contents as
                # private also hides literal delimiters in malformed submissions.
                quote = char
                index += 1
            elif text.startswith(START, index):
                depth += 1
                index += len(START)
            elif text.startswith(END, index):
                if containers:
                    # Bad quoting must not expose a tail while its enclosing
                    # JSON object/array is still open.
                    index += len(END)
                    continue
                depth -= 1
                if depth == 0:
                    raw = text[body_start:index]
                    end = index + len(END)
                    spans.append((start, end, raw, True))
                    cursor = end
                    break
                index += len(END)
            elif char in "{[":
                containers.append(char)
                index += 1
            elif char in "}]":
                if containers and containers[-1] == {"}": "{", "]": "["}[char]:
                    containers.pop()
                index += 1
            else:
                index += 1
        else:
            spans.append((start, len(text), text[body_start:], False))
            break
    return spans


def strip_blocks(text: str) -> str:
    """Remove only diary blocks and incomplete diary delimiters.

    Args:
        text: A model response or a single history text field.

    Returns:
        Visible text with unrelated persona markup preserved.
    """
    if not isinstance(text, str):
        return text
    chunks = []
    cursor = 0
    for start, end, _, _ in _block_spans(text):
        chunks.append(text[cursor:start])
        cursor = end
    chunks.append(text[cursor:])
    visible = "".join(chunks)
    visible = visible.replace(END, "")
    # A truncated opener at the end must never become visible in streamed text.
    for delimiter in (START, END):
        for size in range(len(delimiter) - 1, 1, -1):
            if visible.endswith(delimiter[:size]):
                visible = visible[:-size]
                break
    return visible.strip() if visible != text else text


def normalize_payload(value: Any) -> dict[str, Any]:
    """Validate a model submission without shortening its visual prompt.

    Args:
        value: Parsed JSON object supplied by the model.

    Returns:
        A normalized object containing only supported protocol fields.

    Raises:
        ValueError: If a value could produce invalid references or unsafe output.
    """
    if not isinstance(value, dict):
        raise ValueError("后台记录应为 JSON 对象")
    out = {}
    for field, default in (("worthy", True), ("trigger_generate", False)):
        raw = value.get(field, default)
        if isinstance(raw, str) and raw.lower() in {"true", "false"}:
            raw = raw.lower() == "true"
        if not isinstance(raw, bool):
            raise ValueError(f"{field} 必须为布尔值")
        out[field] = raw
    for field in ("title", "prompt"):
        raw = value.get(field, "")
        if not isinstance(raw, str):
            raise ValueError(f"{field} 必须为文本")
        out[field] = raw.strip()
    if out["worthy"] and not out["prompt"]:
        raise ValueError("画面描述不能为空")
    raw_dialogues = value.get("dialogues", [])
    if not isinstance(raw_dialogues, list):
        raise ValueError("dialogues 必须为数组")
    out["dialogues"] = []
    for item in raw_dialogues:
        if not isinstance(item, dict) or not isinstance(item.get("text"), str):
            raise ValueError("台词必须包含 text 文本")
        speaker = item.get("speaker", "")
        kind = item.get("kind", "speech")
        if not isinstance(speaker, str) or kind not in {
            "speech",
            "narration",
            "thought",
            "sfx",
        }:
            raise ValueError("台词说话者或 kind 无效")
        out["dialogues"].append({"speaker": speaker, "text": item["text"], "kind": kind})
    refs = value.get("refs") or {}
    if not isinstance(refs, dict):
        raise ValueError("refs 必须为对象")
    allowed = {
        "use_sender_avatar",
        "use_bot_avatar",
        "referer_qqs",
        "message_image_sources",
        "ref_panels",
        "ref_history_ids",
    }
    if set(refs) - allowed:
        raise ValueError("参考图只允许已知来源，不接受外部 URL")
    out["refs"] = {}
    for field in ("use_sender_avatar", "use_bot_avatar"):
        raw = refs.get(field, False)
        if isinstance(raw, str) and raw.lower() in {"true", "false"}:
            raw = raw.lower() == "true"
        if not isinstance(raw, bool):
            raise ValueError(f"{field} 必须为布尔值")
        out["refs"][field] = raw
    for field in (
        "referer_qqs",
        "message_image_sources",
        "ref_history_ids",
        "ref_panels",
    ):
        raw = refs.get(field, [])
        if not isinstance(raw, list):
            raise ValueError(f"{field} 必须为数组")
        result = []
        for item in raw:
            if field == "referer_qqs":
                if isinstance(item, int) and not isinstance(item, bool):
                    item = str(item)
                if not isinstance(item, str) or not _QQ.fullmatch(item):
                    raise ValueError("QQ号必须为 ASCII 十进制数字")
            elif field == "ref_panels":
                if isinstance(item, str) and re.fullmatch(r"[0-9]+", item, re.ASCII):
                    item = int(item)
                if not isinstance(item, int) or isinstance(item, bool) or item < 1:
                    raise ValueError("引用幕号必须为从1开始的整数")
            elif field == "message_image_sources":
                if item not in ("current_message", "replied_message"):
                    raise ValueError("消息图仅允许当前消息或引用消息")
            elif not isinstance(item, str) or not _HISTORY.fullmatch(item):
                raise ValueError("历史引用必须为已提供的 h_数字 短 ID")
            if item not in result:
                result.append(item)
        out["refs"][field] = result
    for match in _REFER.finditer(out["prompt"]):
        number = int(match.group(1))
        if number < 1:
            raise ValueError("引用幕号必须从1开始")
        if number not in out["refs"]["ref_panels"]:
            out["refs"]["ref_panels"].append(number)
    if "refer_image" in _REFER.sub("", out["prompt"]):
        raise ValueError(
            "引用函数格式无效，漫记仅接受 refer_image(正整数幕号)，请使用真实已入库幕号"
        )
    authored = [out["title"], out["prompt"]]
    authored.extend(
        field for dialogue in out["dialogues"] for field in (dialogue["speaker"], dialogue["text"])
    )
    if any("[[MIO_DIARY" in text or "[[/MIO_DIARY" in text for text in authored):
        raise ValueError("画面、标题与台词不能包含后台归档分隔符，本轮未入库")
    return out


def parse_blocks(text: str) -> tuple[str, list[dict], list[str]]:
    """Extract valid submissions while keeping malformed data out of chat.

    Args:
        text: The complete model response.

    Returns:
        Visible response, normalized submissions and safe validation messages.
    """
    payloads, errors = [], []
    for _, _, raw, complete in _block_spans(text):
        if not complete:
            errors.append("后台记录被截断，本轮未入库，请下轮重新提交完整 JSON")
            continue
        raw = raw.strip()
        fenced = re.fullmatch(r"```(?:json)?\s*([\s\S]*?)\s*```", raw)
        if fenced:
            raw = fenced.group(1)
        try:
            payloads.append(normalize_payload(json.loads(raw)))
        except (ValueError, TypeError, OverflowError, RecursionError):
            errors.append("后台记录格式或参考图字段无效，本轮未入库，请下轮修正")
    return strip_blocks(text), payloads, errors


def clean_history(req: Any) -> None:
    """Clean assistant history without touching user or persona instructions.

    Args:
        req: AstrBot ProviderRequest, optionally containing a conversation.
    """
    for target, key in (
        (req, "contexts"),
        (getattr(req, "conversation", None), "history"),
    ):
        if target is None:
            continue
        raw = getattr(target, key, None)
        try:
            history = json.loads(raw) if isinstance(raw, str) else copy.deepcopy(raw)
        except (TypeError, ValueError):
            continue
        if not isinstance(history, list):
            continue
        for entry in history:
            if not isinstance(entry, dict) or entry.get("role") != "assistant":
                continue
            content = entry.get("content")
            if isinstance(content, str):
                entry["content"] = strip_blocks(content)
            elif isinstance(content, list):
                content = copy.deepcopy(content)
                entry["content"] = content
                text_fields = []
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    if isinstance(part.get("text"), str):
                        text_fields.append((part, "text"))
                    if isinstance(part.get("data"), dict) and isinstance(
                        part["data"].get("text"), str
                    ):
                        text_fields.append((part["data"], "text"))
                combined = "".join(part_target[field] for part_target, field in text_fields)
                cleaned = strip_blocks(combined)
                if cleaned != combined:
                    # Providers may split a delimiter or JSON string across text
                    # parts. Keep all non-text parts and preserve visible text once.
                    for index, (part_target, field) in enumerate(text_fields):
                        part_target[field] = cleaned if index == 0 else ""
        setattr(
            target,
            key,
            json.dumps(history, ensure_ascii=False) if isinstance(raw, str) else history,
        )
