"""Shared snapshot and reference checks. These functions never write or call a model."""

import hashlib
import json
from collections import Counter

from ..models import Episode, Series
from ..pipeline.panel_refs import DIRECTIVE, authored_texts, references_in, target_id
from ..storage import Conflict


def check_revision(episode: Episode, expected: int) -> None:
    if episode.revision != expected:
        raise Conflict(
            f"episode {episode.id} changed (revision {episode.revision}, expected {expected})"
        )


def head(series: Series, episodes: list[Episode]) -> str:
    payload = [series.model_dump(mode="json"), [e.model_dump(mode="json") for e in episodes]]
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def snapshot(store, series_id: str) -> tuple[Series, list[Episode]]:
    return store.get_series(series_id), store.list_episodes(series_id)


def check_references(ep: Episode) -> None:
    """Orphaned recovery takes are allowed; dangling pointers are never silently discarded."""
    panels = {p.id for p in ep.panels}
    takes = {t.id for t in ep.takes}
    layers = {layer.id for layer in ep.strip.lettering}
    if len(takes) != len(ep.takes) or len(layers) != len(ep.strip.lettering):
        raise ValueError("duplicate take or lettering id")
    for take in ep.takes:
        if take.parent_take_id and take.parent_take_id not in takes:
            raise ValueError(f"missing parent take: {take.parent_take_id}")
    for panel in ep.panels:
        for source in panel_reference_ids(ep, panel):
            if source not in panels:
                raise ValueError(f"missing reference panel: {source}")
        for control in panel.controls:
            if control.source == "take" and control.take_id not in takes:
                raise ValueError(f"missing control take: {control.take_id}")
    if (set(ep.strip.panel_boxes) | set(ep.strip.crops)) - panels:
        raise ValueError("canvas refers to a missing panel")
    for layer in ep.strip.lettering:
        if (layer.panel_id and layer.panel_id not in panels) or (
            layer.bridge_to and layer.bridge_to not in panels
        ):
            raise ValueError(f"lettering {layer.id} refers to a missing panel")


def panel_reference_ids(episode, panel) -> set[str]:
    """Read authored references only; unknown reference variables cannot be relocated safely."""
    sources = {ref.panel_id for ref in panel.references if ref.panel_id}
    for text in (
        panel.description,
        panel.overrides.raw_prompt,
        panel.overrides.append_prompt,
    ):
        try:
            sources.update(references_in(text or "", episode))
        except ValueError as exc:
            raise Conflict(
                f"cannot relocate panel reference in {panel.id}: {exc}; "
                "resolve refer_image variables to an explicit panel ID first"
            ) from None
    return sources


def check_reference_variables(series, episode, panel) -> None:
    """Require explicit draft directives before relocating variable-generated references.

    Rewriting global variables would change unrelated episodes, and expanding an entire
    prompt would destroy its editable variables. Keep the authored source intact and
    reject only expansions that would introduce or alter a reference directive.
    """
    authored = [
        DIRECTIVE.findall(text or "")
        for text in (panel.description, panel.overrides.raw_prompt, panel.overrides.append_prompt)
    ]
    for variant in [None, *series.variants]:
        expanded = [
            DIRECTIVE.findall(text or "")
            for text in authored_texts(series, episode, panel, variant)
        ]
        if expanded != authored:
            raise Conflict(
                f"cannot relocate variable-generated panel reference in {panel.id}; "
                "write refer_image with an explicit panel ID in the draft first"
            )


