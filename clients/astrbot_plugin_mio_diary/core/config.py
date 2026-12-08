"""Validate operator configuration before any image generation."""

from __future__ import annotations

import json

DEFAULTS = {
    "mio": {
        "base_url": "http://127.0.0.1:8788",
        "token": "",
        "token_env": "MIO_DIARY_TOKEN",
        "profile_id": "",
        "workflow_id": "",
        "cloud_channel_id": "",
        "candidates": 1,
        "concurrency": 3,
        "default_html_template": "",
        "delivery_mode": "both",
        "max_file_mb": 45,
    },
    "capture": {
        "enabled": True,
        "min_interval_seconds": 120,
        "min_turns_between_records": 3,
        "max_draft_panels": 12,
        "auto_generate_threshold": 5,
        "min_generate_panels": 1,
        "min_generate_interval_seconds": 60,
        "allow_ai_trigger": True,
        "generation_mode": "batch",
        "polish_before_render": False,
        "save_as_storyboard_template": False,
        "blocked_keywords": [],
    },
    "persona_profiles": {},
    "permissions": {
        "session_whitelist": [],
        "generation_users": [],
        "generation_admin_only": True,
        "ai_tools_enabled": True,
        "max_concurrent_sessions": 2,
        "daily_image_quota": 30,
    },
}


def configuration(raw: dict) -> dict:
    result = json.loads(json.dumps(DEFAULTS))
    for group in DEFAULTS:
        value = raw.get(group, {})
        if isinstance(value, str) and group == "persona_profiles":
            try:
                value = json.loads(value)
            except ValueError:
                value = {}
        if isinstance(value, dict):
            result[group].update(value)
    for group, keys in {
        "mio": {"candidates": (1, 16), "concurrency": (1, 128), "max_file_mb": (1, 64)},
        "capture": {
            "min_interval_seconds": (0, 86400),
            "min_turns_between_records": (0, 10000),
            "max_draft_panels": (1, 200),
            "auto_generate_threshold": (0, 200),
            "min_generate_panels": (1, 200),
            "min_generate_interval_seconds": (0, 86400),
        },
        "permissions": {"max_concurrent_sessions": (1, 32), "daily_image_quota": (0, 100000)},
    }.items():
        for key, (low, high) in keys.items():
            value = result[group][key]
            if isinstance(value, bool) or not isinstance(value, (float, int)):
                raise ValueError(f"Invalid numeric setting: {group}.{key}")
            result[group][key] = max(low, min(high, int(value)))
    if result["capture"]["generation_mode"] not in {"batch", "realtime"}:
        raise ValueError("Invalid generation mode")
    if result["mio"]["delivery_mode"] not in {"html", "forward", "both"}:
        raise ValueError("Invalid delivery mode")
    for group, keys in {
        "capture": (
            "enabled",
            "allow_ai_trigger",
            "polish_before_render",
            "save_as_storyboard_template",
        ),
        "permissions": ("generation_admin_only", "ai_tools_enabled"),
    }.items():
        if any(not isinstance(result[group][key], bool) for key in keys):
            raise ValueError(f"Invalid boolean setting in {group}")
    for group, keys in {
        "capture": ("blocked_keywords",),
        "permissions": ("session_whitelist", "generation_users"),
    }.items():
        if any(
            not isinstance(result[group][key], list)
            or any(not isinstance(v, str) for v in result[group][key])
            for key in keys
        ):
            raise ValueError(f"Invalid string list setting in {group}")
    selected = [
        key for key in ("profile_id", "workflow_id", "cloud_channel_id") if result["mio"][key]
    ]
    if len(selected) > 1:
        raise ValueError("Choose one Mio generation source")
    return result
