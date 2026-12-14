"""Export adopted Mio panels and deliver bounded files or forward bundles."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable, Iterable
from pathlib import Path

from .client import ClientError
from .protocol import strip_blocks

try:
    from aiocqhttp.exceptions import ActionFailed

    DEFINITE_REJECTIONS = (ActionFailed,)
except ImportError:
    DEFINITE_REJECTIONS = ()

SAFE_ID = re.compile(r"[A-Za-z0-9_-]{1,160}\Z", re.ASCII)


class DeliveryError(RuntimeError):
    """A delivery failure that can be shown without exposing connection secrets."""

    def __init__(
        self,
        message: str,
        *,
        uncertain: bool = False,
        sent_frames: int = 0,
        delivered_panel_ids: Iterable[str] = (),
        rejected_panel_ids: Iterable[str] = (),
    ):
        super().__init__(message)
        self.uncertain = uncertain
        self.sent_frames = sent_frames
        self.delivered_panel_ids = list(dict.fromkeys(delivered_panel_ids))
        self.rejected_panel_ids = list(dict.fromkeys(rejected_panel_ids))


class Delivery:
    def __init__(self, context, client, data_dir: Path, config: dict):
        self.context = context
        self.client = client
        self.data_dir = Path(data_dir)
        self.config = config.get("mio", config)

    async def _send(self, umo: str, chain: list, *, sent_frames: int = 0) -> bool:
        """Distinguish confirmed rejection from a lost platform acknowledgement.

        Args:
            umo: Persisted destination conversation.
            chain: Components to submit once to the platform.
            sent_frames: Frames positively acknowledged before this submission.

        Returns:
            True for acceptance, or False for an explicit rejection before fallback.

        Raises:
            DeliveryError: The adapter raised or returned no definite acknowledgement.
                The request may have been accepted, so callers must not resend it.
        """
        from astrbot.api.event import MessageChain

        try:
            accepted = await self.context.send_message(umo, MessageChain(chain=chain))
        except DEFINITE_REJECTIONS:
            # OneBot returns status=failed before raising this concrete exception.
            # Our Nodes, file, and plain chains each submit one atomic message.
            return False
        except Exception:
            # Adapter exceptions can follow acceptance and contain private payloads.
            raise DeliveryError(
                "平台发送结果待核对，未自动重发；请先核对群聊，再明确恢复交付。",
                uncertain=True,
                sent_frames=sent_frames,
            ) from None
        if accepted is True:
            return True
        if accepted is False:
            return False
        raise DeliveryError(
            "平台未返回明确发送回执，未自动重发；请先核对群聊，再明确恢复交付。",
            uncertain=True,
            sent_frames=sent_frames,
        )

    async def send_text(self, umo: str, text: str, *, sent_frames: int = 0) -> bool:
        from astrbot.api.message_components import Plain

        return await self._send(umo, [Plain(strip_blocks(text))], sent_frames=sent_frames)

    async def export_html(self, episode_id: str, template_id: str, idempotency_key: str) -> dict:
        """Submit an export, leaving persistent polling to the service.

        Args:
            episode_id: Episode whose adopted panels will be exported.
            template_id: User-selected template, or empty for Mio's default.
            idempotency_key: Durable service-owned export identity.

        Returns:
            Mio export job metadata.

        Raises:
            DeliveryError: The export did not return a valid job.
        """
        if not SAFE_ID.fullmatch(episode_id):
            raise DeliveryError("画册编号无效")
        body = {
            "episode_ids": [episode_id],
            "idempotency_key": idempotency_key,
            "lettered": False,
            "show_captions": True,
            "show_prompts": False,
        }
        if template_id:
            body["template_id"] = template_id
        job = await self.client.request("POST", "/export/jobs/album", body)
        if not isinstance(job, dict) or not SAFE_ID.fullmatch(str(job.get("id", ""))):
            raise DeliveryError("Mio 未返回导出任务编号")
        return job

    async def download_export(self, job_id: str) -> Path:
        if not SAFE_ID.fullmatch(job_id):
            raise DeliveryError("导出编号无效")
        return await self.client.download(
            "GET", f"/export/jobs/{job_id}/file", self.data_dir / "exports" / f"diary-{job_id}.html"
        )

    async def send_html(self, umo: str, path: Path):
        from astrbot.api.message_components import File

        path = Path(path)
        max_bytes = max(1024, min(int(self.config.get("max_file_mb", 45)), 64) * 1024**2)
        if not path.is_file() or path.stat().st_size > max_bytes:
            await self.send_text(umo, "成品文件不存在或超过平台发送上限，可在 Mio 绘页中下载。")
            raise DeliveryError("HTML 文件超过发送上限或缓存已失效")
        if not await self._send(umo, [File(name=path.name, file=str(path))]):
            await self.send_text(umo, "平台未接收 HTML 文件，可在 Mio 绘页中下载。")
            raise DeliveryError("平台未接收 HTML 文件")

    async def send_frames(
        self,
        umo: str,
        episode_id: str,
        panels: list[dict],
        platform: str = "",
        self_id: str = "",
        title: str = "漫记",
        *,
        delivered_panel_ids: Iterable[str] = (),
        on_progress: Callable[[list[str], list[str]], Awaitable[None]] | None = None,
    ) -> int:
        """Send original panels in bounded forward batches, then plain fallbacks.

        Args:
            umo: Persisted original unified message origin.
            episode_id: Mio episode ID.
            panels: Panel rows with mio_panel_id (or id), dialogues, and title.
            platform: Persisted adapter name.
            self_id: Actual originating bot identity.
            title: Human-readable work title.
            delivered_panel_ids: Earlier positively acknowledged frames to skip.
            on_progress: Persist complete receipt ID lists before another submission.

        Returns:
            Count of newly accepted frames.

        Raises:
            DeliveryError: Some frames could not be delivered. If uncertain is true,
                no fallback was attempted after a missing acknowledgement;
                delivered_panel_ids includes all confirmed IDs, including earlier calls;
                rejected_panel_ids records final explicit refusals, not lost acks.
        """
        from astrbot.api.message_components import Image, Plain

        forward = platform == "aiocqhttp"
        if forward:
            try:
                from astrbot.api.message_components import Node, Nodes
            except ImportError:
                # Missing components prove no forward submission was made.
                forward = False

        title = strip_blocks(str(title))
        if not SAFE_ID.fullmatch(episode_id):
            raise DeliveryError("画册编号无效")
        batch_limit = max(1, min(int(self.config.get("forward_batch_size", 6)), 10))
        batch_bytes = max(1024, min(int(self.config.get("forward_max_mb", 12)), 40) * 1024**2)
        known = set(delivered_panel_ids)
        delivered = list(
            dict.fromkeys(
                panel_id
                for panel in panels
                if (panel_id := str(panel.get("mio_panel_id") or panel.get("id") or "")) in known
                and SAFE_ID.fullmatch(panel_id)
            )
        )
        rejected = []

        async def checkpoint():
            if on_progress is not None:
                # Copies prevent later local updates from changing a pending save.
                try:
                    await on_progress(delivered.copy(), rejected.copy())
                except Exception:
                    # The platform already answered, but durable progress is unknown.
                    # Preserve the receipts for the service's recovery save and stop.
                    raise DeliveryError(
                        "交付回执保存失败，未继续发送；请核对群聊后明确恢复交付。",
                        uncertain=True,
                        sent_frames=sent,
                        delivered_panel_ids=delivered,
                        rejected_panel_ids=rejected,
                    ) from None

        frames, failures = [], []
        for ordinal, panel in enumerate(panels, 1):
            number = panel.get("number", ordinal)
            if not isinstance(number, int) or isinstance(number, bool) or number < 1:
                number = ordinal
            panel_id = str(panel.get("mio_panel_id") or panel.get("id") or "")
            if panel_id in delivered:
                continue
            if not SAFE_ID.fullmatch(panel_id):
                failures.append(number)
                continue
            path = self.data_dir / "images" / f"{episode_id}-{panel_id}.png"
            try:
                await self.client.download(
                    "GET",
                    f"/episodes/{episode_id}/panels/{panel_id}/image",
                    path,
                    params={"width": 1280},
                )
                size = path.stat().st_size
                if size > batch_bytes:
                    failures.append(number)
                    continue
            except (ClientError, OSError):
                failures.append(number)
                continue
            caption = f"第 {number} 幕 · {panel.get('title') or ''}"
            for dialogue in panel.get("dialogues") or []:
                if isinstance(dialogue, dict) and dialogue.get("text"):
                    speaker = str(dialogue.get("speaker") or "")
                    caption += f"\n{speaker + '：' if speaker else ''}{dialogue['text']}"
            caption = strip_blocks(caption)
            if len(caption) > 1800:
                caption = caption[:1800] + "\n…完整台词可在 Mio 绘页阅读。"
            frames.append((number, path, size, caption, panel_id))
        batches, batch, size = [], [], 0
        for frame in frames:
            if batch and (len(batch) >= batch_limit or size + frame[2] > batch_bytes):
                batches.append(batch)
                batch, size = [], 0
            batch.append(frame)
            size += frame[2]
        if batch:
            batches.append(batch)
        sent = 0
        try:
            for batch in batches:
                pairs = [[Plain(frame[3]), Image.fromFileSystem(str(frame[1]))] for frame in batch]
                accepted = False
                if forward:
                    sender_id = (
                        self_id if re.fullmatch(r"[0-9]{1,20}", self_id, re.ASCII) else "10000"
                    )
                    nodes = [Node(content=[Plain(title)], name="Mio 漫记", uin=sender_id)]
                    nodes.extend(
                        Node(content=pair, name="Mio 漫记", uin=sender_id) for pair in pairs
                    )
                    accepted = await self._send(umo, [Nodes(nodes=nodes)], sent_frames=sent)
                else:
                    chain = [Plain(title)] + [component for pair in pairs for component in pair]
                    accepted = await self._send(umo, chain, sent_frames=sent)
                if accepted:
                    sent += len(batch)
                    delivered.extend(frame[4] for frame in batch)
                    await checkpoint()
                    continue
                # Explicit batch refusal permits a one-frame fallback. Only a refused
                # fallback is a final rejection; an accepted fallback is confirmed.
                for frame, pair in zip(batch, pairs):
                    if await self._send(umo, pair, sent_frames=sent):
                        sent += 1
                        delivered.append(frame[4])
                    else:
                        failures.append(frame[0])
                        rejected.append(frame[4])
                    await checkpoint()
            if failures:
                await self.send_text(
                    umo,
                    f"已发送 {sent} 幕；第 {','.join(map(str, failures))} 幕未发送（超限或平台拒收），"
                    "可在 Mio 绘页下载成品。",
                    sent_frames=sent,
                )
                raise DeliveryError(f"有 {len(failures)} 幕未完成图片交付", sent_frames=sent)
        except DeliveryError as error:
            error.delivered_panel_ids = delivered.copy()
            error.rejected_panel_ids = rejected.copy()
            raise
        return sent

    async def deliver(
        self,
        umo: str,
        episode_id: str,
        panels: list[dict],
        mode: str,
        platform: str = "",
        self_id: str = "",
        title: str = "漫记",
    ):
        """Convenience entry point for nonpersistent callers.

        Args:
            umo: Original session.
            episode_id: Generated episode.
            panels: Adopted panels.
            mode: html, forward, or both.
            platform: Adapter name.
            self_id: Originating bot.
            title: Work title.

        Raises:
            DeliveryError: Mio could not finish exporting or the platform rejected output.
        """
        if mode not in {"html", "forward", "both"}:
            raise DeliveryError("交付方式需为 html、forward 或 both")
        if mode in {"html", "both"}:
            job = await self.export_html(
                episode_id,
                str(self.config.get("default_html_template") or ""),
                f"diary-html-{episode_id}",
            )
            for _ in range(240):
                if job.get("state") == "completed":
                    break
                if job.get("state") in {"failed", "canceled", "blocked", "paused"}:
                    raise DeliveryError("Mio HTML 导出未完成，请在绘页查看任务")
                await asyncio.sleep(1)
                job = await self.client.request("GET", f"/jobs/{job['id']}")
            else:
                raise DeliveryError("Mio HTML 导出仍在后台进行")
            await self.send_html(umo, await self.download_export(job["id"]))
        if mode in {"forward", "both"}:
            await self.send_frames(umo, episode_id, panels, platform, self_id, title)
