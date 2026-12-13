"""Resolve a template's non-destructive, per-episode placement order."""

from ..models import Episode, Series
from .templates import AlbumTemplate


def order_ids(episode: Episode, series: Series, template: AlbumTemplate) -> list[str]:
    natural = [p.id for p in episode.ordered_panels()]
    if not template.edition or "reorder" not in template.edition.actions:
        return natural
    saved = series.edition_orders.get(template.id, {}).get(episode.id, [])
    current = set(natural)
    return list(dict.fromkeys(pid for pid in [*saved, *natural] if pid in current))
