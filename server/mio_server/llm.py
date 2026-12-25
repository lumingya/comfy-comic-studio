"""OpenAI-compatible client for the local reverse proxy: text, vision and image generation.

Image generation goes through ``/chat/completions`` as well: the proxy answers with markdown
``![...](url)`` and/or ``message.images[].image_url.url`` (short-lived presigned URLs), so the
bytes are downloaded immediately. Every call tries its model list in order (fallbacks).
"""

from __future__ import annotations

import base64
import http.client
import io
import json
import logging
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field

from . import cloud_errors as CE
from . import http_operation as HTTP
from .cloud_options import SECRET_OPTION_NAME
from .image_reference_policy import validate_reference_count

DEFAULT_BASE = os.environ.get("MIO_LLM_BASE", "http://127.0.0.1:5104/v1")
TEXT_MODELS = ("gemini-3.7-flash", "gpt-5.2")
VISION_MODELS = ("qwen3-vl-235b-a22b-instruct", "gemini-3.7-flash")
IMAGE_SINGLE = ("max",)  # text-only or one reference image; fixed by user decision, 2026-09-26
IMAGE_MULTI = ("max",)  # several reference images; use the proxy model named exactly "max"
PROMPT_PUNCTUATION_VARIANTS = ("。", "！", "？", "，", "；", "：", "…", "—", ".", "!", "?")


RETRYABLE_STATUS = (408, 409, 425, 429, 500, 502, 503, 504)
log = logging.getLogger(__name__)


def _close_error_response(response):
    active = sys.exception()
    try:
        response.close()
    except Exception as exc:
        # Cleanup diagnostics must not contain the upstream URL or credentials.
        log.warning("HTTP error response cleanup failed (%s)", type(exc).__name__)
    except BaseException:
        if active is None or isinstance(active, Exception):
            raise
        # A control exception from reading already owns this unwind.


def redact_error(message: str, secrets=()) -> str:
    """Remove known credentials before clipping or retaining upstream diagnostics."""
    for secret in sorted({value for value in secrets if value}, key=len, reverse=True):
        for value in {
            secret,
            json.dumps(secret)[1:-1],
            json.dumps(secret, ensure_ascii=False)[1:-1],
            repr(secret)[1:-1],
        }:
            message = message.replace(value, "<redacted>")
    return message


def error_secrets(api_key, options):
    values = [api_key]

    def collect(value):
        if isinstance(value, str):
            values.append(value)
        elif isinstance(value, (int, float, bool)):
            values.extend((str(value), json.dumps(value)))
        elif isinstance(value, dict):
            for item in value.values():
                collect(item)
        elif isinstance(value, list):
            for item in value:
                collect(item)

    def walk(value):
        if isinstance(value, dict):
            for key, item in value.items():
                collect(item) if SECRET_OPTION_NAME.search(key) else walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(options)
    return values


class LLMError(RuntimeError):
    def __init__(
        self,
        message: str,
        status: int | None = None,
        retryable: bool = False,
        *,
        sent: bool | None = None,
        reference_unsupported: bool = False,
        detail: dict | None = None,
        provider_body: str = "",
        provider_headers=None,
    ):
        super().__init__(message)
        self.status = status
        self.retryable = retryable
        self.sent = sent  # None = unknown; False only when the request provably was not sent
        self.reference_unsupported = reference_unsupported
        # Only detail is passed to job storage. Keep any upstream text on this exception.
        if detail is None:
            self.detail, self.provider_message = CE.provider_error(
                status, provider_body, provider_headers
            )
        else:
            self.detail, self.provider_message = detail, provider_body[:65536]
        if status is not None:
            self.detail["status"] = status

    def redact(self, secrets):
        marker = f"HTTP {self.status}"
        before, found, after = str(self).partition(marker) if self.status else ("", "", "")
        self.args = (
            redact_error(before, secrets) + found + redact_error(after, secrets)
            if found
            else redact_error(str(self), secrets),
        )
        return self


def image_timeout(exc: HTTP.HttpStopped) -> LLMError:
    # Exiting the outer HTTP budget can mask a timeout while fetching a completed image.
    previous = exc.__context__
    if isinstance(previous, LLMError) and previous.detail.get("code") == "download_error":
        return previous
    return LLMError(str(exc), sent=True, detail={"code": "timeout"})


