"""Resolve saved lettering from author templates without consuming escapes twice."""

from . import variables as V


def resolve_lettering(series, episode, strip):
    panels = {panel.id: panel for panel in episode.panels}
    for layer in strip.lettering:
        raw = layer.source_text if layer.source_text is not None else layer.text
        if layer.source_location_id is not None:
            location = series.bible.location(layer.source_location_id)
            if location is not None:
                raw = location.name.replace("{", "{{").replace("}", "}}")
        panel = panels.get(layer.panel_id)
        values = V.table(series, panel) if panel is not None else V.series_table(series)
        layer.source_text = raw
        layer.text = V.display(raw, values)
