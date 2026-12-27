"""Title and end mark shared by the full strip and the region compositor."""

from __future__ import annotations

import re

from . import layout as LY

TITLE_SPACE = 170
END_SPACE = 220
END_MARK = "— 完 —"


def title_lines(text, width, measure, title_size=40):
    """Fit in the existing title space without shifting any hand-positioned artwork.

    Measure at the original size, then choose line breaks before loading a smaller font.
    Keep the browser mirror in titleLayout.ts in sync via the shared parity fixtures.
    """
    text = text.strip().replace("\r\n", "\n").replace("\r", "\n")
    if len(text) > 4096:
        text = text[:4095] + "…"
    usable = width - min(64, width // 10)
    tokens = re.findall(r"[A-Za-z0-9]+|.", text, re.DOTALL)
    lengths = {token: measure(token) / title_size for token in set(tokens) if token != "\n"}
    # A long unbroken name or serial number may use more than the entire measure.
    parts = []
    for token in tokens:
        if token != "\n" and lengths[token] * title_size > usable:
            for ch in token:
                if ch not in lengths:
                    lengths[ch] = measure(ch) / title_size
                parts.append(ch)
        else:
            parts.append(token)

    def wrap(limit, rows):
        lines, line, length = [], [], 0
        for token in parts:
            if token == "\n" or (line and length + lengths[token] > limit):
                carry = []
                if (
                    token in LY.NO_LINE_START
                    and len(line) > 1
                    and lengths[line[-1]] + lengths[token] <= limit
                ):
                    carry = [line.pop()]
                lines.append("".join(line).strip())
                line, length = carry, sum(lengths[c] for c in carry)
                if len(lines) == rows:
                    return lines, False
                if token.isspace():
                    continue
            if lengths[token] > limit:
                return lines, False
            if line or not token.isspace():
                line.append(token)
                length += lengths[token]
        if line:
            lines.append("".join(line).rstrip())
        return lines, True

    # Short titles stay at their original size. A modest reduction is preferable
    # to a lone trailing word, then allow more lines as the available height permits.
    for size, rows in (
        (40, 1),
        (36, 1),
        (32, 1),
        (40, 2),
        (36, 2),
        (32, 2),
        (36, 3),
        (32, 3),
        (28, 3),
        (28, 4),
        (24, 4),
        (22, 5),
        (18, 6),
        (16, 7),
    ):
        size = min(size, title_size)
        limit = usable / size
        lines, fits = wrap(limit, rows)
        if fits:
            if len(lines) > 1:
                # Find the narrowest measure with the same number of lines. This
                # avoids leaving only a character or two on the last line.
                lo, hi = 0, limit
                for _ in range(9):
                    mid = (lo + hi) / 2
                    candidate, complete = wrap(mid, len(lines))
                    if complete:
                        lines, hi = candidate, mid
                    else:
                        lo = mid
            return lines, size
    # The strip header has a fixed height. Mark exceptional overflow explicitly.
    last = lines[-1]
    while last and measure(last + "…") / title_size > limit:
        last = last[:-1]
    lines[-1] = last.rstrip() + "…"
    return lines, size


def _heading(series, episode, strip, fonts, style):
    if (
        strip.rasterized
        or not series.title
        or any(box[1] < TITLE_SPACE for box in strip.panel_boxes.values())
    ):
        return None
    lines, size = title_lines(
        episode.title or series.title, strip.width, fonts["title"].getlength, style.title_size
    )
    stride = size + round(size / 5)
    top = (TITLE_SPACE - (len(lines) - 1) * stride - size) / 2
    return lines, size, stride, top


def lettering_top(series, episode, strip, fonts, style) -> int:
    """Leave the last title line and its breathing room clear of new lettering."""
    heading = _heading(series, episode, strip, fonts, style)
    if not heading:
        return 0
    _, _, _, top = heading
    # The block is centred. Keep a gap for outlines, including upward speech tails.
    return TITLE_SPACE - int(top) + 12


def draw_titles(draw, series, episode, strip, fonts, style, ink, origin, height):
    if strip.rasterized:
        return
    x0, y0 = origin
    if (
        y0 < TITLE_SPACE
        and y0 + height > 0
        and (heading := _heading(series, episode, strip, fonts, style))
    ):
        lines, size, stride, top = heading
        font = fonts["title"]
        if size != style.title_size:
            font = LY.load_font(style.bold_path or style.font_path, size)
        y = top - size / 4
        fill = ink(y)
        for line in lines:
            x = (strip.width - font.getlength(line)) / 2
            draw.text((x - x0, y - y0), line, font=font, fill=fill)
            y += stride
    ey = strip.height - END_SPACE / 2 - style.font_size / 2
    if y0 <= ey + style.font_size * 2 and y0 + height > ey:
        ew = fonts["text"].getlength(END_MARK)
        draw.text(
            ((strip.width - ew) / 2 - x0, ey - y0),
            END_MARK,
            font=fonts["text"],
            fill=(200, 200, 200) if ink(ey) == "white" else (90, 90, 90),
        )