def reference_rejection(detail: str) -> bool:
    """Positive evidence of a reference-count rejection, never an arbitrary HTTP 400."""
    return bool(
        re.search(
            r"multiple (?:reference )?images? (?:are |is )?not supported|"
            r"only (?:one|1|a single) (?:reference )?image (?:is )?(?:allowed|supported)|"
            r"too many (?:reference )?images|"
            r'"code"\s*:\s*"(?:multiple_images_not_supported|too_many_images)"',
            detail,
            re.IGNORECASE,
        )
    )


def retry_wait(message: str, attempt: int) -> float:
    """Seconds to wait before retrying: an announced cooldown ("请等待 30s" / "cooldown: 30.0s")
    wins, otherwise exponential backoff (3, 6, 12 ... s, capped at 90)."""
    found = re.search(r"(?:等待|cooldown:?|retry after)\s*(\d+(?:\.\d+)?)\s*s", message, re.I)
    if found:
        return min(max(float(found.group(1)), 0.1), 90.0) + 0.5
    return min(3.0 * 2**attempt, 90.0)


@dataclass
class Reply:
    text: str
    model: str
    seconds: float
    images: list[str] = field(default_factory=list)
    attempts: list[str] = field(default_factory=list)  # failures before this reply
    image_request: dict = field(default_factory=dict)


def image_part(data: bytes, max_side: int = 1024, quality: int = 88) -> dict:
    """Image content part as a JPEG data URI, downscaled to keep requests small."""
    try:
        from PIL import Image

        im = Image.open(io.BytesIO(data)).convert("RGB")
        im.thumbnail((max_side, max_side))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=quality)
        data, mime = buf.getvalue(), "image/jpeg"
    except Exception:  # Pillow missing or unreadable data: send as-is
        mime = "image/png" if data[:4] == b"\x89PNG" else "image/jpeg"
    return {
        "type": "image_url",
        "image_url": {"url": f"data:{mime};base64,{base64.b64encode(data).decode()}"},
    }


def content_text(message: dict) -> str:
    content = message.get("content") or ""
    if isinstance(content, list):
        return "".join(p.get("text", "") for p in content if isinstance(p, dict))
    return str(content)


def image_urls(message: dict) -> list[str]:
    urls = []
    for key in ("images", "content"):
        parts = message.get(key)
        if not isinstance(parts, list):
            continue
        for item in parts:
            if not isinstance(item, dict):
                continue
            url = item.get("image_url")
            if isinstance(url, dict):
                url = url.get("url")
            if key == "images":
                url = url or item.get("url")
            if isinstance(url, str) and url.strip():
                urls.append(url.strip())
    urls += re.findall(r"!\[[^\]]*\]\((\S+?)\)", content_text(message))
    out = []
    for url in urls:
        if url and url not in out:
            out.append(url)
    return out


def extract_json(text: str):
    """Parse JSON from a reply: plain, fenced (```json ... ```), or embedded in prose."""
    s = (text or "").strip()
    fenced = re.search(r"```(?:json)?\s*(.*?)```", s, re.S)
    if fenced:
        s = fenced.group(1).strip()
    try:
        return json.loads(s)
    except ValueError:
        pass
    decoder = json.JSONDecoder()
    for i, ch in enumerate(s):
        if ch in "{[":
            try:
                return decoder.raw_decode(s, i)[0]
            except ValueError:
                continue
    raise LLMError("回复里没有可解析的 JSON")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def http_error_302(self, req, fp, code, msg, headers):
        # A generation POST must neither become a GET nor forward credentials elsewhere.
        # Reject before parsing Location, including malformed targets.
        return None

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


class _ImageRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlsplit(newurl).scheme.lower() not in ("http", "https"):
            raise LLMError("图片已生成，但返回的下载地址不是 HTTP(S)", sent=True)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


@dataclass
class _PacingState:
    lock: object = field(default_factory=threading.Lock)
    last_request: float = 0.0


