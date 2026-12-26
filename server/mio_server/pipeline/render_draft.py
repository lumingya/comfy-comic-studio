"""Plan draft candidates and route immutable render requests to the job engine.

Mixed into RenderService; shares its profile/workflow snapshots, seeded randomness,
stage compiler and cloud route. Candidate selection remains explicit in the result.
"""

from __future__ import annotations

from ..jobs import COMFY, ItemSpec
from ..jobs.types import JobItemChanged
from ..models import Episode, Series
from ..queue import default_window, fillable_draft_ids
from ..render_models import RenderProfile
from . import panel_refs as PR
from .compiler import compile_panel
from .draft_guard import draft_stamp, panel_values
from .node_overrides import node_overrides
from .refs import reference_values
from .render_composition import KEY as COMPOSITION
from .render_edits import RenderError
from .render_history import check_draft_submission


class DraftPlanningMixin:
    def plan_panel(
        self,
        series: Series,
        episode: Episode,
        panel,
        profile: RenderProfile,
        *,
        candidates: int,
        variant=None,
        adopt_first: bool = False,
        adopt_replace: bool = False,
        references=None,
    ) -> list[ItemSpec]:
        specs = []
        refs = (
            references if references is not None else PR.choices(series, episode, panel, variant)[0]
        )
        ref_values = reference_values(refs)
        extra = panel_values(series, panel, variant)
        prepared = None
        stamp = draft_stamp(series, episode, panel, variant, workflow_inputs=extra)
        current = episode.adopted(panel.id, variant.id if variant else None)
        for k in range(candidates):
            pp = compile_panel(
                series,
                episode,
                panel,
                dialect=profile.dialect,
                variant=variant,
                quality=profile.quality_tags,
                negative=profile.negative_tags,
                rng=self.rng,
                base_width=profile.base_width,
                references=refs,
            )
            self.prompt_hook(pp, series, episode, panel)
            if prepared is None:
                prepared = self.prepare_composition(
                    series, episode, panel, pp.width, pp.height, profile.dialect, variant
                )
            base = {
                "prompt": pp.positive,
                "negative": pp.negative,
                "seed": pp.seed,
                "width": pp.width,
                "height": pp.height,
                **ref_values,
                COMPOSITION: prepared,
                **extra,
            }
            if series.generation:
                # Task sizes stay as imported unless the author explicitly overrides them.
                for name in ("width", "height"):
                    if (
                        getattr(series.generation, name) is None
                        and getattr(panel.overrides, name) is None
                        and name not in extra
                    ):
                        base.pop(name, None)
            later = {
                "prompt": pp.positive,
                "negative": pp.negative,
                "seed": pp.seed,
                **extra,
            }
            stages, feeds = self._chain(
                profile.draft,
                base,
                later,
                node_overrides(series, panel, variant),
                pp.loras,
                panel.overrides.slot_overrides,
            )
            group = profile.model_group or stages[0].get("checkpoint") or ""
            meta = {
                "episode_id": episode.id,
                "panel_id": panel.id,
                "variant_id": variant.id if variant else None,
                "stage": "draft",
                "seed": pp.seed,
                "prompt": pp.positive,
                "negative": pp.negative,
                "width": pp.width,
                "height": pp.height,
                "profile_id": profile.id,
                "dialect": pp.dialect,
                "raw": pp.raw,
                "lettering_mode": pp.lettering_mode,
                "lettering_texts": pp.lettering_texts,
                "draft_stamp": stamp,
                "workflow_inputs": True,
                "refs": [r.to_json() for r in refs],
                "candidate": k,
            }
            if adopt_first or (adopt_replace and k == 0):
                meta["adopt_first"] = True
            if adopt_replace and k == 0:
                meta["adopt_replace"] = True
                meta["replace_take_id"] = current.id if current else None
            specs.append(
                ItemSpec(
                    input={"stages": stages, "feeds": feeds, "meta": meta},
                    resource=COMFY,
                    group=group,
                    instances=tuple(profile.instances),
                    label=f"第 {panel.order + 1} 格 · 候选 {k + 1}",
                )
            )
        return specs

    def _render(
        self,
        episode_id: str,
        panel_ids: list[str] | None = None,
        profile_id: str | None = None,
        candidates: int | None = None,
        variant_ids: list[str | None] | None = None,
        idempotency_key: str | None = None,
        priority: int = 0,
        qa: bool = False,
        adopt_first: bool = False,
        adopt_replace: bool = False,
        *,
        only_missing: bool = False,
        expected_blank_ids: list[str] | None = None,
        confirm_uncertain: bool = False,
        review_version: str | None = None,
    ) -> dict | None:
        episode = self.store.get_episode(episode_id)
        series = self.store.get_series(episode.series_id)
        profile = self.profile(profile_id, series)
        ordered = episode.ordered_panels()
        panels = [p for p in ordered if panel_ids is None or p.id in panel_ids]
        if expected_blank_ids is not None:
            expected = set(expected_blank_ids)
            if (
                not panel_ids
                or not expected
                or len(expected) != len(expected_blank_ids)
                or any(not pid.strip() for pid in expected)
                or not expected.issubset(panel_ids)
                or (variant_ids and variant_ids != [None])
                or only_missing
            ):
                raise RenderError("预期空白分幕必须是本次显式选择的基础分幕，且不能重复")
            if len(panels) != len(set(panel_ids)):
                raise JobItemChanged()
        if only_missing:
            # A worker may deliver between lane selection and this frozen draft.
            # Do not treat that new take as an explicitly requested redraw.
            missing = fillable_draft_ids(self.engine, series, episode, panels)
            panels = [p for p in panels if p.id in missing]
            if not panels:
                return None
        if not panels:
            if review_version is not None:
                raise JobItemChanged()
            raise RenderError("没有要出图的格")
        try:
            variants = self._variants(series, variant_ids)
        except RenderError:
            if review_version is not None:
                raise JobItemChanged() from None
            raise
        selected = [
            (
                variant,
                panel,
                self.profile(
                    panel.overrides.profile_id
                    or (variant.profile_id if variant else None)
                    or profile.id
                ),
            )
            for variant in variants
            for panel in panels
        ]
        canceled = check_draft_submission(
            self.engine,
            series,
            episode,
            selected,
            intent=self._local.render_request,
            idempotency_key=idempotency_key,
            confirm_uncertain=confirm_uncertain,
            review_version=review_version,
        )
        references, dependencies = {}, {}
        try:
            for variant in variants:
                edges = {}
                for panel in panels:
                    key = (variant.id if variant else None, panel.id)
                    references[key], dependencies[key] = PR.choices(
                        series, episode, panel, variant, selected={p.id for p in panels}
                    )
                    edges[panel.id] = tuple(
                        ref.owner[6:] for ref in references[key] if ref.owner.startswith("panel:")
                    )
                PR.validate_graph(edges)
        except ValueError as exc:
            raise RenderError(str(exc)) from None
        required = {(key[0], parent) for key, parents in dependencies.items() for parent in parents}
        routes = {prof.cloud_shape for _, _, prof in selected}
        for _, _, prof in selected:
            self.require_bound_profile(prof)
        if len(routes) > 1:
            raise RenderError("同一批任务不能混用本地与云端出图配置，请分开提交")
        if routes == {True}:
            return self._render_hybrid(
                series,
                episode,
                profile,
                selected,
                idempotency_key,
                priority,
                qa,
                candidates=candidates,
                adopt_first=adopt_first,
                adopt_replace=adopt_replace,
                references=references,
                dependencies=dependencies,
                required=required,
                approved=canceled,
            )
        specs = []
        for variant, panel, prof in selected:
            specs += self.plan_panel(
                series,
                episode,
                panel,
                prof,
                candidates=candidates
                or (series.generation.candidates if series.generation else prof.candidates),
                variant=variant,
                adopt_first=adopt_first or (variant.id if variant else None, panel.id) in required,
                adopt_replace=adopt_replace,
                references=references[(variant.id if variant else None, panel.id)],
            )
        alternatives = PR.connect_items(specs, dependencies, episode, approved=canceled)
        title = f"{series.title} · {episode.title} · {len(panels)} 格草稿"
        return self.engine.submit(
            "comfy.render",
            specs,
            {
                "episode_id": episode.id,
                "profile_id": profile.id,
                "qa": qa,
                "purpose": "draft",
                **({"candidate_groups": alternatives} if alternatives else {}),
                "render_request": getattr(self._local, "render_request", None),
            },
            title=title,
            idempotency_key=idempotency_key,
            window=default_window(self.store, series) or self.auto_window(),
            priority=priority,
            owner=episode.id,
            **self.generation_limits(),
        )

    def _variants(self, series: Series, variant_ids):
        if not variant_ids:
            return [None]
        by_id = {v.id: v for v in series.variants}
        out = []
        for vid in variant_ids:
            if vid is None:
                out.append(None)
            elif vid in by_id:
                out.append(by_id[vid])
            else:
                raise RenderError(f"批量变体不存在：{vid}")
        return out
