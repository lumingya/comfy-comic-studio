"""Cloud image channels (出图渠道) beside the default chat-completions image route.

Every channel exposes the same ``generate_image(prompt, refs, models=None, timeout, retries)``
→ ``(bytes, Reply)`` as :class:`llm.Client`, so :class:`pipeline.cloud.CloudRenderer` and the
``cloud.render`` executor work unchanged. Failures carry a category, HTTP status and
delivery evidence for the retry rules on the submitted job.

Kinds (registry point ``cloud_adapter``; extensions can add more):

* ``chat_image`` – the configured LLM proxy (chat completions with image output).
* ``openai_images`` – ``/images/generations``, or ``/images/edits`` when references are given.
* ``novelai`` – ``/ai/generate-image`` (V3 and V4/V4.5 prompt formats, reference images).
"""

from __future__ import annotations

import base64
import copy
import io
import json
import re
import time
import zipfile
from typing import Any

import httpx
from pydantic import Field, field_validator

from .. import cloud_errors as CE
from .. import http_operation as HTTP
from .. import llm as L
from ..cloud_options import json_value, validate_options
from ..models import StrictModel
from ..registry import Contribution
from ..retry_policy import RetryPolicy
from . import cloud_request as CR

NOVELAI_BASE = "https://image.novelai.net"
MAX_EXTRA_OPTIONS_BYTES = 32 * 1024
SECRET_SCHEMA_VALUE = re.compile(
    r"(?i)(\b(?:api[_-]?key|access[_-]?token|token|secret|password|authorization|bearer)\b"
    r"\s*(?:is\s+|[:=]\s*)\S+)"
)


def _json_object(value: object) -> bool:
    return json_value(value)


def validate_cloud_adapter_metadata(meta: dict) -> dict:
    """Validate the small, public descriptor shared by built-in and extension channels."""
    capabilities = meta.get("capabilities", [])
    if (
        not isinstance(capabilities, list)
        or len(capabilities) > 32
        or any(not isinstance(item, str) or not item or len(item) > 64 for item in capabilities)
        or len(capabilities) != len(set(capabilities))
    ):
        raise ValueError("cloud_adapter capabilities must be a short list of unique names")
    schema = meta.get("schema", {})
    if not isinstance(schema, dict) or not _json_object(schema):
        raise ValueError("cloud_adapter schema must be a JSON object")
    if (
        len(json.dumps(schema, ensure_ascii=False, allow_nan=False).encode("utf-8"))
        > MAX_EXTRA_OPTIONS_BYTES
    ):
        raise ValueError("cloud_adapter schema is too large")
    flags = {}
    for key in ("supports_reference", "supports_negative", "supports_seed"):
        value = meta.get(key)
        if value is not None and type(value) is not bool:
            raise ValueError(f"cloud_adapter {key} must be a boolean or omitted")
        flags[key] = value
    return {"capabilities": list(capabilities), "schema": copy.deepcopy(schema), **flags}


def public_cloud_adapter(contribution) -> dict:
    """Return only documented descriptor fields; registry internals stay private."""
    descriptor = {
        key: contribution.meta.get(key)
        for key in (
            "capabilities",
            "schema",
            "supports_reference",
            "supports_negative",
            "supports_seed",
        )
        if key in contribution.meta
    }
    meta = validate_cloud_adapter_metadata(descriptor)
    meta["schema"] = _public_schema(meta["schema"])
    title = contribution.title or contribution.id
    if not isinstance(title, str) or len(title) > 120:
        raise ValueError("cloud_adapter title must be a string of at most 120 characters")
    return {
        "id": contribution.id,
        "source": contribution.source,
        "title": title,
        **meta,
    }


