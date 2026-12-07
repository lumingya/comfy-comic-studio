"""Collect only configured avatars and image components attached to an event."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import re
import socket
import warnings
from io import BytesIO
from pathlib import Path
from urllib.parse import unquote, urlsplit
from urllib.request import url2pathname

import aiohttp
from PIL import Image, UnidentifiedImageError

MAX_IMAGE = 16 * 1024**2
MAX_PIXELS = 32_000_000
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
QQ = re.compile(r"[0-9]{1,20}\Z", re.ASCII)
ASSET = re.compile(r"[A-Za-z0-9_-]{1,160}\Z", re.ASCII)


class MediaError(ValueError):
    """A public-safe reference collection failure."""


class PublicResolver(aiohttp.abc.AbstractResolver):
    """Validate and pin resolved IPs at the actual connection boundary."""

    async def resolve(self, host, port=0, family=socket.AF_INET):
        records = await asyncio.get_running_loop().getaddrinfo(
            host, port, family=family, type=socket.SOCK_STREAM
        )
        if not records or any(not ipaddress.ip_address(r[4][0]).is_global for r in records):
            raise OSError("Private image endpoint rejected")
        return [
            {
                "hostname": host,
                "host": r[4][0],
                "port": port,
                "family": r[0],
                "proto": 0,
                "flags": 0,
            }
            for r in records
        ]

    async def close(self):
        pass


def normalize_image(data: bytes) -> bytes:
    """Validate pixels and canonicalize the first frame for content deduplication.

    Args:
        data: Bounded attachment bytes.

    Returns:
        A static PNG containing the first image frame.

    Raises:
        MediaError: The image is invalid, unsupported, or too large.
    """
    if not data or len(data) > MAX_IMAGE:
        raise MediaError("参考图为空或超过 16 MB")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(data)) as image:
                if image.format not in {"PNG", "JPEG", "WEBP", "GIF", "BMP"}:
                    raise MediaError("参考图格式不受支持")
                if image.width * image.height > MAX_PIXELS:
                    raise MediaError("参考图像素过大")
                image.seek(0)
                output = BytesIO()
                image.convert("RGBA").save(output, format="PNG")
                result = output.getvalue()
                if len(result) > MAX_IMAGE:
                    raise MediaError("参考图解码后超过 16 MB")
                return result
    except (
        UnidentifiedImageError,
        OSError,
        ValueError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ):
        raise MediaError("无法读取参考图，请使用静态 PNG、JPEG 或 WebP") from None


class Media:
    def __init__(self, client, data_dir: Path):
        self.client = client
        self.data_dir = Path(data_dir)
        self.session: aiohttp.ClientSession | None = None

    async def _fetch(self, value: str) -> bytes:
        """Fetch verified public HTTP images; redirects remain forbidden.

        Args:
            value: URL from a trusted event component or a configured avatar.

        Returns:
            Bounded response bytes.

        Raises:
            MediaError: The URL or received image violates attachment bounds.
        """
        try:
            parts = urlsplit(value)
            if (
                parts.scheme not in {"http", "https"}
                or not parts.hostname
                or parts.username
                or parts.password
                or parts.port not in {None, 80, 443}
                or re.search(r"[\\\x00-\x20\x7f]", value)
            ):
                raise ValueError
            try:
                ip = ipaddress.ip_address(parts.hostname)
            except ValueError:
                ip = None
            if ip is not None and not ip.is_global:
                raise ValueError
        except (ValueError, UnicodeError):
            raise MediaError("参考图地址不受支持") from None
        if self.session is None or self.session.closed:
            self.session = aiohttp.ClientSession(
                connector=aiohttp.TCPConnector(resolver=PublicResolver()),
                trust_env=False,
                timeout=aiohttp.ClientTimeout(total=30),
            )
        try:
            async with self.session.get(value, allow_redirects=False, proxy=None) as response:
                if response.status != 200:
                    raise MediaError("参考图暂不可用，请重新发送图片")
                if response.content_length and response.content_length > MAX_IMAGE:
                    raise MediaError("参考图超过 16 MB")
                data = bytearray()
                async for chunk in response.content.iter_chunked(65536):
                    data.extend(chunk)
                    if len(data) > MAX_IMAGE:
                        raise MediaError("参考图超过 16 MB")
                return bytes(data)
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError):
            raise MediaError("参考图下载失败，请重新发送图片") from None

    async def _component_bytes(self, component) -> bytes:
        value = getattr(component, "url", None)
        if not value:
            value = getattr(component, "file_", None) or getattr(component, "file", None)
        if not isinstance(value, str) or not value:
            raise MediaError("消息图片没有可用内容")
        if value.startswith(("http://", "https://")):
            return await self._fetch(value)
        if value.startswith("base64://"):
            if len(value) > MAX_IMAGE * 4 // 3 + 64:
                raise MediaError("消息图片超过 16 MB")
            try:
                return base64.b64decode(value[9:], validate=True)
            except ValueError:
                raise MediaError("消息图片编码无效") from None
        parts = urlsplit(value)
        if parts.scheme == "file":
            if parts.netloc not in {"", "localhost"}:
                raise MediaError("不读取网络共享图片")
            value = url2pathname(unquote(parts.path))
        local = Path(value).resolve()
        roots = [self.data_dir.resolve()]
        try:
            from astrbot.core.utils.astrbot_path import get_astrbot_data_path

            roots.append(Path(get_astrbot_data_path()).resolve())
        except ImportError:
            pass
        if not any(local.is_relative_to(root) for root in roots):
            raise MediaError("只读取 AstrBot 数据目录中的消息图片")
        if not local.is_file() or local.stat().st_size > MAX_IMAGE:
            raise MediaError("消息图片不存在或超过 16 MB")
        return await asyncio.to_thread(local.read_bytes)

    async def collect(self, event, refs: dict, history: dict, persona: dict) -> list[dict]:
        """Resolve references in stable order and upload unique static images.

        Args:
            event: The current platform event, never an AI-created event.
            refs: Validated archive protocol references, without URLs or paths.
            history: Session-isolated short IDs mapped to generated asset metadata.
            persona: Administrator-configured visual profile.

        Returns:
            Ordered dictionaries with asset_id, label, and sha256.

        Raises:
            MediaError: A requested reference is missing or invalid.
        """
        from astrbot.api.message_components import File, Reply
        from astrbot.api.message_components import Image as CompImage

        candidates: list[tuple[str, str | bytes, str | None]] = []
        for short_id in refs.get("ref_history_ids", []):
            record = history.get(short_id)
            if not record or not ASSET.fullmatch(str(record.get("asset_id", ""))):
                raise MediaError("引用的历史画面不存在，请重新查询历史")
            asset = record["asset_id"]
            cache = self.data_dir / "references" / f"{asset}.png"
            await self.client.download("GET", f"/assets/{asset}", cache)
            candidates.append(
                (f"历史 {short_id}", await asyncio.to_thread(cache.read_bytes), asset)
            )
        platform = event.get_platform_name()
        if any(not QQ.fullmatch(str(qq)) for qq in refs.get("referer_qqs", [])):
            raise MediaError("QQ 号必须为 ASCII 十进制数字")
        if platform == "aiocqhttp":
            qqs = [(str(qq), f"QQ {qq} 头像") for qq in refs.get("referer_qqs", [])]
            if refs.get("use_sender_avatar"):
                qqs.append((str(event.get_sender_id()), "发送者头像"))
            if refs.get("use_bot_avatar"):
                qqs.append((str(event.get_self_id()), "Bot 头像"))
            for qq, label in qqs:
                if not QQ.fullmatch(qq):
                    raise MediaError("QQ 号必须为 ASCII 十进制数字")
                candidates.append((label, f"https://q.qlogo.cn/g?b=qq&s=0&nk={qq}", None))
        avatar = persona.get("default_avatar_qq_or_asset")
        if isinstance(avatar, str) and avatar:
            if QQ.fullmatch(avatar):
                if platform == "aiocqhttp":
                    candidates.append(
                        ("人设头像", f"https://q.qlogo.cn/g?b=qq&s=0&nk={avatar}", None)
                    )
            elif ASSET.fullmatch(avatar):
                cache = self.data_dir / "references" / f"{avatar}.png"
                await self.client.download("GET", f"/assets/{avatar}", cache)
                candidates.append(("人设参考图", await asyncio.to_thread(cache.read_bytes), avatar))
            else:
                raise MediaError("人设头像需为 QQ 号或 Mio 素材编号")
        chains = {"current_message": event.get_messages(), "replied_message": []}
        for component in chains["current_message"]:
            if isinstance(component, Reply):
                chains["replied_message"].extend(component.chain or [])
        for source in ("current_message", "replied_message"):
            if source not in refs.get("message_image_sources", []):
                continue
            for component in chains[source]:
                if isinstance(component, CompImage) or (
                    isinstance(component, File)
                    and Path(component.name or "").suffix.lower() in IMAGE_SUFFIXES
                ):
                    candidates.append(
                        (
                            "当前消息图片" if source == "current_message" else "引用消息图片",
                            await self._component_bytes(component),
                            None,
                        )
                    )
        out, seen = [], set()
        for label, content, existing in candidates:
            data = await self._fetch(content) if isinstance(content, str) else content
            data = await asyncio.to_thread(normalize_image, data)
            digest = hashlib.sha256(data).hexdigest()
            if digest in seen:
                continue
            seen.add(digest)
            asset = (
                existing or (await self.client.upload_asset(data, f"diary-{digest[:16]}.png"))["id"]
            )
            out.append({"asset_id": asset, "label": label, "sha256": digest})
        return out

    async def close(self):
        if self.session is not None and not self.session.closed:
            await self.session.close()
