"""Bounded asynchronous transport for Mio's public API v2."""

from __future__ import annotations

import asyncio
import json
import os
import re
import uuid
from pathlib import Path
from urllib.parse import unquote, urlsplit

import aiohttp

MAX_JSON = 16 * 1024**2
MAX_FILE = 64 * 1024**2


class ClientError(RuntimeError):
    """Expose only public-safe errors, never transport URLs or credentials."""

    def __init__(self, message: str, *, status: int = 0, uncertain: bool = False):
        super().__init__(message)
        self.status = status
        self.uncertain = uncertain


class Client:
    """Use one configured origin and never follow credential-bearing redirects."""

    def __init__(self, config: dict):
        config = config.get("mio", config)
        raw = str(config.get("base_url") or "http://127.0.0.1:8788").strip().rstrip("/")
        try:
            parts = urlsplit(raw)
            if (
                parts.scheme not in {"http", "https"}
                or not parts.hostname
                or parts.username
                or parts.password
                or parts.query
                or parts.fragment
                or parts.port == 0
                or re.search(r"[\\\x00-\x20\x7f]", raw)
            ):
                raise ValueError
            root = parts.path.rstrip("/")
            if root.endswith("/api/v2"):
                root = root[:-7]
            self.base_url = f"{parts.scheme}://{parts.netloc}{root}/api/v2"
            self._url("/meta")
        except (ValueError, UnicodeError):
            raise ClientError("Mio 地址无效，请配置无账号和查询参数的 HTTP 地址") from None
        env_name = str(config.get("token_env") or "").strip()
        self._token = str(
            (os.environ.get(env_name) if env_name else None) or config.get("token") or ""
        )
        if self._token and not re.fullmatch(r"mio_[A-Za-z0-9_-]+", self._token):
            raise ClientError("Mio 令牌格式无效")
        self.timeout = max(5.0, min(float(config.get("timeout_seconds", 60)), 300))
        self.session: aiohttp.ClientSession | None = None

    def _url(self, path: str) -> str:
        if (
            not isinstance(path, str)
            or not path.startswith("/")
            or not path.isascii()
            or "//" in path
            or re.search(r"[?#\\\x00-\x20\x7f]", path)
        ):
            raise ClientError("Mio API 路径无效")
        for segment in path.split("/"):
            try:
                decoded = unquote(segment, errors="strict")
            except UnicodeError:
                raise ClientError("Mio API 路径无效") from None
            if (
                decoded in {".", ".."}
                or re.search(r"[/\\%\x00-\x1f\x7f]", decoded)
                or re.search(r"%(?![0-9a-fA-F]{2})", segment)
            ):
                raise ClientError("Mio API 路径无效")
        return self.base_url + path

    async def _session(self) -> aiohttp.ClientSession:
        if self.session is None or self.session.closed:
            self.session = aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=self.timeout), trust_env=False
            )
        return self.session

    async def request(self, method: str, path: str, body=None, params=None):
        """Send once; callers retain idempotency keys before mutating requests.

        Args:
            method: HTTP method.
            path: API-relative path without a query or origin.
            body: JSON request value, or None.
            params: Query values.

        Returns:
            Decoded JSON response, or None for an empty response.

        Raises:
            ClientError: A public-safe validation, service, or transport error.
        """
        url = self._url(path)
        session = await self._session()
        headers = {"Authorization": f"Bearer {self._token}", "Accept": "application/json"}
        try:
            async with session.request(
                method, url, json=body, params=params, headers=headers, allow_redirects=False
            ) as response:
                if not 200 <= response.status < 300:
                    raise ClientError(
                        f"Mio 请求未完成（HTTP {response.status}），请检查权限、参数和服务状态",
                        status=response.status,
                        uncertain=method.upper() != "GET" and response.status >= 500,
                    )
                data = bytearray()
                async for chunk in response.content.iter_chunked(65536):
                    data.extend(chunk)
                    if len(data) > MAX_JSON:
                        raise ClientError("Mio 响应过大", uncertain=method.upper() != "GET")
                return json.loads(data) if data else None
        except ClientError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, UnicodeError, ValueError):
            raise ClientError(
                "与 Mio 通信中断，请先核对已有任务，避免重复提交",
                uncertain=method.upper() != "GET",
            ) from None

    async def upload_asset(self, data: bytes, filename: str) -> dict:
        """Upload image bytes using Mio's raw-body asset endpoint.

        Args:
            data: Verified image bytes.
            filename: Display-only filename.

        Returns:
            Asset metadata containing its ID.

        Raises:
            ClientError: Upload failed or returned invalid metadata.
        """
        if not data or len(data) > MAX_FILE:
            raise ClientError("参考图为空或超过 64 MB")
        session = await self._session()
        try:
            async with session.post(
                self._url("/assets"),
                data=data,
                params={"filename": Path(filename).name},
                headers={"Authorization": f"Bearer {self._token}", "Content-Type": "image/png"},
                allow_redirects=False,
            ) as response:
                if not 200 <= response.status < 300:
                    raise ClientError(
                        f"参考图上传失败（HTTP {response.status}）", status=response.status
                    )
                raw = bytearray()
                async for chunk in response.content.iter_chunked(16384):
                    raw.extend(chunk)
                    if len(raw) > 65536:
                        raise ClientError("Mio 上传响应过大")
                asset = json.loads(raw)
                if not isinstance(asset, dict) or not isinstance(asset.get("id"), str):
                    raise ClientError("Mio 未返回参考图编号")
                return asset
        except ClientError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, UnicodeError):
            raise ClientError("参考图上传中断") from None

    async def download(self, method: str, path: str, target: Path, body=None, params=None) -> Path:
        """Atomically download bounded bytes into a caller-owned cache path.

        Args:
            method: HTTP method.
            path: API-relative path.
            target: Destination in the plugin's data directory.
            body: Optional JSON request.
            params: Optional query values.

        Returns:
            Complete destination path.

        Raises:
            ClientError: Download failed, was empty, or exceeded the byte limit.
        """
        url = self._url(path)
        target = Path(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = target.with_name(target.name + f".{uuid.uuid4().hex}.part")
        session = await self._session()
        try:
            async with session.request(
                method,
                url,
                json=body,
                params=params,
                headers={"Authorization": f"Bearer {self._token}"},
                allow_redirects=False,
            ) as response:
                if not 200 <= response.status < 300:
                    raise ClientError(
                        f"Mio 文件暂不可用（HTTP {response.status}）", status=response.status
                    )
                if response.content_length and response.content_length > MAX_FILE:
                    raise ClientError("Mio 文件超过 64 MB，请在绘页下载")
                size = 0
                with partial.open("wb") as output:
                    async for chunk in response.content.iter_chunked(65536):
                        size += len(chunk)
                        if size > MAX_FILE:
                            raise ClientError("Mio 文件超过 64 MB，请在绘页下载")
                        output.write(chunk)
                if not size:
                    raise ClientError("Mio 返回空文件")
                partial.replace(target)
                return target
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError):
            raise ClientError("Mio 文件下载中断，请稍后重试") from None
        finally:
            partial.unlink(missing_ok=True)

    async def close(self):
        if self.session is not None and not self.session.closed:
            await self.session.close()
