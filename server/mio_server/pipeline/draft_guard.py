"""Compare the inputs of one queued panel, independently of sibling deliveries."""

import hashlib
import json

from ..models import Episode, Panel, Series, VariantSet
from . import variables as V
from .story import apply_variant


def panel_values(series: Series, panel, variant: VariantSet | None = None) -> dict:
    """Panel ``values`` plus ``var.<name>`` for every {变量} (legacy variable bindings)."""
    table = V.table(
        series,
        panel,
        apply_variant(series.bible, variant),
        variant.style_id if variant else None,
        variant,
    )
    names = (
        set(series.variables)
        | {k for overlay in panel.preset_values.values() for k in overlay if k in table}
        | set(variant.variables if variant else {})
        | {k[1:] for k in panel.overrides.values if k.startswith("$")}
    )
    out = {f"var.{n}": V.expand(str(table[n]), table) for n in sorted(names)}
    out.update({k: v for k, v in panel.overrides.values.items() if not k.startswith("$")})
    return out


def draft_stamp(
    series: Series,
    episode: Episode,
    panel: Panel,
    variant: VariantSet | None,
    *,
    workflow_inputs: dict | None = None,
) -> str:
    bible = apply_variant(series.bible, variant)
    values = V.table(series, panel, bible, variant.style_id if variant else None, variant)
    data = panel.model_dump(
        mode="json",
        exclude={
            "order",
            "inset_align",
            "inset_scale",
            "gap_after",
            "transition_background",
            "locked",
            "motion",
            "album_source",
            "preset_values",
        },
    )
    data["lettering_mode"] = panel.lettering_mode or episode.lettering_mode
    overrides = data["overrides"]
    overrides["values"] = {k: v for k, v in overrides["values"].items() if not k.startswith("$")}
    if panel.overrides.raw_prompt is not None:
        overrides.pop("append_prompt")
        overrides.pop("negative_prompt")
        data.pop("description")
    else:
        data["cast"] = [
            ch.model_dump(mode="json")
            for pc in panel.characters
            if (ch := bible.character(pc.character_id))
        ]
        loc = bible.location(panel.location_id)
        style = bible.style(variant.style_id if variant else None)
        data["location"] = loc.model_dump(mode="json") if loc else None
        data["style"] = style.model_dump(mode="json") if style else None

    def resolve(value):
        if isinstance(value, dict):
            return {k: resolve(v) for k, v in value.items()}
        if isinstance(value, list):
            return [resolve(v) for v in value]
        return V.expand(value, values) if isinstance(value, str) and "{" in value else value

    resolved = resolve(data)
    if workflow_inputs is not None:
        resolved["workflow_inputs"] = workflow_inputs
    payload = json.dumps(resolved, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(payload.encode()).hexdigest()


def previous_draft(series: Series, episode: Episode, panel: Panel, meta: dict) -> bool:
    variant_id = meta.get("variant_id")
    stamp = meta.get("draft_stamp")
    if stamp:
        variant = next((v for v in series.variants if v.id == variant_id), None)
        if variant_id and variant is None:
            return True
        try:
            inputs = panel_values(series, panel, variant) if meta.get("workflow_inputs") else None
            if draft_stamp(series, episode, panel, variant, workflow_inputs=inputs) != stamp:
                return True
        except ValueError:
            # A new, invalid expansion must never prevent delivery of a paid result.
            return True
    for ref in meta.get("refs") or []:
        owner = ref.get("owner", "")
        if owner.startswith("panel:"):
            current = episode.adopted(owner[6:], variant_id)
            if current is None or current.asset_id != ref.get("asset_id"):
                return True
    return False