def _public_schema(value):
    """Strip fields that commonly carry configured values from the public descriptor."""
    if isinstance(value, dict):
        return {
            key: _public_schema(item)
            for key, item in value.items()
            if key not in {"default", "example", "examples", "const", "enum"}
            and not CR.SECRET_OPTION_NAME.search(key)
        }
    if isinstance(value, list):
        return [_public_schema(item) for item in value]
    if isinstance(value, str) and SECRET_SCHEMA_VALUE.search(value):
        return "••••••"
    return value


def redact_extra_options(value):
    """Mask secret-like leaf values before settings cross the HTTP boundary."""
    if isinstance(value, dict):
        return {
            key: "••••••" if CR.SECRET_OPTION_NAME.search(key) else redact_extra_options(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [redact_extra_options(item) for item in value]
    return copy.deepcopy(value)


BUILTIN_METADATA = {
    "chat_image": {
        "capabilities": ["generate", "reference", "negative"],
        "schema": {},
        "supports_reference": True,
        "supports_negative": True,
        "supports_seed": False,
    },
    "openai_images": {
        "capabilities": ["generate", "reference", "negative", "size"],
        "schema": {},
        "supports_reference": True,
        "supports_negative": True,
        "supports_seed": False,
    },
    "novelai": {
        "capabilities": ["generate", "reference", "negative", "size", "seed"],
        "schema": {},
        "supports_reference": True,
        "supports_negative": True,
        "supports_seed": True,
    },
}


class ImageChannel(StrictModel):
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,31}$")
    retry_policy: RetryPolicy | None = None
    label: str = ""
    kind: str = Field(
        default="openai_images",
        pattern=r"^[a-z0-9][a-z0-9_.-]{0,47}$",
        description="chat_image | openai_images | novelai | an extension's kind",
    )
    base_url: str = ""
    api_key: str = ""
    model: str = ""
    negative: str = Field(default="", description="Appended as 'Avoid:' / NovelAI negative prompt")
    width: int = Field(default=832, ge=64, le=2048)
    height: int = Field(default=1216, ge=64, le=2048)
    size: str = Field(default="", description="openai_images size, e.g. 1024x1536; '' = default")
    quality: str = ""
    steps: int = Field(default=28, ge=1, le=50)
    scale: float = Field(default=5.0, ge=0, le=20)
    sampler: str = "k_euler_ancestral"
    ref_strength: float = Field(default=0.6, ge=0, le=1)
    extra_options: dict[str, Any] = Field(
        default_factory=dict,
        description="JSON options consumed by the selected extension channel adapter",
    )

    @field_validator("extra_options", mode="before")
    @classmethod
    def valid_extra_options(cls, value: object) -> dict:
        return validate_options(value)


def _raise_for(resp: httpx.Response, what: str, secrets=()) -> None:
    if resp.status_code < 400:
        return
    detail = L.redact_error(resp.text, secrets).strip()
    retryable = resp.status_code in (408, 429) or resp.status_code >= 500
    raise L.LLMError(
        f"{what} HTTP {resp.status_code}：{detail[:300]}",
        resp.status_code,
        retryable,
        reference_unsupported=L.reference_rejection(detail[:300]),
        detail=CE.provider_detail(resp.status_code, detail, resp.headers),
    )


class HttpChannel:
    """Shared retry loop; subclasses implement :meth:`_once`."""

    what = "出图"

    def __init__(self, channel: ImageChannel, transport: httpx.BaseTransport | None = None):
        self.channel = channel
        self.transport = transport
        model = channel.model or CR.DEFAULT_MODELS.get(channel.kind, "")
        self.image_models = (model,) if model else ()

    def client(self, timeout: float) -> httpx.Client:
        headers = {"User-Agent": "mio-studio"}
        if self.channel.api_key:
            headers["Authorization"] = f"Bearer {self.channel.api_key}"
        return HTTP.watch_httpx(
            httpx.Client(timeout=timeout, headers=headers, transport=self.transport)
        )

    def _secrets(self):
        return L.error_secrets(self.channel.api_key, self.channel.extra_options)

    def generate_image(self, prompt: str, refs=(), models=None, timeout=360.0, retries=3):
        refs = list(refs)
        request = CR.freeze_request(self, {"prompt": prompt}, models=models)
        return self.generate_image_request(request, refs, timeout=timeout, retries=retries)

    def generate_image_request(self, request: dict, refs=(), timeout=360.0, retries=3):
        client = CR.bind_request(self, request)
        client._request_snapshot = CR.snapshot(request)
        return client._generate_image(refs, timeout, retries)

    def _generate_image(self, refs, timeout, retries):
        try:
            with HTTP.operation(timeout):
                return self._generate_image_once(refs, timeout, retries)
        except HTTP.HttpStopped as exc:
            raise L.image_timeout(exc) from None

    def _generate_image_once(self, refs, timeout, retries):
        refs, failures, started = list(refs), [], time.monotonic()
        actual = self._request_snapshot
        if refs and actual["effective"]["reference_mode"] == "none":
            actual["effective"]["reference_mode"] = (
                "vibe" if actual["kind"] == "novelai" else "images"
            )
        if refs and actual["kind"] == "novelai":
            actual["effective"]["options"]["reference_strength_multiple"] = [
                self.channel.ref_strength
            ] * len(refs)
            if not self.is_v4():
                actual["effective"]["options"]["reference_information_extracted_multiple"] = [
                    1.0
                ] * len(refs)
        attempts = max(1, retries)
        for attempt in range(attempts):
            try:
                with self.client(timeout) as http:
                    data = self._once(http, actual["effective"]["prompt"], refs)
                reply = L.Reply("", actual["model"], 0.0, image_request=actual)
                reply.seconds = round(time.monotonic() - started, 2)
                reply.attempts = failures
                return data, reply
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                code = "timeout" if isinstance(exc, httpx.ConnectTimeout) else "network_error"
                raise L.LLMError(
                    L.redact_error(f"{self.what}连接失败：{exc}", self._secrets()),
                    sent=False,
                    detail={"code": code},
                ) from None
            except httpx.TimeoutException:
                raise L.LLMError(
                    f"{self.what}超时（{timeout:.0f}s）",
                    None,
                    True,
                    sent=True,
                    detail={"code": "timeout"},
                ) from None
            except httpx.HTTPError as exc:
                # A read/write/protocol failure cannot prove that a paid request
                # was rejected. Normalize diagnostics before the job persists them.
                raise L.LLMError(
                    L.redact_error(f"{self.what}传输失败：{exc}", self._secrets()),
                    detail={"code": "network_error"},
                ) from None
            except L.LLMError as exc:
                exc.redact(self._secrets())
                if not exc.retryable or attempt == attempts - 1:
                    exc.args = ("；".join([*failures, str(exc)]),)
                    raise
                failures.append(str(exc))
                HTTP.wait(L.retry_wait(str(exc), attempt))
        raise L.LLMError(f"{self.what}失败")  # pragma: no cover

    def _once(self, http: httpx.Client, prompt: str, refs: list[bytes]) -> bytes:
        raise NotImplementedError


class OpenAIImages(HttpChannel):
    what = "OpenAI 图像接口"

    def _once(self, http, prompt, refs):
        c = self.channel
        effective = self._request_snapshot["effective"]
        base = (c.base_url or "https://api.openai.com/v1").rstrip("/")
        fields = {"model": c.model, "prompt": prompt, "n": 1}
        if effective["size"]:
            fields["size"] = effective["size"]
        fields.update(effective["options"])
        if refs:
            files = [("image[]", (f"ref{i}.png", _png(r), "image/png")) for i, r in enumerate(refs)]
            form = {k: str(v) for k, v in fields.items()}
            resp = http.post(f"{base}/images/edits", data=form, files=files)
        else:
            resp = http.post(f"{base}/images/generations", json=fields)
        _raise_for(resp, self.what, self._secrets())
        try:
            results = resp.json()["data"]
            if results == []:
                raise L.LLMError(f"{self.what}没有返回图片", 200, detail={"code": "empty_response"})
            item = results[0]
            if not isinstance(item, dict):
                raise TypeError
        except (ValueError, KeyError, IndexError, TypeError):
            body = L.redact_error(resp.text, self._secrets()).strip()
            detail = CE.provider_detail(200, body) if body else {"code": "empty_response"}
            raise L.LLMError(
                f"{self.what}返回格式无法识别：{body[:200]}", 200, detail=detail
            ) from None
        if item.get("b64_json"):
            try:
                return base64.b64decode(item["b64_json"])
            except (ValueError, TypeError):
                raise L.LLMError(
                    "渠道返回的图片数据无效", 200, sent=True, detail={"code": "download_error"}
                ) from None
        if item.get("url"):
            # Provider keys belong to the API origin, not to arbitrary image CDNs. Use a
            # separate header set even on the first hop; httpx also strips auth on redirects.
            try:
                request = http.build_request("GET", item["url"])
                api_url, image_url = httpx.URL(base), request.url
                if image_url.scheme not in ("http", "https"):
                    raise L.LLMError("图片已生成，但返回的下载地址不是 HTTP(S)", sent=True)
                if (api_url.scheme, api_url.host, api_url.port) != (
                    image_url.scheme,
                    image_url.host,
                    image_url.port,
                ):
                    request.headers.pop("authorization", None)
                    request.headers.pop("cookie", None)
                got = http.send(request, follow_redirects=True)
                _raise_for(got, "下载图片", self._secrets())
                return got.content
            except L.LLMError as exc:
                exc.sent, exc.retryable = True, False  # never regenerate an already-paid image
                exc.detail = {"code": "download_error", "status": exc.status}
                raise
            except (httpx.HTTPError, httpx.InvalidURL, OSError, ValueError, TypeError):
                raise L.LLMError(
                    "图片已生成，但下载失败", sent=True, detail={"code": "download_error"}
                ) from None
        raise L.LLMError(f"{self.what}没有返回图片", 200, detail={"code": "empty_response"})


class NovelAI(HttpChannel):
    what = "NovelAI"

    def is_v4(self) -> bool:
        return bool(re.search(r"diffusion-4", self.channel.model or "nai-diffusion-4-5-full"))

    def _once(self, http, prompt, refs):
        c = self.channel
        effective = self._request_snapshot["effective"]
        base = (c.base_url or NOVELAI_BASE).rstrip("/")
        model = c.model or "nai-diffusion-4-5-full"
        params = {
            "params_version": 3,
            "width": effective["width"],
            "height": effective["height"],
            "scale": c.scale,
            "sampler": c.sampler,
            "steps": c.steps,
            "seed": effective["seed"],
            "n_samples": 1,
            "noise_schedule": "karras",
            "negative_prompt": effective["negative"],
            "ucPreset": 0,
        }
        if self.is_v4():
            params["v4_prompt"] = {
                "caption": {"base_caption": prompt, "char_captions": []},
                "use_coords": False,
                "use_order": True,
            }
            params["v4_negative_prompt"] = {
                "caption": {"base_caption": effective["negative"], "char_captions": []},
                "legacy_uc": False,
            }
        if refs:
            images = [self._reference(http, base, model, r) for r in refs]
            params["reference_image_multiple"] = images
            params["reference_strength_multiple"] = [c.ref_strength] * len(images)
            if not self.is_v4():
                params["reference_information_extracted_multiple"] = [1.0] * len(images)
        body = {"input": prompt, "model": model, "action": "generate", "parameters": params}
        resp = http.post(f"{base}/ai/generate-image", json=body)
        _raise_for(resp, self.what, self._secrets())
        return _first_image(resp.content)

    def _reference(self, http, base, model, data: bytes) -> str:
        encoded = base64.b64encode(_png(data)).decode()
        if not self.is_v4():
            return encoded
        # V4 takes pre-encoded "vibes" instead of raw images.
        body = {"image": encoded, "information_extracted": 1.0, "model": model}
        resp = http.post(f"{base}/ai/encode-vibe", json=body)
        _raise_for(resp, "NovelAI 参考图编码", self._secrets())
        return base64.b64encode(resp.content).decode()


def _png(data: bytes) -> bytes:
    from PIL import Image

    with Image.open(io.BytesIO(data)) as im:
        im.thumbnail((1536, 1536))
        buf = io.BytesIO()
        im.convert("RGBA" if im.mode in ("RGBA", "LA") else "RGB").save(buf, "PNG")
    return buf.getvalue()


def _first_image(payload: bytes) -> bytes:
    """NovelAI answers with a zip of PNGs (some proxies send the PNG directly)."""
    if payload[:4] == b"\x89PNG" or payload[:3] == b"\xff\xd8\xff":
        return payload
    try:
        with zipfile.ZipFile(io.BytesIO(payload)) as zf:
            name = next(n for n in zf.namelist() if n.lower().endswith((".png", ".jpg", ".webp")))
            return zf.read(name)
    except (zipfile.BadZipFile, StopIteration):
        raise L.LLMError("NovelAI 返回内容不是图片", 200) from None


KINDS = {"openai_images": OpenAIImages, "novelai": NovelAI}


class ExtensionChannel:
    """Keep channel identity even when a legacy extension retains no public config."""

    def __init__(self, channel, factory, transport, contribution=None):
        self.channel, self.factory, self.transport = channel, factory, transport
        self.contribution = contribution
        self.client = self._create(channel)
        self.image_models = (channel.model,) if channel.model else ()

    def _create(self, channel):
        if self.contribution is None:
            return self.factory(channel, self.transport)
        return self.contribution.invoke(self.factory, channel, self.transport)

    def generate_image(self, *args, **kwargs):
        if self.contribution is None:
            return self.client.generate_image(*args, **kwargs)
        return self.contribution.invoke_method(self.client, "generate_image", *args, **kwargs)

    def generate_image_request(self, request, refs=(), timeout=360.0, retries=3):
        def generate():
            bound = CR.bind_request(self, request)
            client = self.factory(bound.channel, self.transport)
            return CR.call(client, request, refs, timeout=timeout, retries=retries)

        if self.contribution is None:
            return generate()
        return self.contribution.invoke(generate)


def build(channel: ImageChannel, llm_factory, transport=None, kinds: dict | None = None):
    """Image backend for a channel; ``chat_image`` reuses the configured LLM client.

    ``kinds`` maps kind → class ``(channel, transport)`` (the registry point ``cloud_adapter``).
    """
    if channel.kind == "chat_image":
        # Factories normally create a client, but extensions may return a shared one. Never
        # redirect that shared text/vision client, or wrap its method repeatedly.
        client = copy.copy(llm_factory())
        if channel.base_url.strip():
            client.base_url = channel.base_url.strip().rstrip("/")
            # An explicit endpoint owns its own credential. Inheriting the text service's
            # secret here could leak it to an unrelated provider (or an unauthenticated proxy).
            client.api_key = channel.api_key
        elif channel.api_key:
            client.api_key = channel.api_key
        if channel.model:
            client.image_models = (channel.model,)
        client._image_channel = channel
        return client
    entry = (kinds or KINDS).get(channel.kind)
    if entry is None:
        raise LookupError(f"未知的出图渠道类型：{channel.kind}（扩展未启用？）")
    contribution = entry if isinstance(entry, Contribution) else None
    cls = contribution.value if contribution is not None else entry
    if cls not in (OpenAIImages, NovelAI):
        return ExtensionChannel(channel, cls, transport, contribution)
    return cls(channel, transport)
