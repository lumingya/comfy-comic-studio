"""Resolve saved lettering from author templates without consuming escapes twice."""

from unicodedata import east_asian_width, normalize

from . import variables as V


def lettering_key(text: str) -> str:
    """Compare manual wraps without changing the displayed text or its source template."""
    parts = []
    for segment in normalize("NFC", text).splitlines():
        # Preserve word boundaries even when a tab or several spaces become a line break.
        line = " ".join(segment.split())
        if not line:
            continue
        # A wrap beside a full-width character adds no space. Preserve word breaks
        # in other scripts, including accented names and non-Latin alphabets.
        if parts:
            left, right = parts[-1][-1], line[0]
            if (
                east_asian_width(left) not in {"W", "F"}
                and east_asian_width(right) not in {"W", "F"}
                and left not in "([{"
                and right not in ",.!?;:)]}"
            ):
                parts.append(" ")
        parts.append(line)
    return "".join(parts)


def model_lettered(take):
    """A new draft or a later dialogue edit cannot alter the pixels of an adopted take."""
    return take is not None and take.parameter_snapshot.get("lettering_mode") == "model"


def model_lettered_panels(episode, variant_id=None):
    return {
        take.panel_id
        for take in episode.takes
        if take.variant_id == variant_id and take.status == "adopted" and model_lettered(take)
    }


def manual_layer(layer):
    return layer.manual_text or (layer.source_text is None and layer.source_location_id is None)


def visible_layers(layers, model_panels):
    return [layer for layer in layers if layer.panel_id not in model_panels or manual_layer(layer)]


def resolve_lettering(series, episode, strip, variant_id=None, *, preserve_hidden=False):
    """Expand only visible layers. Editing must retain hidden, hand-positioned groups."""
    visible = visible_layers(strip.lettering, model_lettered_panels(episode, variant_id))
    if not preserve_hidden:
        strip.lettering = visible
    panels = {panel.id: panel for panel in episode.panels}
    for layer in visible:
        layer.manual_text = manual_layer(layer)
        raw = layer.source_text if layer.source_text is not None else layer.text
        if layer.source_location_id is not None:
            location = series.bible.location(layer.source_location_id)
            if location is not None:
                raw = location.name.replace("{", "{{").replace("}", "}}")
        panel = panels.get(layer.panel_id)
        values = V.table(series, panel) if panel is not None else V.series_table(series)
        layer.source_text = raw
        layer.text = V.display(raw, values)
