"""Cloud generation retry rules. Delivery evidence takes precedence over an error code."""

from __future__ import annotations

import random
from typing import Annotated, Literal

from pydantic import Field, StringConstraints, field_validator, model_validator

from .cloud_errors import ERROR_CODE_PATTERN
from .models import StrictModel

TRANSIENT_CODES = frozenset(
    {"timeout", "network_error", "rate_limited", "server_error", "stream_ended", "empty_response"}
)
ErrorCode = Annotated[str, Field(pattern=ERROR_CODE_PATTERN)]
Keyword = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]


class RetryPolicy(StrictModel):
    mode: Literal["off", "transient", "custom", "all"] = "transient"
    max_retries: int = Field(default=2, ge=1, le=10, strict=True)
    codes: list[ErrorCode] = Field(default_factory=list, max_length=32)
    retry_keywords: list[Keyword] = Field(default_factory=list, max_length=32)
    stop_keywords: list[Keyword] = Field(default_factory=list, max_length=32)
    initial_delay_ms: int = Field(default=1000, ge=100, le=300000, strict=True)
    max_delay_ms: int = Field(default=30000, ge=100, le=300000, strict=True)
    backoff_multiplier: float = Field(default=2.0, ge=1, le=10, strict=True)
    jitter: float = Field(default=0.1, ge=0, le=1, strict=True)
    retry_uncertain: bool = Field(default=False, strict=True)

    @field_validator("codes")
    @classmethod
    def normalize_codes(cls, codes: list[str]) -> list[str]:
        return list(dict.fromkeys(code.lower() for code in codes))

    @field_validator("retry_keywords", "stop_keywords")
    @classmethod
    def normalize_keywords(cls, keywords: list[str]) -> list[str]:
        unique = {}
        for keyword in keywords:
            unique.setdefault(keyword.casefold(), keyword)
        return list(unique.values())

    @model_validator(mode="after")
    def validate_policy(self):
        if self.mode == "custom" and not (self.codes or self.retry_keywords):
            raise ValueError("请至少选择一种需要重试的错误或添加重试关键词")
        if self.max_delay_ms < self.initial_delay_ms:
            raise ValueError("最大延迟不能小于初始延迟")
        return self

    @property
    def limit(self) -> int:
        return 0 if self.mode == "off" else self.max_retries

    def keyword_match(self, message: str) -> bool | None:
        """Only the decision may leave the executor, never the upstream message."""
        if self.mode != "custom" or not message:
            return None
        text = message.casefold()
        if any(word.casefold() in text for word in self.stop_keywords):
            return False
        if any(word.casefold() in text for word in self.retry_keywords):
            return True
        return None

    def delay(self, error: dict, *, uncertain: bool, retries: int) -> float | None:
        """Return the next wait in seconds, or None when resubmission is not allowed."""
        if retries >= self.limit or (uncertain and not self.retry_uncertain):
            return None
        if error.get("kind") not in ("cloud_error", "rate_limited", "content_filter"):
            return None
        detail = error.get("detail")
        if not isinstance(detail, dict):
            detail = {}
        code = detail.get("code") or error["kind"]
        # The provider already generated an image. Reposting would create another one.
        if code == "download_error":
            return None
        if self.mode == "transient":
            if code not in TRANSIENT_CODES or detail.get("status") in (400, 403, 422, 500):
                return None
        elif self.mode == "custom":
            match = detail.get("keyword_retry")
            if match is False:
                return None
            candidates = {
                code,
                str(detail.get("provider_code", "")).lower(),
                str(detail.get("status", "")),
            }
            if match is not True and candidates.isdisjoint(self.codes):
                return None
        wait = self.initial_delay_ms * (self.backoff_multiplier**retries)
        if self.jitter:
            wait *= random.uniform(1 - self.jitter, 1 + self.jitter)
        # A provider's announced cooldown is a lower bound, even above the local cap.
        cooldown = detail.get("retry_after_seconds")
        floor = cooldown if isinstance(cooldown, int) and 0 < cooldown <= 86400 else 0
        return max(floor, min(wait, self.max_delay_ms) / 1000)
