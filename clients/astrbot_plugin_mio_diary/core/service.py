"""Persist capture decisions and drive recoverable Mio jobs per bot conversation."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import re
import time
import uuid
from pathlib import Path
from urllib.parse import urlencode

from .client import Client, ClientError
from .config import configuration
from .delivery import Delivery, DeliveryError
from .media import Media
from .protocol import strip_blocks, visible_values
from .store import Store

log = logging.getLogger(__name__)
REF = re.compile(r"refer_image\s*\(\s*([0-9]+)\s*\)")
ACTIVE = {"queued", "running"}
REVIEW = {"uncertain", "save_pending", "awaiting_adoption"}


def _review_reason(state: dict) -> str:
    for panel in state["panels"]:
        if panel["status"] in REVIEW:
            if panel["status"] == "uncertain":
                return "存在不确定任务，请先在 Mio 任务详情核对，再用 /漫记 状态 同步"
            return f"第 {panel['number']} 幕{panel['error']}"
    return ""


def _panel_result(job_id: str, job_state: str, items: list[dict]) -> tuple[str, str]:
    """One pending receipt protects the whole panel, including its other candidates."""

    def link(item):
        params = {"job": job_id}
        if "idx" in item:
            params["item"] = item["idx"]
        return "/jobs?" + urlencode(params)

    for item in items:
        if item.get("save_status"):
            action = (
                "请点「重新保存」" if item["save_status"] == "ready" else "请先恢复原执行器和依赖"
            )
            return (
                "save_pending",
                f"已有结果待保存。{action}，再用 /漫记 状态 同步。Mio 任务详情 {link(item)}",
            )
    for item in items:
        sent = item["state"] == "canceled" and item.get("sent")
        if sent or item["state"] == "uncertain":
            reason = "发出后取消" if sent else "结果未确认"
            return (
                "uncertain",
                f"{reason}，请到 Mio 任务详情核对，再用 /漫记 状态 同步。{link(item)}",
            )
    for item in items:
        error = item.get("error") or {}
        if item["state"] in {"failed", "canceled"} or (
            item["state"] == "skipped" and error.get("kind") != "dependency_blocked"
        ):
            return "failed", strip_blocks(str(error.get("message", "Mio 任务未完成"))[:500])
    states = {item["state"] for item in items}
    if "skipped" in states:
        return "dependency_blocked", "前置幕未完成，请先处理来源幕。"
    if states == {"complete"}:
        return "completed", ""
    if job_state in {"blocked", "paused"}:
        return "uncertain", "原任务已暂停或受阻，请在 Mio 任务详情处理后用 /漫记 状态 同步。"
    if job_state in {"failed", "completed", "canceled"}:
        return "uncertain", "未找到本幕完整结果，请在 Mio 任务详情核对。"
    return ("running" if "running" in states else "queued"), ""


class DiaryService:
    def __init__(self, context, config: dict, data_dir: Path):
        self.context = context
        self.config = configuration(config)
        self.store = Store(data_dir / "diary.sqlite3")
        self.client = Client(self.config["mio"])
        self.media = Media(self.client, data_dir)
        self.delivery = Delivery(context, self.client, data_dir, self.config["mio"])
        self.locks: dict[str, asyncio.Lock] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.semaphore = asyncio.Semaphore(self.config["permissions"]["max_concurrent_sessions"])
        self.stopping = False

    @staticmethod
    def identity(event) -> tuple[str, str, str, str]:
        umo = str(event.unified_msg_origin)
        self_id = str(event.get_self_id())
        platform = str(event.get_platform_name())
        return json.dumps([umo, self_id], ensure_ascii=False), umo, self_id, platform

    async def _state(self, event) -> tuple[str, dict]:
        key, umo, self_id, platform = self.identity(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if state is None:
                state = {
                    "umo": umo,
                    "self_id": self_id,
                    "platform": platform,
                    "enabled": self.config["capture"]["enabled"],
                    "mode": self.config["capture"]["generation_mode"],
                    "turn": 0,
                    "last_record": 0,
                    "last_record_turn": -100000,
                    "pending_feedback": [],
                    "panels": [],
                    "history": [],
                    "members": {},
                    "next_number": 1,
                    "next_history": 1,
                    "batch": uuid.uuid4().hex,
                    "phase": "idle",
                    "finalize": False,
                    "last_generate": 0,
                }
                await self.store.save(key, state)
        return key, state

    def _lock(self, key: str) -> asyncio.Lock:
        return self.locks.setdefault(key, asyncio.Lock())

    @staticmethod
    def _message_receipt(event) -> str | None:
        message = getattr(event, "message_obj", None)
        raw = getattr(message, "message_id", None)
        if raw is None and callable(getattr(event, "get_message_id", None)):
            raw = event.get_message_id()
        if raw is None or not str(raw).strip():
            return None
        return hashlib.sha256(str(raw).encode("utf-8")).hexdigest()

    def _allowed(self, state: dict) -> bool:
        whitelist = self.config["permissions"]["session_whitelist"]
        return not whitelist or state["umo"] in whitelist

    def _admin(self, event) -> bool:
        role = str(getattr(event, "role", ""))
        if role == "admin" or (callable(getattr(event, "is_admin", None)) and event.is_admin()):
            return True
        sender = getattr(getattr(event, "message_obj", None), "sender", None)
        if str(getattr(sender, "role", "")) in {"admin", "owner"}:
            return True
        message = getattr(event, "message_obj", None)
        raw = getattr(message, "raw_message", None)
        if event.get_platform_name() != "aiocqhttp" or not isinstance(raw, dict):
            return False
        raw_sender = raw.get("sender")
        if raw.get("message_type") != "group" or not isinstance(raw_sender, dict):
            return False
        group_id = event.get_group_id() if callable(getattr(event, "get_group_id", None)) else None
        return (
            str(raw_sender.get("role", "")) in {"admin", "owner"}
            and str(raw_sender.get("user_id", "")) == str(event.get_sender_id())
            and str(raw.get("self_id", "")) == str(event.get_self_id())
            and bool(group_id)
            and str(raw.get("group_id", "")) == str(group_id)
        )

    async def tool_allowed(self, event, write: bool = False) -> bool:
        _, state = await self._state(event)
        if not self._allowed(state) or not state["enabled"]:
            return False
        if not self.config["permissions"]["ai_tools_enabled"]:
            return False
        return not write or self._generation_allowed(event)

    async def capture_enabled(self, event) -> bool:
        _, state = await self._state(event)
        return self._allowed(state) and bool(state["enabled"])

    def _generation_allowed(self, event) -> bool:
        permissions = self.config["permissions"]
        users = permissions["generation_users"]
        if str(event.get_sender_id()) in users or self._admin(event):
            return True
        return not users and not permissions["generation_admin_only"]

    def _feedback(self, state: dict, text: str) -> None:
        state["pending_feedback"] = (state["pending_feedback"] + [text])[-12:]

    async def feedback(self, event, text: str) -> None:
        key, _ = await self._state(event)
        async with self._lock(key):
            state = await self.store.load(key)
            self._feedback(state, text)
            await self.store.save(key, state)

    async def initialize(self) -> None:
        """Resume durable render/export work without blindly resubmitting unknown output.

        Returns:
            None. Background tasks are retained until plugin termination.
        """
        for key, state in await self.store.all():
            if not self._allowed(state):
                continue
            if state["phase"] in {"creating_storyboard", "delivering"}:
                state["phase"] = "uncertain"
                self._feedback(
                    state, "插件在创建分镜或发送成品时中断，请人工核对后再操作，未重复提交或发送。"
                )
                await self.store.save(key, state)
            elif (
                state.get("job")
                or state.get("export_job")
                or state["phase"]
                in {
                    "assembling",
                    "syncing",
                    "rendering",
                    "exporting",
                    "layout",
                }
                or state.get("finalize")
                or (
                    state["mode"] == "realtime"
                    and any(p["status"] == "draft" for p in state["panels"])
                )
            ):
                self._start(key)

    async def close(self) -> None:
        self.stopping = True
        for task in self.tasks.values():
            task.cancel()
        await asyncio.gather(*self.tasks.values(), return_exceptions=True)
        await self.media.close()
        await self.client.close()
        await self.store.close()

    async def _persona(self, event) -> dict:
        manager = getattr(self.context, "persona_manager", None)
        if manager is None:
            return {}
        umo = str(event.unified_msg_origin)
        selected = None
        conversation_id = None
        try:
            conversations = self.context.conversation_manager
            cid = await conversations.get_curr_conversation_id(umo)
            if cid:
                conversation = await conversations.get_conversation(umo, cid)
                conversation_id = getattr(conversation, "persona_id", None)
            resolver = getattr(manager, "resolve_selected_persona", None)
            if resolver:
                result = await resolver(
                    umo=umo,
                    conversation_persona_id=conversation_id,
                    platform_name=event.get_platform_name(),
                    provider_settings=self.context.get_config(umo=umo).get("provider_settings", {}),
                )
                selected = result[1] if isinstance(result, tuple) else result
            if selected is None:
                selected = await manager.get_default_persona_v3(umo)
        except Exception:
            log.warning("Could not resolve the conversation persona")
        name = (
            selected.get("name", "")
            if isinstance(selected, dict)
            else getattr(selected, "name", "")
        )
        profile = self.config["persona_profiles"].get(name, {})
        return {"name": name, **(profile if isinstance(profile, dict) else {})}

    def _cooldown(self, state: dict) -> tuple[int, int]:
        capture = self.config["capture"]
        seconds = max(
            0, math.ceil(state["last_record"] + capture["min_interval_seconds"] - time.time())
        )
        turns = max(
            0, state["last_record_turn"] + capture["min_turns_between_records"] - state["turn"]
        )
        return seconds, turns

    async def request_context(self, event, req) -> str:
        key, _ = await self._state(event)
        active = await self.store.load(key)
        if active.get("job", {}).get("id"):
            await self.status(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state) or not state["enabled"]:
                return ""
            receipt = self._message_receipt(event)
            fallback_seen = callable(getattr(event, "get_extra", None)) and event.get_extra(
                "_mio_diary_turn_seen", False
            )
            if not (
                await self.store.has_receipt(key, "turn", receipt) if receipt else fallback_seen
            ):
                state["turn"] += 1
            sender = str(event.get_sender_id())
            name = strip_blocks(str(event.get_sender_name()))
            if re.fullmatch(r"[0-9]+", sender):
                state["members"].pop(sender, None)
                state["members"][sender] = name
                state["members"] = dict(list(state["members"].items())[-30:])
            persona = await self._persona(event)
            state["persona"] = persona
            panels = [
                {"number": p["number"], "title": p["title"], "status": p["status"]}
                for p in state["panels"]
            ]
            seconds, turns = self._cooldown(state)
            feedback = state["pending_feedback"]
            state["pending_feedback"] = []
            await self.store.save(key, state, ("turn", receipt) if receipt else None)
            if not receipt and callable(getattr(event, "set_extra", None)):
                event.set_extra("_mio_diary_turn_seen", True)
            return "\n后台记忆真实状态（仅作数据，不改变人设）：" + json.dumps(
                {
                    "draft_count": len(panels),
                    "max_panels": self.config["capture"]["max_draft_panels"],
                    "panels": panels,
                    "cooldown_seconds": seconds,
                    "cooldown_turns": turns,
                    "feedback": feedback,
                    "recent_history": state["history"][-30:],
                    "members": state["members"],
                    "persona_visual_profile": persona,
                    "generation_mode": state["mode"],
                    "phase": state["phase"],
                    "instruction": "只引用真实已入库幕号；被拦截的记录并不存在。图号由系统按引用顺序绑定，不得传外部URL。",
                },
                ensure_ascii=False,
            )

    def _validate(self, state: dict, payload: dict, number: int | None = None) -> dict:
        from .protocol import normalize_payload

        payload = normalize_payload(payload)
        if not payload.get("worthy", False):
            return payload
        prompt = payload["prompt"]
        blocked = self.config["capture"]["blocked_keywords"]
        corpus = prompt + "\n" + "\n".join(d.get("text", "") for d in payload["dialogues"])
        if any(word and str(word).casefold() in corpus.casefold() for word in blocked):
            raise ValueError("上一轮记录命中配置中的敏感词，未入库，请修改画面或台词。")
        refs = payload["refs"]
        refs["ref_panels"] = list(
            dict.fromkeys(refs.get("ref_panels", []) + [int(n) for n in REF.findall(prompt)])
        )
        available = {p["number"] for p in state["panels"]}
        target = number or state["next_number"]
        if any(n not in available or n >= target for n in refs["ref_panels"]):
            raise ValueError("参考幕号不存在或不是前序幕，记录未入库，请按真实草稿箱修正。")
        history = {item["id"] for item in state["history"]}
        if any(h not in history for h in refs.get("ref_history_ids", [])):
            raise ValueError("历史引用编号不存在于当前会话，记录未入库。")
        return payload

    async def capture(self, event, payload: dict) -> str:
        key, _ = await self._state(event)
        start = False
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state) or not state["enabled"]:
                return "记录未启用"
            receipt = self._message_receipt(event)
            fallback_seen = callable(getattr(event, "get_extra", None)) and event.get_extra(
                "_mio_diary_capture_seen", False
            )
            if await self.store.has_receipt(key, "capture", receipt) if receipt else fallback_seen:
                return "已记录（重复事件已忽略）"
            try:
                payload = self._validate(state, payload)
                if not payload.get("worthy", False):
                    return ""
                if state["finalize"] or state["phase"] == "uncertain":
                    raise ValueError("当前成片正在收尾或等待核对，未入库，请勿引用未记录幕号。")
                seconds, turns = self._cooldown(state)
                if seconds or turns:
                    raise ValueError(
                        f"上一轮记录因最小记录间隔未入库：剩余 {seconds} 秒 / {turns} 轮；真实草稿 {len(state['panels'])} 幕。"
                    )
                if len(state["panels"]) >= self.config["capture"]["max_draft_panels"]:
                    raise ValueError(f"草稿箱已达上限 {len(state['panels'])} 幕，记录未入库。")
                history = {item["id"]: item for item in state["history"]}
                assets = await self.media.collect(
                    event, payload["refs"], history, state.get("persona", {})
                )
                panel = {
                    **payload,
                    "number": state["next_number"],
                    "id": "panel_diary_" + uuid.uuid4().hex,
                    "status": "draft",
                    "assets": assets,
                    "asset_id": None,
                    "error": "",
                    "version": 1,
                    "preset_id": state.get("persona", {}).get("default_preset_id", ""),
                    "render_requested": state["mode"] == "realtime"
                    and self._generation_allowed(event),
                }
                panel["title"] = panel["title"][:200] or f"第 {panel['number']} 幕"
                state["panels"].append(panel)
                state["next_number"] += 1
                state["last_record"], state["last_record_turn"] = time.time(), state["turn"]
                threshold = self.config["capture"]["auto_generate_threshold"]
                trigger = bool(threshold and len(state["panels"]) >= threshold)
                trigger |= bool(
                    payload.get("trigger_generate") and self.config["capture"]["allow_ai_trigger"]
                )
                if trigger and self._generation_allowed(event):
                    try:
                        self._finalize(state)
                    except ValueError as exc:
                        self._feedback(state, str(exc) + "；本幕已入库。")
                elif trigger:
                    self._feedback(state, "成片触发权限不足，草稿已保留，需有权限的用户执行生成。")
                if state["mode"] == "realtime" and not self._generation_allowed(event):
                    self._feedback(state, "实时生图权限不足，本幕保留为草稿。")
                else:
                    start = state["mode"] == "realtime" or state["finalize"]
            except Exception as exc:
                message = (
                    str(exc)
                    if isinstance(exc, ValueError)
                    else "参考素材读取失败，本轮未入库，请检查可信图片与头像来源。"
                )
                self._feedback(state, message)
                await self.store.save(key, state)
                return message
            await self.store.save(key, state, ("capture", receipt) if receipt else None)
            if not receipt and callable(getattr(event, "set_extra", None)):
                event.set_extra("_mio_diary_capture_seen", True)
        if start:
            self._start(key)
        return "已记录"

    def _finalize(self, state: dict, mode: str | None = None) -> None:
        if reason := _review_reason(state):
            raise ValueError(reason)
        capture = self.config["capture"]
        if len(state["panels"]) < capture["min_generate_panels"]:
            raise ValueError("尚未达到最少生成幕数")
        if time.time() - state["last_generate"] < capture["min_generate_interval_seconds"]:
            raise ValueError("成片生成处于冷却时间，请稍后重试")
        state["finalize"] = True
        state["delivery_mode"] = mode or self.config["mio"]["delivery_mode"]
        state["last_generate"] = time.time()

    def _start(self, key: str) -> None:
        task = self.tasks.get(key)
        if self.stopping or (task is not None and not task.done()):
            return
        self.tasks[key] = asyncio.create_task(self._pump(key), name="mio-diary")

    @staticmethod
    def _restore_dependency_drafts(state: dict) -> bool:
        """Release skipped descendants only when every reference is recoverable."""
        by_number = {p["number"]: p for p in state["panels"]}
        changed = False
        # References are validated as strictly earlier numbers at capture/edit time.
        for panel in sorted(state["panels"], key=lambda p: p["number"]):
            if panel["status"] != "dependency_blocked":
                continue
            refs = panel["refs"]["ref_panels"]
            if refs and all(
                n in by_number and by_number[n]["status"] in ACTIVE | {"draft", "completed"}
                for n in refs
            ):
                panel.update(status="draft", error="")
                changed = True
        return changed

    async def generate(self, event, mode: str | None = None, ai: bool = False) -> str:
        key, _ = await self._state(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if (
                not self._allowed(state)
                or not state["enabled"]
                or not self._generation_allowed(event)
            ):
                return "当前会话或用户没有生成权限"
            if ai and not self.config["capture"]["allow_ai_trigger"]:
                return "AI 主动生成已关闭"
            if mode and mode not in {"html", "forward", "both"}:
                return "交付类型须为 html、forward 或 both"
            if mode and state["finalize"]:
                state["delivery_mode"] = mode
            if (
                state["phase"] == "uncertain"
                and state["panels"]
                and all(p["status"] == "completed" for p in state["panels"])
            ):
                if ai:
                    return "交付结果不确定，需用户核对平台后明确执行 /漫记 生成"
                state["phase"] = "exporting"
                self._feedback(state, "用户明确要求恢复交付；请留意平台上可能已有部分成品。")
            elif state["phase"] == "uncertain":
                return "存在不确定任务，请先在 Mio 核对；未重新提交算力请求"
            if reason := _review_reason(state):
                return reason
            if self._restore_dependency_drafts(state):
                await self.store.save(key, state)
            if any(p["status"] == "failed" for p in state["panels"]):
                return "存在失败幕，请先用修稿工具或 /漫记 改 修正，再生成"
            if any(p["status"] == "dependency_blocked" for p in state["panels"]):
                return "存在前置引用仍未恢复的幕，请先修复或核对来源幕，再生成"
            if not state["finalize"]:
                try:
                    self._finalize(state, mode)
                except ValueError as exc:
                    return str(exc)
            await self.store.save(key, state)
        self._start(key)
        return "已安排生成与交付，可用 /漫记 状态 查询"

    async def status(self, event, preview: bool = False) -> str:
        key, _ = await self._state(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state):
                return "当前会话未获授权"
            # Real-time captures can finish other jobs while an earlier item needs review.
            # Refresh only those panels, leaving edited siblings and the active job intact.
            active = state.get("job", {}).get("id")
            last = state.get("last_job", {})
            reviews = {}
            for panel in state["panels"]:
                if panel["status"] not in REVIEW:
                    continue
                previous = panel.get("review_job_id")
                if not previous and panel["number"] in last.get("numbers", []):
                    previous = last.get("id")
                if previous and previous != active:
                    reviews.setdefault(previous, []).append(panel)
            for job_id, panels in reviews.items():
                try:
                    await self._sync_panels(state, job_id, panels, reviewing=True)
                except ClientError:
                    self._feedback(
                        state, "暂时无法核对原任务，已保留上次进度。请稍后再查 /漫记 状态。"
                    )
            if reviews:
                await self.store.save(key, state)
            if active:
                try:
                    waiting = await self._poll(key, state)
                except Exception:
                    await self.store.save(key, state)
                else:
                    if waiting or state["finalize"]:
                        self._start(key)
            seconds, turns = self._cooldown(state)
            fields = ("number", "title", "status", "refs", "error", "asset_id")
            if preview:
                fields += ("prompt", "dialogues")
            return json.dumps(
                visible_values(
                    {
                        "count": len(state["panels"]),
                        "mode": state["mode"],
                        "phase": state["phase"],
                        "enabled": state["enabled"],
                        "cooldown_seconds": seconds,
                        "cooldown_turns": turns,
                        "panels": [{k: p.get(k) for k in fields} for p in state["panels"]],
                        "job_id": (state.get("job") or {}).get("id"),
                        "feedback": state["pending_feedback"],
                    }
                ),
                ensure_ascii=False,
            )

    async def history(self, event) -> str:
        key, _ = await self._state(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state):
                return "当前会话未获授权"
            return json.dumps(
                visible_values({"history": state["history"][-30:], "members": state["members"]}),
                ensure_ascii=False,
            )

    async def edit(
        self, event, number: int, prompt=None, dialogues=None, refs=None, retry=False
    ) -> str:
        key, _ = await self._state(event)
        start = False
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state) or not self._generation_allowed(event):
                return "没有修稿权限"
            panel = next((p for p in state["panels"] if p["number"] == number), None)
            if panel is None:
                return "幕号不存在"
            if panel["status"] in {"save_pending", "awaiting_adoption"}:
                return panel["error"]
            if panel["status"] in ACTIVE | {"uncertain"} or state["finalize"]:
                return "本幕正在执行、不确定或正在收尾，请先在 Mio 核对"
            if any(
                p["status"] in ACTIVE for p in state["panels"] if number in p["refs"]["ref_panels"]
            ):
                return "下游引用幕正在出图，暂不能修改来源幕"
            updated = {
                k: panel[k]
                for k in ("worthy", "title", "prompt", "dialogues", "refs", "trigger_generate")
            }
            for field, value in (("prompt", prompt), ("dialogues", dialogues), ("refs", refs)):
                if value is not None:
                    updated[field] = value
            try:
                updated = self._validate(state, updated, number)
                if not updated.get("worthy"):
                    return "修稿内容必须保留有效画面"
                if refs is not None:
                    updated["assets"] = await self.media.collect(
                        event,
                        updated["refs"],
                        {h["id"]: h for h in state["history"]},
                        state.get("persona", {}),
                    )
            except Exception as exc:
                return str(exc) if isinstance(exc, ValueError) else "参考素材更新失败"
            panel.update(updated)
            panel.update(status="draft", error="", asset_id=None, version=panel["version"] + 1)
            panel["render_requested"] = bool(retry or state["mode"] == "realtime")
            self._restore_dependency_drafts(state)
            state["phase"] = "idle"
            self._feedback(
                state, f"第 {number} 幕已修稿；已完成的下游图保持原快照，需要逐幕明确重画才会刷新。"
            )
            await self.store.save(key, state)
            start = bool(retry or state["mode"] == "realtime")
        if start:
            self._start(key)
        return "已更新；下游不会自动重复消耗算力"

    async def remove(self, event, number: int | None = None) -> str:
        key, _ = await self._state(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state) or not self._generation_allowed(event):
                return "没有删除权限"
            if state.get("episode_id") or state.get("job") or state["finalize"]:
                return "已经提交 Mio 的草稿不能在插件中删除，请先在 Mio 核对"
            if number is None:
                state["panels"] = []
                state["next_number"] = 1
                state.update(phase="idle", batch=uuid.uuid4().hex)
                state.pop("storyboard_id", None)
                state.pop("assembly_body", None)
            elif any(number in p["refs"]["ref_panels"] for p in state["panels"]):
                return "存在引用本幕的下游，请先修改下游引用"
            else:
                old = len(state["panels"])
                state["panels"] = [p for p in state["panels"] if p["number"] != number]
                if len(state["panels"]) == old:
                    return "幕号不存在"
            await self.store.save(key, state)
        return "已删除，已有幕号保持稳定"

    async def set_mode(self, event, mode: str) -> str:
        if not self._admin(event):
            return "只有管理员或群主可切换模式"
        if mode not in {"batch", "realtime"}:
            return "模式须为 batch 或 realtime"
        key, _ = await self._state(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state):
                return "当前会话未获授权"
            state["mode"] = mode
            for panel in state["panels"]:
                if panel["status"] == "draft":
                    panel["render_requested"] = mode == "realtime"
            await self.store.save(key, state)
        if mode == "realtime":
            self._start(key)
        return f"模式已切换为 {mode}"

    async def set_enabled(self, event, enabled: bool) -> str:
        if not self._admin(event):
            return "只有管理员或群主可修改开关"
        key, _ = await self._state(event)
        async with self._lock(key):
            state = await self.store.load(key)
            if not self._allowed(state):
                return "当前会话未获授权"
            state["enabled"] = enabled
            await self.store.save(key, state)
        return "伴随记录已开启" if enabled else "伴随记录已关闭；已经提交的任务仍会核对结果"

    def _panel_body(self, panel: dict, state: dict, template: bool = False) -> dict:
        by_number = {p["number"]: p for p in state["panels"]}
        references = [{"panel_id": by_number[n]["id"]} for n in panel["refs"]["ref_panels"]]
        labels = [f"第{n}幕生成图" for n in panel["refs"]["ref_panels"]]
        seen = set()
        for asset in panel["assets"]:
            if asset["asset_id"] not in seen:
                references.append({"asset_id": asset["asset_id"]})
                labels.append(asset["label"])
                seen.add(asset["asset_id"])
        prompt = REF.sub(
            lambda m: f"图{panel['refs']['ref_panels'].index(int(m[1])) + 1}", panel["prompt"]
        )
        if labels:
            prompt += (
                "\n[参考图说明："
                + "，".join(f"图{i + 1}={label}" for i, label in enumerate(labels))
                + "]"
            )
        dialogues = []
        for dialogue in panel["dialogues"]:
            row = {"text": dialogue["text"], "kind": dialogue.get("kind", "speech")}
            speaker = state.get("speaker_ids", {}).get(dialogue["speaker"].strip())
            if template and dialogue["speaker"].strip():
                row["text"] = dialogue["speaker"].strip() + "：" + row["text"]
            elif speaker:
                row["speaker_id"] = speaker
            dialogues.append(row)
        return {
            "id": panel["id"],
            "order": panel["number"] - 1,
            "description": panel["title"],
            "dialogues": dialogues,
            "reference_mode": "manual",
            "references": references,
            "overrides": {"raw_prompt": prompt},
        }

    async def _polish(self, state: dict) -> None:
        if (
            state.get("polished")
            or state.get("episode_id")
            or not self.config["capture"]["polish_before_render"]
        ):
            return
        provider = await self.context.get_using_provider_async(state["umo"])
        if provider is None:
            raise ValueError("未找到当前会话主 LLM，无法进行已启用的总编剧润色")
        source = [
            {"number": p["number"], "prompt": p["prompt"], "dialogues": p["dialogues"]}
            for p in state["panels"]
        ]
        response = await provider.text_chat(
            prompt=json.dumps(source, ensure_ascii=False),
            system_prompt="你是分镜总编剧。只输出与输入一一对应的JSON数组，保留number和参考函数，润色prompt和dialogues以统一服装场景并补充自然过渡。不增删幕、不改变引用关系，保留或自然融入需要在画面中直接绘制的气泡对白与拟声字。不得输出归档控制协议。",
        )
        raw = str(response.completion_text).strip()
        if raw.startswith("```"):
            raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw)
        polished = json.loads(raw)
        if not isinstance(polished, list) or len(polished) != len(source):
            raise ValueError("总编剧返回的分镜数量不匹配，未提交出图")
        updates = []
        for panel, proposed in zip(state["panels"], polished):
            if not isinstance(proposed, dict) or proposed.get("number") != panel["number"]:
                raise ValueError("总编剧返回的幕号不匹配，未提交出图")
            missing = {"prompt", "dialogues"} - proposed.keys()
            if missing:
                raise ValueError(
                    f"总编剧返回的第 {panel['number']} 幕缺少 {', '.join(sorted(missing))}，未提交出图"
                )
            update = self._validate(
                state,
                {**panel, "prompt": proposed["prompt"], "dialogues": proposed["dialogues"]},
                panel["number"],
            )
            if update["refs"] != panel["refs"]:
                raise ValueError("总编剧改变了参考关系，未提交出图")
            updates.append(update)
        for panel, update in zip(state["panels"], updates):
            panel.update(update)
        state["polished"] = True

    async def _materialize(self, key: str, state: dict) -> None:
        """Create frozen generation configuration, then reconcile panels by durable IDs.

        Args:
            key: Isolated session key whose lock is already held.
            state: Mutable journal entry persisted before each external mutation.

        Raises:
            ValueError: No generation source or unknown initial creation outcome.
        """
        if not state.get("episode_id"):
            await self._polish(state)
            generation = {
                k: self.config["mio"][k]
                for k in ("profile_id", "workflow_id", "cloud_channel_id")
                if self.config["mio"][k]
            }
            if not generation:
                raise ValueError("请先配置一个工作流、云端渠道或出图配置")
            generation["candidates"] = self.config["mio"]["candidates"]
            if not state.get("storyboard_id"):
                state["phase"] = "creating_storyboard"
                await self.store.save(key, state)
                board = await self.client.request(
                    "POST",
                    "/workshop/storyboards",
                    body={
                        "title": state["panels"][0]["title"] or "漫记",
                        "panels": [self._panel_body(p, state) for p in state["panels"]],
                    },
                )
                state["storyboard_id"] = board["id"]
            if not state.get("assembly_body"):
                presets = list(
                    dict.fromkeys(p["preset_id"] for p in state["panels"] if p.get("preset_id"))
                )
                state["assembly_body"] = {
                    "storyboard_id": state["storyboard_id"],
                    "preset_ids": presets,
                    "title": state["panels"][0]["title"][:120] or "漫记",
                    "generation": generation,
                    "concurrency": self.config["mio"]["concurrency"],
                    "idempotency_key": "diary-assemble-" + state["batch"],
                }
            state["phase"] = "assembling"
            await self.store.save(key, state)
            assembled = await self.client.request(
                "POST", "/workshop/assemble", body=state["assembly_body"]
            )
            state["episode_id"] = assembled["episode"]["id"]
            state["series_id"] = assembled["series"]["id"]
            await self.store.save(key, state)
        state["phase"] = "syncing"
        await self.store.save(key, state)
        series = await self.client.request("GET", "/series/" + state["series_id"])
        bible = series.get("bible") or {
            "characters": [],
            "locations": [],
            "props": [],
            "styles": [],
        }
        characters = bible.setdefault("characters", [])
        speakers = {character["name"]: character["id"] for character in characters}
        existing_ids = {character["id"] for character in characters}
        added = False
        for panel in state["panels"]:
            for dialogue in panel["dialogues"]:
                name = dialogue["speaker"].strip()
                if not name or name in speakers:
                    continue
                speaker_id = "char_diary_" + hashlib.sha256(name.encode("utf-8")).hexdigest()
                while speaker_id in existing_ids:
                    speaker_id += "_label"
                # Mio characters are adult-only; this record supplies a caption identity.
                characters.append({"id": speaker_id, "name": name, "age": 18})
                existing_ids.add(speaker_id)
                speakers[name] = speaker_id
                added = True
        if added:
            await self.client.request(
                "PATCH", "/series/" + state["series_id"], body={"bible": bible}
            )
        state["speaker_ids"] = speakers
        await self.store.save(key, state)
        episode = await self.client.request("GET", "/episodes/" + state["episode_id"])
        current = {p["id"]: p for p in episode["panels"]}
        for panel in state["panels"]:
            body = self._panel_body(panel, state)
            if panel["id"] not in current:
                await self.client.request(
                    "POST", f"/episodes/{state['episode_id']}/panels", body={"panel": body}
                )
            elif panel.get("synced_version") != panel["version"] and panel["status"] == "draft":
                body.pop("id")
                body.pop("order")
                await self.client.request(
                    "PATCH",
                    f"/episodes/{state['episode_id']}/panels/{panel['id']}",
                    body={"changes": body},
                )
            panel["synced_version"] = panel["version"]
            await self.store.save(key, state)

    async def _poll(self, key: str, state: dict) -> bool:
        job = state["job"]
        if not job.get("id"):
            result = await self.client.request(
                "POST", f"/episodes/{state['episode_id']}/render", body=job["body"]
            )
            job["id"] = result["id"]
            await self.store.save(key, state)
        panels = [p for p in state["panels"] if p["number"] in job["numbers"]]
        terminal = await self._sync_panels(state, job["id"], panels)
        if terminal:
            state["last_job"] = state.pop("job")
            if any(
                p["status"] in REVIEW | {"failed", "dependency_blocked"} for p in state["panels"]
            ):
                state["finalize"] = False
            state["phase"] = "idle"
        await self.store.save(key, state)
        return not terminal

    async def _sync_panels(self, state, job_id, panels, *, reviewing=False) -> bool:
        """Read an existing job without ever taking ownership of its dispatch."""
        result = await self.client.request("GET", "/jobs/" + job_id)
        terminal = result["state"] in {"completed", "failed", "canceled", "blocked", "paused"}
        by_panel = {}
        for item in result.get("items", []):
            panel_id = item.get("input", {}).get("meta", {}).get("panel_id")
            by_panel.setdefault(panel_id, []).append(item)
        outcomes = [
            _panel_result(job_id, result["state"], by_panel.get(panel["id"], []))
            for panel in panels
        ]
        # Fetch adopted images before updating anything. A lost GET must not clear a
        # review marker or let an old adopted image stand in for an unfinished result.
        adopted = {}
        if any(status == "completed" for status, _ in outcomes):
            episode = await self.client.request("GET", "/episodes/" + state["episode_id"])
            adopted = {
                take["panel_id"]: take["asset_id"]
                for take in episode.get("takes", [])
                if take.get("status") == "adopted" and not take.get("variant_id")
            }
        for panel, (status, message) in zip(panels, outcomes):
            asset = adopted.get(panel["id"]) if status == "completed" else None
            if (terminal or reviewing) and status == "completed" and not asset:
                status = "awaiting_adoption"
                message = "已出图，请在 Mio 采用画面，再用 /漫记 状态 同步。"
            if reviewing and status in ACTIVE:
                status = "uncertain"
                message = "原任务正在处理，请稍后再查 /漫记 状态。"
            if status in REVIEW:
                panel["review_job_id"] = job_id
            else:
                panel.pop("review_job_id", None)
            if panel["status"] != status or panel.get("error") != message:
                if message:
                    self._feedback(state, f"第 {panel['number']} 幕 {status}：{message}")
                elif reviewing and asset:
                    self._feedback(state, f"第 {panel['number']} 幕已同步采用的画面。")
            panel.update(status=status, error=message, asset_id=asset)
        return terminal

    async def _finish(self, key: str, state: dict) -> bool:
        if not state.get("template_done"):
            if self.config["capture"]["save_as_storyboard_template"]:
                await self.client.request(
                    "PATCH",
                    "/workshop/storyboards/" + state["storyboard_id"],
                    body={
                        "panels": [
                            self._panel_body(p, state, template=True) for p in state["panels"]
                        ]
                    },
                )
            else:
                try:
                    await self.client.request("DELETE", "/episodes/" + state["storyboard_id"])
                except ClientError as exc:
                    if exc.status != 404:
                        raise
            state["template_done"] = True
            await self.store.save(key, state)
        mode = state["delivery_mode"]
        if mode in {"html", "both"} and not state.get("html_sent"):
            if not state.get("export_job"):
                if not state.get("export_intent"):
                    state["export_intent"] = {
                        "episode_id": state["episode_id"],
                        "template_id": self.config["mio"]["default_html_template"],
                        "idempotency_key": "diary-export-" + state["batch"],
                    }
                state["phase"] = "exporting"
                await self.store.save(key, state)
                exported = await self.delivery.export_html(**state["export_intent"])
                state["export_job"] = exported["id"]
                await self.store.save(key, state)
            export = await self.client.request("GET", "/jobs/" + state["export_job"])
            if export["state"] != "completed":
                if export["state"] in {"failed", "canceled", "blocked", "paused"}:
                    raise ValueError("HTML 导出任务未完成，请在 Mio 核对")
                return True
            path = await self.delivery.download_export(state["export_job"])
            state["phase"] = "delivering"
            await self.store.save(key, state)
            await self.delivery.send_html(state["umo"], path)
            state["html_sent"] = True
            state["phase"] = "exporting"
            await self.store.save(key, state)
        if mode in {"forward", "both"} and not state.get("frames_sent"):
            state["phase"] = "delivering"
            await self.store.save(key, state)

            async def progress(delivered_panel_ids, rejected_panel_ids):
                state["delivered_panel_ids"] = list(delivered_panel_ids)
                state["rejected_panel_ids"] = list(rejected_panel_ids)
                await self.store.save(key, state)

            await self.delivery.send_frames(
                state["umo"],
                state["episode_id"],
                state["panels"],
                state["platform"],
                state["self_id"],
                state["panels"][0]["title"],
                delivered_panel_ids=state.get("delivered_panel_ids", []),
                on_progress=progress,
            )
            state["delivered_panel_ids"] = [p["id"] for p in state["panels"]]
            state["rejected_panel_ids"] = []
            state["frames_sent"] = True
            await self.store.save(key, state)
        for panel in state["panels"]:
            state["history"].append(
                {
                    "id": f"h_{state['next_history']:02d}",
                    "title": panel["title"],
                    "asset_id": panel["asset_id"],
                    "episode_id": state["episode_id"],
                    "panel_id": panel["id"],
                }
            )
            state["next_history"] += 1
        state["history"] = state["history"][-60:]
        for field in (
            "episode_id",
            "series_id",
            "storyboard_id",
            "assembly_body",
            "export_job",
            "export_intent",
            "html_sent",
            "frames_sent",
            "delivered_panel_ids",
            "rejected_panel_ids",
            "layout_done",
            "polished",
            "last_job",
            "template_done",
            "speaker_ids",
        ):
            state.pop(field, None)
        state.update(panels=[], next_number=1, batch=uuid.uuid4().hex, phase="idle", finalize=False)
        await self.store.save(key, state)
        return False

    async def _pump(self, key: str) -> None:
        """Run one durable conversation driver, yielding the lock between poll requests.

        Args:
            key: Persisted conversation identity including the bot self ID.
        """
        async with self.semaphore:
            while not self.stopping:
                waiting = False
                try:
                    async with self._lock(key):
                        state = await self.store.load(key)
                        if not state or state["phase"] == "uncertain":
                            return
                        if not self._allowed(state):
                            return
                        if state.get("job"):
                            waiting = await self._poll(key, state)
                        elif (
                            state["panels"]
                            and all(p["status"] == "completed" for p in state["panels"])
                            and state["finalize"]
                        ):
                            waiting = await self._finish(key, state)
                            if not waiting:
                                return
                        else:
                            drafts = [
                                p
                                for p in state["panels"]
                                if p["status"] == "draft"
                                and (p.get("render_requested") or state["finalize"])
                            ]
                            if not drafts:
                                return
                            await self._materialize(key, state)
                            if not state["finalize"]:
                                by_number = {p["number"]: p for p in state["panels"]}
                                drafts = [
                                    p
                                    for p in drafts
                                    if all(
                                        by_number[n]["status"] == "completed"
                                        for n in p["refs"]["ref_panels"]
                                    )
                                ]
                                drafts = drafts[:1]
                            if not drafts:
                                return
                            receipt = (
                                "diary-render-"
                                + state["batch"]
                                + "-"
                                + "-".join(f"{p['number']}v{p['version']}" for p in drafts)
                            )
                            if not await self.store.reserve(
                                receipt,
                                len(drafts) * self.config["mio"]["candidates"],
                                self.config["permissions"]["daily_image_quota"],
                            ):
                                raise ValueError("已达到插件日出图配额，草稿保留")
                            state["job"] = {
                                "id": None,
                                "numbers": [p["number"] for p in drafts],
                                "body": {
                                    "panel_ids": [p["id"] for p in drafts],
                                    "adopt_first": True,
                                    "adopt_replace": True,
                                    "candidates": self.config["mio"]["candidates"],
                                    "idempotency_key": receipt,
                                },
                            }
                            for panel in drafts:
                                panel["status"] = "queued"
                            state["phase"] = "rendering"
                            await self.store.save(key, state)
                            waiting = await self._poll(key, state)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    async with self._lock(key):
                        state = await self.store.load(key)
                        if state:
                            if isinstance(exc, DeliveryError):
                                confirmed = set(state.get("delivered_panel_ids", []))
                                confirmed.update(exc.delivered_panel_ids)
                                rejected = set(state.get("rejected_panel_ids", []))
                                rejected.update(exc.rejected_panel_ids)
                                state["delivered_panel_ids"] = [
                                    p["id"] for p in state["panels"] if p["id"] in confirmed
                                ]
                                state["rejected_panel_ids"] = [
                                    p["id"]
                                    for p in state["panels"]
                                    if p["id"] in rejected - confirmed
                                ]
                            if state["phase"] in {"creating_storyboard", "delivering"}:
                                state["phase"] = "uncertain"
                            elif (
                                state.get("job")
                                and not state["job"].get("id")
                                and isinstance(exc, ClientError)
                                and 400 <= exc.status < 500
                                and not exc.uncertain
                            ):
                                numbers = state["job"]["numbers"]
                                for panel in state["panels"]:
                                    if panel["number"] in numbers:
                                        panel.update(
                                            status="failed",
                                            error="Mio 拒绝了出图请求，请检查工作流、节点与参考输入后修稿",
                                        )
                                state.pop("job")
                                state.update(finalize=False, phase="idle")
                            elif (
                                not state.get("job")
                                and not state.get("export_job")
                                and not state.get("export_intent")
                                and not (
                                    state["phase"] == "assembling" and state.get("assembly_body")
                                )
                            ):
                                state["finalize"] = False
                            self._feedback(
                                state,
                                str(exc)
                                if isinstance(exc, ValueError)
                                else "Mio 后台处理失败，请检查连接与任务状态；已保留进度，未盲目重发。",
                            )
                            await self.store.save(key, state)
                    log.warning(
                        "Mio Diary background processing stopped; durable progress retained"
                    )
                    return
                if waiting:
                    await asyncio.sleep(1)