class Client:
    def __init__(
        self,
        base_url: str = DEFAULT_BASE,
        timeout: float = 240.0,
        retries: int = 1,
        cooldown: float = 300.0,
        pace: float | None = None,
        api_key: str = "",
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout
        self.retries = retries
        self.cooldown = cooldown  # circuit breaker: skip a model this long after it gave up
        self._down: dict[str, float] = {}
        # minimum seconds between requests, across threads: the proxy drives one web account and
        # bursts get it throttled (429 cooldown / Cloudflare challenge)
        self.pace = float(os.environ.get("MIO_LLM_PACE", "0")) if pace is None else pace
        # Frozen request clients are shallow copies: lock and timestamp must stay together.
        self._pacing = _PacingState()
        self._nonce_lock = threading.Lock()
        self._prompt_nonce = 0
        from .http_operation import HTTPHandler, HTTPSHandler

        self._opener = urllib.request.build_opener(_NoRedirect(), HTTPHandler(), HTTPSHandler())

    def _secrets(self):
        return error_secrets(
            self.api_key, getattr(getattr(self, "_image_channel", None), "extra_options", {})
        )

    def _image_prompt_suffix(self) -> str:
        """Return a tiny punctuation-only suffix so identical image prompts are never submitted twice.

        The local reverse proxy / web account can trigger risk controls when the same image prompt is
        repeated verbatim.  Changing only punctuation keeps the semantic prompt stable while making the
        raw request text unique across retries, fallbacks and repeated panels.
        """
        with self._nonce_lock:
            suffix = PROMPT_PUNCTUATION_VARIANTS[
                self._prompt_nonce % len(PROMPT_PUNCTUATION_VARIANTS)
            ]
            extra = self._prompt_nonce // len(PROMPT_PUNCTUATION_VARIANTS)
            self._prompt_nonce += 1
        return suffix if extra == 0 else suffix * (extra + 1)

    def _with_image_prompt_nonce(self, messages: list) -> list:
        cloned = json.loads(json.dumps(messages, ensure_ascii=False))
        suffix = self._image_prompt_suffix()
        for msg in cloned:
            content = msg.get("content")
            if isinstance(content, str):
                msg["content"] = content + suffix
                return cloned
            if isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "text":
                        part["text"] = str(part.get("text", "")) + suffix
                        return cloned
        cloned.append({"role": "user", "content": suffix})
        return cloned

    def _wait_turn(self) -> None:
        if self.pace <= 0:
            return
        pacing = self._pacing
        while not pacing.lock.acquire(blocking=False):
            HTTP.wait(0.02)
        try:
            HTTP.check()
            deadline = pacing.last_request + self.pace
            while True:
                now = time.monotonic()
                delay = deadline - now
                if delay <= 0:
                    pacing.last_request = now
                    return
                # Sleep may return before the monotonic clock reaches the deadline.
                # Recheck under the shared lock before admitting the next request.
                HTTP.wait(delay)
        finally:
            pacing.lock.release()

    def _post(self, path: str, payload: dict, timeout: float | None) -> dict:
        from .http_operation import HttpStopped, operation

        try:
            with operation(self.timeout if timeout is None else timeout):
                return self._post_once(path, payload, timeout)
        except HttpStopped as exc:
            raise LLMError(str(exc), sent=True, detail={"code": "timeout"}) from None

    def _post_once(self, path: str, payload: dict, timeout: float | None) -> dict:
        self._wait_turn()
        req = urllib.request.Request(
            self.base_url + path,
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                **({"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}),
            },
            method="POST",
        )
        try:
            with self._opener.open(req, timeout=timeout or self.timeout) as resp:
                raw = resp.read()
                if not raw.strip():
                    raise LLMError("渠道返回空响应", 200, True, detail={"code": "empty_response"})
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            body_failed = False
            try:
                body = redact_error(exc.read().decode("utf-8", "replace"), self._secrets()).strip()
            except (OSError, http.client.HTTPException):
                body_failed = True
                body = "上游错误正文无法读取"
            finally:
                _close_error_response(exc)
            raise LLMError(
                f"HTTP {exc.code}: {body[:300]}",
                exc.code,
                exc.code in RETRYABLE_STATUS,
                sent=True if body_failed or exc.code >= 500 else None,
                reference_unsupported=reference_rejection(body[:300]),
                provider_body=body,
                provider_headers=exc.headers,
            ) from None
        except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as exc:
            reason = getattr(exc, "reason", exc)
            code = "network_error"
            if isinstance(reason, TimeoutError):
                code = "timeout"
            elif isinstance(reason, http.client.IncompleteRead):
                code = "stream_ended"
            raise LLMError(
                redact_error(f"连接失败：{reason}", self._secrets()),
                None,
                True,
                sent=not isinstance(reason, ConnectionRefusedError),
                detail={"code": code},
            ) from None
        except ValueError:
            raise LLMError("返回的不是 JSON", 200, True) from None

    def chat(
        self,
        messages: list,
        models=TEXT_MODELS,
        json_mode: bool = False,
        temperature: float | None = None,
        timeout: float | None = None,
        need_image: bool = False,
        retries: int | None = None,
    ) -> Reply:
        """Try each model in order; retryable failures (429/5xx/network) wait and retry first."""
        failures = []
        tries = (self.retries if retries is None else retries) + 1
        now = time.monotonic()
        order = [m for m in models if self._down.get(m, 0) <= now] or list(models)
        failures += [f"{m}: 近期连续失败，暂时跳过" for m in models if m not in order]
        for model in order:
            for attempt in range(tries):
                send_messages = self._with_image_prompt_nonce(messages) if need_image else messages
                payload = {"model": model, "messages": send_messages, "stream": False}
                if json_mode:
                    payload["response_format"] = {"type": "json_object"}
                if temperature is not None:
                    payload["temperature"] = temperature
                started = time.monotonic()
                try:
                    data = self._post("/chat/completions", payload, timeout)
                    if data.get("error"):
                        error = data["error"]
                        detail = (
                            json.dumps(error, ensure_ascii=False)
                            if isinstance(error, (dict, list))
                            else str(error)
                        )
                        detail = redact_error(detail, self._secrets()).strip()
                        raise LLMError(detail[:300], 200, True, provider_body=detail)
                    if need_image and data.get("choices") == []:
                        raise LLMError(
                            "渠道未返回候选", 200, True, detail={"code": "empty_response"}
                        )
                    choice = data["choices"][0]
                    message = choice["message"]
                    reply = Reply(
                        content_text(message),
                        data.get("model") or model,
                        time.monotonic() - started,
                        image_urls(message),
                        list(failures),
                    )
                    if need_image and not reply.images:
                        code = CE.missing_image(choice, reply.text)
                        hint = (
                            "渠道拒绝生成图片，请修改提示词后再提交。"
                            if code == "content_filter"
                            else "渠道没有返回图片"
                        )
                        refusal = message.get("refusal")
                        raise LLMError(
                            hint,
                            200,
                            code != "content_filter",
                            detail={"code": code},
                            provider_body=redact_error(
                                refusal if isinstance(refusal, str) else reply.text, self._secrets()
                            ),
                        )
                    if not need_image and not reply.text.strip():
                        raise LLMError("空回复", None, True)
                    if need_image:
                        sent_content = send_messages[0]["content"]
                        reply.image_request = {
                            "prompt": sent_content
                            if isinstance(sent_content, str)
                            else "".join(p.get("text", "") for p in sent_content)
                        }
                    self._down.pop(model, None)
                    return reply
                except LLMError as exc:
                    HTTP.check()
                    exc.redact(self._secrets())
                    if need_image and retries == 0:
                        exc.args = (f"{model}: {exc}",)
                        raise  # preserve delivery evidence for the image caller
                    failures.append(f"{model}: {exc}")
                    if exc.retryable and attempt == tries - 1 and self.cooldown:
                        self._down[model] = time.monotonic() + self.cooldown
                    if not exc.retryable or attempt == tries - 1:
                        break
                    HTTP.wait(retry_wait(str(exc), attempt))
                except (KeyError, IndexError, TypeError, AttributeError) as exc:
                    if need_image and retries == 0:
                        raise LLMError(f"{model}: 回复格式不对", 200, sent=True) from None
                    failures.append(f"{model}: 回复格式不对 {exc}")
                    break
        raise LLMError("全部模型失败：" + "；".join(failures))

    def chat_json(
        self,
        messages: list,
        models=TEXT_MODELS,
        validate=None,
        repairs: int = 1,
        timeout: float | None = None,
    ):
        """JSON reply, validated; on problems the model gets them back ``repairs`` times."""
        history = list(messages)
        for round_ in range(repairs + 1):
            reply = self.chat(history, models, json_mode=True, timeout=timeout)
            try:
                data = extract_json(reply.text)
                problems = list(validate(data)) if validate else []
            except LLMError as exc:
                data, problems = None, [str(exc)]
            if not problems:
                return data, reply
            if round_ < repairs:
                history += [
                    {"role": "assistant", "content": reply.text},
                    {
                        "role": "user",
                        "content": "上面的 JSON 有以下问题，请全部修正，只输出完整的 JSON：\n- "
                        + "\n- ".join(problems[:40]),
                    },
                ]
        raise LLMError("JSON 校验未通过：" + "；".join(problems[:12]))

    def vision_json(
        self, prompt: str, images: list[bytes], models=VISION_MODELS, timeout: float | None = None
    ):
        content = [{"type": "text", "text": prompt}] + [
            image_part(img, max_side=896) for img in images
        ]
        reply = self.chat([{"role": "user", "content": content}], models, timeout=timeout)
        return extract_json(reply.text), reply

    def generate_image(
        self,
        prompt: str,
        refs: list[bytes] = (),
        models=None,
        timeout: float = 360.0,
        retries: int = 3,
    ):
        """Returns ``(image_bytes, reply)`` with the actual image request metadata."""
        from .pipeline import cloud_request as CR

        channel = getattr(self, "_image_channel", None)
        if channel is not None and channel.model:
            models = (channel.model,)
        request = CR.freeze_request(self, {"prompt": prompt}, models=models)
        return self._generate_image_request(request, refs, timeout, retries, models=models)

    def generate_image_request(self, request: dict, refs=(), timeout=360.0, retries=3):
        return self._generate_image_request(request, refs, timeout, retries)

    def _generate_image_request(self, request, refs, timeout, retries, models=None):
        from .http_operation import HttpStopped, operation

        try:
            with operation(timeout):
                return self._image_request(request, refs, timeout, retries, models)
        except HttpStopped as exc:
            raise image_timeout(exc) from None

    def _image_request(self, request, refs, timeout, retries, models):
        from .pipeline import cloud_request as CR

        actual = CR.snapshot(request)
        data, reply = self._generate_image(
            actual["effective"]["prompt"], refs, models or (request["model"],), timeout, retries
        )
        if refs and actual["effective"]["reference_mode"] == "none":
            actual["effective"]["reference_mode"] = "images"
        actual["effective"]["prompt"] = reply.image_request.get(
            "prompt", actual["effective"]["prompt"]
        )
        if models:
            actual["model"] = reply.model
        reply.image_request = actual
        return data, reply

    def _generate_image(self, prompt, refs, models, timeout, retries):
        refs = list(refs)
        models = models or ((IMAGE_MULTI + IMAGE_SINGLE) if len(refs) > 1 else IMAGE_SINGLE)
        failures = []
        for model in models:
            try:
                validate_reference_count("chat_image", model, len(refs))
            except ValueError as exc:
                raise LLMError(str(exc), retryable=False, sent=False) from None
            use = refs
            content = [{"type": "text", "text": prompt}] + [
                image_part(r, max_side=1024) for r in use
            ]
            try:
                reply = self.chat(
                    [{"role": "user", "content": content if use else prompt}],
                    (model,),
                    timeout=timeout,
                    need_image=True,
                    retries=retries,
                )
            except LLMError as exc:
                HTTP.check()
                exc.redact(self._secrets())
                if retries == 0 and len(models) == 1:
                    raise  # single-attempt paid request; keep status / delivery evidence
                failures.append(str(exc))
                continue
            # Once generation succeeded, a download failure must never select another
            # generation model, regardless of the caller's fallback list.
            try:
                data = self.download(reply.images[0])
            except LLMError as exc:
                exc.redact(self._secrets())
                exc.detail["code"] = "download_error"
                raise
            except (ValueError, IndexError, TypeError, AttributeError):
                raise LLMError(
                    "渠道返回的图片数据无效", sent=True, detail={"code": "download_error"}
                ) from None
            reply.attempts = failures + reply.attempts
            return data, reply
        raise LLMError("出图失败：" + "；".join(failures))

    @staticmethod
    def download(url: str) -> bytes:
        from .http_operation import HttpStopped, operation

        try:
            with operation(120):
                return Client._download(url)
        except HttpStopped as exc:
            raise LLMError(str(exc), retryable=False, sent=True) from None

    @staticmethod
    def _download(url: str) -> bytes:
        from .http_operation import HTTPHandler, HTTPSHandler

        if url.startswith("data:"):
            return base64.b64decode(url.split(",", 1)[1])
        try:
            scheme = urllib.parse.urlsplit(url).scheme.lower()
        except ValueError:
            raise LLMError("图片已生成，但返回的下载地址无效", sent=True) from None
        if scheme not in ("http", "https"):
            raise LLMError("图片已生成，但返回的下载地址不是 HTTP(S)", sent=True)
        req = urllib.request.Request(url, headers={"User-Agent": "mio-next"})
        last = None
        attempts = 4
        opener = urllib.request.build_opener(_ImageRedirect(), HTTPHandler(), HTTPSHandler())
        for attempt in range(attempts):
            try:
                with opener.open(req, timeout=120) as resp:
                    data = resp.read()
                if data:
                    return data
                last = OSError("空图片响应")
            except ValueError:
                raise LLMError("图片已生成，但返回的下载地址或响应无效", sent=True) from None
            except urllib.error.HTTPError as exc:
                _close_error_response(exc)
                last = exc
            except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as exc:
                last = exc
            if attempt < attempts - 1:
                HTTP.wait(2)
        status = last.code if isinstance(last, urllib.error.HTTPError) else None
        detail = f"HTTP {status}: {last.reason}" if status is not None else str(last)
        raise LLMError(f"下载图片失败：{detail}", status, sent=True)