def remap_panel_references(source, panel, panel_map) -> bool:
    """Preserve authored variables, normalizing literal ordinals before changing order/IDs.

    Only mutable draft fields are rewritten. Take parameter snapshots are historical
    evidence and intentionally retain their original IDs and image bindings.
    """
    changed = False
    for ref in panel.references:
        if ref.panel_id:
            resolved = panel_map[ref.panel_id]
            changed |= resolved != ref.panel_id
            ref.panel_id = resolved

    def replace(match):
        resolved = target_id(source, match[1])
        destination = panel_map[resolved]
        token = match[1].strip().strip("\"'")
        if token == resolved and destination == resolved:
            return match[0]
        return f"refer_image({destination})"

    for owner, field in (
        (panel, "description"),
        (panel.overrides, "raw_prompt"),
        (panel.overrides, "append_prompt"),
    ):
        value = getattr(owner, field)
        if value:
            updated = DIRECTIVE.sub(replace, value)
            changed |= value != updated
            setattr(owner, field, updated)
    return changed


def preserve_resequenced_references(series, episode, order, *, include_locked=False) -> None:
    """Stabilize surviving literal ordinals against the pre-edit episode.

    Append and no-op operations leave authored drafts alone. Variable-generated ordinal
    references are rejected only when their interpretation would change; global variable
    definitions and immutable take snapshots are never rewritten by structural editing.
    """
    old = {panel.id: index for index, panel in enumerate(episode.ordered_panels())}
    new = {pid: index for index, pid in enumerate(order)}
    removed = old.keys() - new.keys()
    shifted = {pid for pid in old.keys() & new.keys() if old[pid] != new[pid]}
    if not removed and not shifted:
        return
    for panel in episode.panels:
        if panel.id not in new:
            continue
        if any(ref.panel_id in removed for ref in panel.references):
            raise Conflict(f"cannot remove a panel referenced by {panel.id}")
        texts = (panel.description, panel.overrides.raw_prompt, panel.overrides.append_prompt)

        def affected(text):
            result = Counter()
            for match in DIRECTIVE.finditer(text or ""):
                token = match[1].strip().strip("\"'")
                try:
                    target = target_id(episode, match[1])
                except ValueError:
                    if "{" in token or token.isascii() and token.isdecimal():
                        raise Conflict(
                            f"cannot resequence unresolved panel reference in {panel.id}; "
                            "use an existing explicit panel ID first"
                        ) from None
                    continue  # A missing explicit ID remains the same missing identity.
                if target in removed:
                    raise Conflict(f"cannot remove panel {target}, referenced by {panel.id}")
                if token.isascii() and token.isdecimal() and target in shifted:
                    result[token] += 1
            return result

        literal = []
        for text in texts:
            # A variable inside a directive may resolve to an unaffected ordinal. Compare
            # after expansion before deciding whether that authored expression is unsafe.
            literal.append(
                Counter(
                    match[1].strip().strip("\"'")
                    for match in DIRECTIVE.finditer(text or "")
                    if match[1].strip().strip("\"'").isascii()
                    and match[1].strip().strip("\"'").isdecimal()
                )
            )
        for variant in [None, *series.variants]:
            for index, text in enumerate(authored_texts(series, episode, panel, variant)):
                if affected(text) - literal[index]:
                    raise Conflict(
                        f"cannot resequence variable-generated panel reference in {panel.id}; "
                        "write an explicit panel ID in the draft first"
                    )

        def replace(match):
            token = match[1].strip().strip("\"'")
            if not (token.isascii() and token.isdecimal()):
                return match[0]
            target = target_id(episode, match[1])
            return f"refer_image({target})" if target in shifted else match[0]

        updated = [DIRECTIVE.sub(replace, text) if text else text for text in texts]
        if list(texts) != updated:
            check_locked(episode, {panel.id}, include_locked)
            panel.description, panel.overrides.raw_prompt, panel.overrides.append_prompt = updated


def sequence(ep: Episode, panels) -> None:
    ep.panels = []
    for index, panel in enumerate(panels):
        panel.order = index
        ep.panels.append(panel)


def check_locked(ep: Episode, selected: set[str], include_locked: bool) -> None:
    if include_locked:
        return
    if any(p.locked and p.id in selected for p in ep.panels) or any(
        layer.locked and (layer.panel_id in selected or layer.bridge_to in selected)
        for layer in ep.strip.lettering
    ):
        raise Conflict("selection contains locked panels or lettering; set include_locked to edit")
