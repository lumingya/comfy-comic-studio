"""Signed self-update for release installs (see :mod:`.updater`)."""

from .catalog import UpdateRateLimitError
from .manifest import UpdateError, parse_version, sign_manifest, verify_manifest
from .updater import DEFAULT_FEED, Updater

__all__ = [
    "DEFAULT_FEED",
    "UpdateError",
    "UpdateRateLimitError",
    "Updater",
    "parse_version",
    "sign_manifest",
    "verify_manifest",
]
