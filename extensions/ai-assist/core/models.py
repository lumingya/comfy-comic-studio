"""Public AI assistant contracts; credentials are masked at the storage boundary."""

from typing import Annotated, Literal

from mio_server.extensions.public import Scope, StrictModel
from pydantic import Field, field_validator, model_validator

CHANNEL_BINDING_FIELDS = ("provider", "base_url", "model", "api_key")


class Channel(StrictModel):
    id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    revision: str = Field(default="initial", pattern=r"^[A-Za-z0-9_-]{1,64}$")
    name: str = Field(default="", max_length=80)
    provider: Literal["openai", "deepseek", "gemini"] = "openai"
    base_url: str = Field(default="", max_length=2048)
    api_key: str = Field(default="", max_length=8192)
    model: str = Field(default="", max_length=200)
    timeout: float = Field(default=120, ge=5, le=600)


class Permissions(StrictModel):
    scopes: list[Scope] = Field(default_factory=lambda: ["read"])
    allow_operations: list[str] = Field(default_factory=list, max_length=2000)
    deny_operations: list[str] = Field(default_factory=list, max_length=2000)
    confirm_mutations: bool = True


class ChatPreferences(StrictModel):
    history_position: Literal["left", "right"] = "left"
    wide_chat: bool = False
    message_style: Literal["bubble", "document"] = "bubble"
    font_size: Literal["small", "normal", "large"] = "normal"
    render_markdown: bool = True
    send_shortcut: Literal["enter", "ctrl_enter", "button"] = "enter"


class GenerationSettings(StrictModel):
    """Limits for one user turn. The current turn always includes its own attachments."""

    history_turns: Annotated[int, Field(strict=True, ge=0, le=100)] | None = None
    history_images: bool = Field(default=True, strict=True)
    max_calls: int = Field(default=12, strict=True, ge=1, le=12)
    retries: int = Field(default=0, strict=True, ge=0, le=5)
    retry_delay_seconds: int = Field(default=2, strict=True, ge=1, le=60)
    retry_statuses: list[Annotated[int, Field(strict=True, ge=400, le=599)]] = Field(
        default_factory=lambda: [429, 503], min_length=1, max_length=200
    )

    @field_validator("retry_statuses")
    @classmethod
    def unique_statuses(cls, statuses):
        return list(dict.fromkeys(statuses))


class AssistSettings(StrictModel):
    settings_revision: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    mode: Literal["floating", "page"] = "floating"
    active_channel_id: str = ""
    channels: list[Channel] = Field(default_factory=list, max_length=40)
    permissions: Permissions = Field(default_factory=Permissions)
    preferences: ChatPreferences = Field(default_factory=ChatPreferences)
    generation: GenerationSettings = Field(default_factory=GenerationSettings)

    @model_validator(mode="after")
    def unique_channels(self):
        ids = [c.id for c in self.channels]
        if len(ids) != len(set(ids)):
            raise ValueError("渠道 ID 不能重复")
        if self.active_channel_id and self.active_channel_id not in ids:
            raise ValueError("当前渠道不存在")
        return self


class NewConversation(StrictModel):
    title: str = Field(default="新对话", min_length=1, max_length=120)


class MessageRequest(StrictModel):
    content: str = Field(default="", max_length=100000)
    attachment_ids: list[str] = Field(default_factory=list, max_length=4)
    idempotency_key: str = Field(min_length=1, max_length=128)
    expected_channel_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    expected_channel_revision: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    expected_generation: GenerationSettings | None = None
    expected_last_message_id: str | None = Field(default=None, max_length=128)


class ApprovalRequest(StrictModel):
    call_id: str
    approved: bool
