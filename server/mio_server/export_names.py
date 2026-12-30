"""Download names for published albums and editable archives."""

import re
import unicodedata


def _joined(text: str, at: int) -> bool:
    """Avoid detaching accents, emoji modifiers, joined emoji and flag pairs."""
    prev, char = text[at - 1], text[at]
    if "🇦" <= char <= "🇿" and "🇦" <= prev <= "🇿":
        start = at - 1
        while start and "🇦" <= text[start - 1] <= "🇿":
            start -= 1
        return (at - start) % 2 == 1
    return (
        "\u200d" in (prev, char)
        or unicodedata.category(char).startswith("M")
        or "🏻" <= char <= "🏿"
        or "\U000e0020" <= char <= "\U000e007f"
    )


def _shorten(stem: str, limit: int) -> str:
    raw = stem.encode()
    if len(raw) <= limit:
        return stem
    # Reserve the last third for the volume, episode or edition at the end.
    available = limit - len("…".encode())
    tail = available // 3
    left = len(raw[: available - tail].decode(errors="ignore"))
    right = len(stem) - len(raw[-tail:].decode(errors="ignore"))
    while left and _joined(stem, left):
        left -= 1
    while right < len(stem) and _joined(stem, right):
        right += 1
    return f"{stem[:left].rstrip()}…{stem[right:].lstrip()}"


def download_filename(title: str, suffix: str, *, fallback: str = "album") -> str:
    """Keep the full template ID and extension, with room for a shelf batch prefix."""
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]+', "_", title).strip(" .") or fallback
    if re.fullmatch(r"CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]", stem.split(".")[0].rstrip(), re.I):
        stem = "_" + stem
    return _shorten(stem, min(200, 220 - len(suffix.encode()))) + suffix


def album_filename(title: str, template_id: str, *, include_source_data: bool) -> str:
    """Keep the backup marker even if the title needs shortening."""
    marker = "-可回导" if include_source_data else ""
    return download_filename(title, f"_{template_id}{marker}.html")
