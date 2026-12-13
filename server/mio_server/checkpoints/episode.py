"""Project an episode checkpoint into the current work, leaving sibling episodes untouched."""

from ..models import Episode, TakeStatus
from ..storage import Conflict
from .models import WorkSnapshot


def episode_target(current: WorkSnapshot, saved: WorkSnapshot) -> WorkSnapshot:
    live, target = current.episodes[0], saved.episodes[0].model_copy(deep=True)
    if live.id != target.id or live.series_id != target.series_id or target.deleted_at:
        raise Conflict("这份存档不属于当前话")
    # Episode order belongs to the serial. A new ordering must survive an episode-only restore.
    target.order = live.order
    known = {take.id: take for take in target.takes}
    for take in live.takes:
        if take.id in known:
            if known[take.id].asset_id != take.asset_id:
                raise Conflict("存档中的候选图标识与当前素材冲突")
            continue
        retained = take.model_copy(deep=True)
        if retained.status == TakeStatus.adopted:
            retained.status = TakeStatus.candidate
        target.takes.append(retained)
    return WorkSnapshot(series=current.series, episodes=[target], episode_id=target.id)


def episode_changes(live: Episode, target: Episode) -> dict[str, int]:
    panels = {panel.id: panel for panel in live.panels}
    saved = {panel.id: panel for panel in target.panels}
    old = {
        (take.panel_id, take.variant_id): take.id
        for take in live.takes
        if take.status == TakeStatus.adopted
    }
    new = {
        (take.panel_id, take.variant_id): take.id
        for take in target.takes
        if take.status == TakeStatus.adopted
    }
    return {
        "added": len(saved.keys() - panels.keys()),
        "removed": len(panels.keys() - saved.keys()),
        "changed": sum(panels[pid] != saved[pid] for pid in panels.keys() & saved.keys()),
        "selections": sum(old.get(key) != new.get(key) for key in old.keys() | new.keys()),
        "layout": int(live.strip != target.strip),
        "title": int(live.title != target.title),
        "synopsis": int(live.synopsis != target.synopsis),
        "base_prompt": int(live.base_prompt != target.base_prompt),
        "lettering_mode": int(live.lettering_mode != target.lettering_mode),
    }
