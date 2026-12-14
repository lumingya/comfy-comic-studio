"""Cross-panel references use frozen prompts and final adopted outputs, with no real upstream."""

from __future__ import annotations

import copy
import time
from unittest import mock

from pydantic import ValidationError

from mio_server.comfy.compile import find_placeholders
from mio_server.jobs import ExecError, JobConflict
from mio_server.models import AssetRef, Bible, Character, Take, TakeStatus, VariantSet
from mio_server.pipeline import cloud_jobs
from mio_server.pipeline import panel_refs as PR
from mio_server.pipeline.compiler import compile_panel
from mio_server.pipeline.render import RenderError
from mio_server.render_models import RenderStage

from .test_compile_executor import image_pair_workflow, png
from .test_jobs import drain
from .test_render_qa import FakeCloudRenderer, Harness


class PanelReferenceTests(Harness):
    def configure(self, *, cloud=False, refine=False, candidates=1):
        profile = self.render.profile(None)
        profile.cloud_shape = cloud
        profile.cloud_refine = refine
        profile.candidates = candidates
        if not cloud:
            workflow = self.store.put_doc(image_pair_workflow("ref:1", "ref:2"))
            profile.draft = [RenderStage(id="reference", workflow_id=workflow.id)]
        self.store.put_doc(profile)
        return profile

    def prompt(self, panel_id, value, refs=()):
        def change(episode):
            panel = episode.panel(panel_id)
            panel.overrides.raw_prompt = value
            panel.reference_mode = "manual"
            panel.references = list(refs)

        self.store.update_episode(self.episode.id, change)

    def wait_item(self, job_id, index):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            item = self.engine.get(job_id)["items"][index]
            if item["state"] != "running":
                return item
            time.sleep(0.005)
        self.fail("worker did not settle")

    def test_asset_reference_has_exactly_one_source(self):
        self.assertEqual(AssetRef(panel_id="p01").asset_id, "")
        self.assertIsNone(AssetRef(asset_id="asset").panel_id)
        for body in ({}, {"asset_id": "asset", "panel_id": "p01"}, {"panel_id": " "}):
            with self.subTest(body=body), self.assertRaises(ValidationError):
                AssetRef(**body)
        with self.assertRaises(ValidationError):
            Bible(
                characters=[Character(name="Actor", age=25, references=[AssetRef(panel_id="p01")])]
            )

    def test_parser_sequence_ids_quotes_and_repetition(self):
        text = "refer_image(1), refer_image('p02') refer_image( 1 ) refer_image(\"p03\")"
        self.assertEqual(PR.references_in(text, self.episode), ["p01", "p02", "p03"])
        for text in (
            "refer_image(0)",
            "refer_image(99)",
            "refer_image(no-such)",
            "refer_image(1",
            "refer_image(foo(bar))",
        ):
            with self.subTest(text=text), self.assertRaises(ValueError):
                PR.references_in(text, self.episode)

    def test_raw_append_and_description_compile_to_aligned_slots(self):
        asset = self.assets.put(png(), source="test").id
        self.prompt(
            "p02", "refer_image(1) walks", [AssetRef(asset_id=asset), AssetRef(panel_id="p01")]
        )
        episode = self.store.get_episode(self.episode.id)
        panel = episode.panel("p02")
        panel.description = "refer_image(p01) opens a door"
        panel.overrides.append_prompt = "refer_image(1)"
        refs, edges = PR.choices(self.series, episode, panel, selected={"p01", "p02"})
        self.assertEqual(edges, ("p01",))
        self.assertEqual(len(refs), 2)
        for raw in (True, False):
            if not raw:
                panel.overrides.raw_prompt = None
            compiled = compile_panel(
                self.series, episode, panel, dialect="natural", references=refs
            )
            self.assertIn("参考图2", compiled.positive)
            self.assertNotIn("refer_image", compiled.positive)

    def test_variable_expanded_directives_are_validated_before_submit(self):
        self.store.update_series(
            self.series.id, lambda series: series.variables.update(source="99")
        )
        self.prompt("p02", "refer_image({source})")
        with self.assertRaises(RenderError):
            self.render.render(self.episode.id)
        self.assertEqual(self.engine.list(), [])

    def test_directives_preserve_single_variable_expansion_and_escaped_braces(self):
        values = {
            "a": "{b}",
            "b": "{c}",
            "c": "{d}",
            "d": "{e}",
            "e": "{f}",
            "f": "DONE",
            "source": "1",
            "directive": "refer_image({source})",
        }
        self.series.variables.update(values)
        panel = self.episode.panel("p02")
        panel.reference_mode = "manual"
        for source, expected in (
            ("{a} refer_image(1), {{literal}}", "{f} 参考图1, {literal}"),
            ("{directive} {{literal}}", "参考图1 {literal}"),
        ):
            with self.subTest(source=source):
                panel.overrides.raw_prompt = source
                compiled = compile_panel(self.series, self.episode, panel, seed=1)
                self.assertEqual(compiled.positive, expected)
                self.assertEqual(compiled.unresolved, [])
                self.assertEqual(panel.overrides.raw_prompt, source)
        panel.overrides.raw_prompt = None
        panel.overrides.append_prompt = "{a} {directive} {{literal}}"
        panel.description = "refer_image({source}) opens a door"
        compiled = compile_panel(self.series, self.episode, panel, dialect="natural", seed=1)
        self.assertIn("{f} 参考图1 {literal}", compiled.positive)
        self.assertIn("参考图1 opens a door", compiled.positive)
        self.assertNotIn("refer_image", compiled.positive)
        self.assertEqual(compiled.unresolved, [])

    def test_profile_and_bible_directives_fail_clearly_without_guessing_slots(self):
        panel = self.episode.panel("p02")
        panel.reference_mode = "manual"
        for dialect in ("tags", "natural"):
            with self.subTest(dialect=dialect):
                panel.overrides.raw_prompt = None
                with self.assertRaisesRegex(ValueError, "跨幕引用仅支持"):
                    compile_panel(
                        self.series,
                        self.episode,
                        panel,
                        dialect=dialect,
                        quality=["refer_image(1)"],
                        seed=1,
                    )
        panel.overrides.raw_prompt = "refer_image(1)"
        self.assertEqual(
            compile_panel(self.series, self.episode, panel, quality=["refer_image(3)"]).positive,
            "参考图1",
        )
        panel.overrides.raw_prompt = None
        self.series.bible.character("lin").description = "refer_image(1) character sheet"
        with self.assertRaisesRegex(ValueError, "跨幕引用仅支持"):
            compile_panel(self.series, self.episode, panel, dialect="natural", seed=1)
        panel.overrides.raw_prompt = "plain"
        panel.overrides.raw_negative = "refer_image(1)"
        with self.assertRaisesRegex(ValueError, "跨幕引用仅支持"):
            compile_panel(self.series, self.episode, panel, seed=1)

    def test_explicit_mismatched_reference_choices_report_configuration_error(self):
        panel = self.episode.panel("p02")
        panel.overrides.raw_prompt = "refer_image(1)"
        with self.assertRaisesRegex(ValueError, "未分配参考图槽位"):
            compile_panel(self.series, self.episode, panel, references=[], seed=1)

    def test_rejects_self_cycle_and_missing_unselected_source(self):
        for first, second, selected in (
            ("refer_image(1)", "plain", None),
            ("refer_image(2)", "refer_image(1)", None),
            ("plain", "refer_image(1)", ["p02"]),
        ):
            self.prompt("p01", first)
            self.prompt("p02", second)
            with self.subTest(first=first, second=second), self.assertRaises(RenderError):
                self.render.render(self.episode.id, selected)
        self.assertEqual(self.engine.list(), [])

    def test_adopted_reference_is_static_without_edge_even_if_selected(self):
        aid = self.assets.put(png(), source="test").id
        self.store.update_episode(
            self.episode.id,
            lambda ep: ep.takes.append(
                Take(panel_id="p01", asset_id=aid, status=TakeStatus.adopted)
            ),
        )
        self.prompt("p02", "refer_image(1)")
        job = self.render.render(self.episode.id, ["p02"])
        item = job["items"][0]
        self.assertEqual(item["depends_on"], [])
        self.assertEqual(item["input"]["meta"]["refs"][0]["asset_id"], aid)

    def test_cycle_still_rejected_when_every_source_is_already_adopted(self):
        aid = self.assets.put(png(), source="test").id
        self.store.update_episode(
            self.episode.id,
            lambda ep: ep.takes.extend(
                [
                    Take(panel_id=pid, asset_id=aid, status=TakeStatus.adopted)
                    for pid in ("p01", "p02")
                ]
            ),
        )
        self.prompt("p01", "refer_image(2)")
        self.prompt("p02", "refer_image(1)")
        with self.assertRaises(RenderError):
            self.render.render(self.episode.id, ["p01", "p02"])

    def test_local_placeholder_binds_both_graph_and_uploads_and_preserves_static_order(self):
        self.configure()
        static = self.assets.put(png((1, 2, 3)), source="test").id
        # This workflow requires both image slots on each panel.
        self.prompt("p01", "first", [AssetRef(asset_id=static), AssetRef(asset_id=static)])
        self.prompt("p02", "refer_image(1) continues", [AssetRef(asset_id=static)])
        job = self.render.render(self.episode.id, ["p01", "p02"], candidates=2)
        frozen = copy.deepcopy(job["items"][2]["input"])
        self.assertEqual(job["items"][2]["depends_on"], [0])
        self.assertEqual(frozen["meta"]["refs"][1]["asset_id"], PR.panel_placeholder("p01"))
        episode = self.run_job(job)
        source = episode.adopted("p01")
        self.assertIsNotNone(source)
        done = self.engine.get(job["id"])
        bound = done["items"][2]["bound_input"]
        self.assertEqual(done["items"][2]["input"], frozen)
        self.assertEqual(bound["meta"]["refs"][0]["asset_id"], static)
        self.assertEqual(bound["meta"]["refs"][1]["asset_id"], source.asset_id)
        self.assertEqual(set(bound["stages"][0]["uploads"].values()), {static, source.asset_id})
        self.assertEqual(
            set(find_placeholders(bound["stages"][0]["graph"]).values()), {static, source.asset_id}
        )

    def test_local_missing_reference_slots_warn_without_losing_dependency(self):
        self.prompt("p02", "refer_image(1)")
        job = self.render.render(self.episode.id, ["p01", "p02"], candidates=1)
        item = job["items"][1]
        self.assertEqual(item["depends_on"], [0])
        self.assertTrue(
            any("参考图 1 未写入" in warning for warning in item["input"]["stages"][0]["warnings"])
        )
        self.run_job(job)

    def test_cloud_frozen_request_binds_without_rereading_draft_text(self):
        self.configure(cloud=True)
        self.prompt("p01", "first")
        self.prompt("p02", "refer_image(1) original clothing")
        job = self.render.render(self.episode.id, ["p01", "p02"], idempotency_key="diary-frozen")
        self.prompt("p02", "changed after submit")
        with mock.patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer):
            episode = self.run_job(job)
        item = self.engine.get(job["id"])["items"][1]
        request = item["bound_input"]["request"]["requested"]
        self.assertEqual(request["prompt"], "参考图1 original clothing")
        self.assertEqual(request["refs"][0]["asset_id"], episode.adopted("p01").asset_id)
        self.assertNotIn("__panel_ref:", str(item["result"]))
        again = self.render.render(self.episode.id, ["p01", "p02"], idempotency_key="diary-frozen")
        self.assertEqual(again["id"], job["id"])
        self.assertEqual(again["snapshot_sha"], job["snapshot_sha"])
        with self.assertRaises(JobConflict):
            self.render.render(self.episode.id, ["p02"], idempotency_key="diary-frozen")

    def test_hybrid_dependency_waits_for_same_job_final_refinement(self):
        self.configure(cloud=True, refine=True)
        self.prompt("p01", "first")
        self.prompt("p02", "refer_image(1) continues")
        job = self.render.render(self.episode.id, ["p01", "p02"], adopt_first=True)
        self.assertEqual([item["depends_on"] for item in job["items"]], [[], [0], [1], [2]])
        with mock.patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer):
            episode = self.run_job(job)
        self.assertEqual(len(self.engine.list()), 1)
        final = episode.adopted("p01")
        self.assertEqual(final.stage, "draft")
        self.assertIsNotNone(final.parent_take_id)
        item = self.engine.get(job["id"])["items"][2]
        self.assertEqual(
            item["bound_input"]["request"]["requested"]["refs"][0]["asset_id"], final.asset_id
        )

    def test_variant_sources_do_not_cross_bind(self):
        self.configure(cloud=True)
        self.store.update_series(
            self.series.id,
            lambda series: series.variants.append(VariantSet(id="alternate", name="Alternate")),
        )
        self.prompt("p02", "refer_image(1)")
        job = self.render.render(self.episode.id, ["p01", "p02"], variant_ids=[None, "alternate"])
        self.assertEqual([item["depends_on"] for item in job["items"]], [[], [0], [], [2]])
        with mock.patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer):
            episode = self.run_job(job)
        self.assertIsNotNone(episode.adopted("p01", "alternate"))

    def test_deleted_source_is_recoverable_failure_before_any_downstream_send(self):
        self.configure(cloud=True)
        self.prompt("p02", "refer_image(1)")
        job = self.render.render(self.episode.id, ["p01", "p02"])
        with mock.patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer):
            self.engine.tick()
            self.assertEqual(self.wait_item(job["id"], 0)["state"], "complete")
            self.store.update_episode(
                self.episode.id,
                lambda ep: setattr(ep, "panels", [p for p in ep.panels if p.id != "p01"]),
            )
            done = drain(self.engine, job["id"])
        item = done["items"][1]
        self.assertEqual(item["state"], "failed")
        self.assertEqual(item["error"]["kind"], "panel_reference_missing")
        self.assertFalse(item["sent"])

    def test_bound_reference_is_retained_across_explicit_retry(self):
        self.configure(cloud=True)
        self.prompt("p02", "refer_image(1)")
        job = self.render.render(self.episode.id, ["p01", "p02"])
        real_execute = self.engine.executors["cloud.render"].execute

        def execute(ctx):
            if ctx.idx == 1:
                ctx.input = self.render.bind_references(ctx)
                raise ExecError("unsent diagnostic failure", sent=False)
            return real_execute(ctx)

        with (
            mock.patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer),
            mock.patch.object(self.engine.executors["cloud.render"], "execute", execute),
        ):
            done = drain(self.engine, job["id"])
        bound = done["items"][1]["bound_input"]
        other = self.assets.put(png((4, 5, 6)), source="test").id

        def replace(ep):
            for take in ep.takes:
                take.status = TakeStatus.candidate
            ep.takes.append(Take(panel_id="p01", asset_id=other, status=TakeStatus.adopted))

        self.store.update_episode(self.episode.id, replace)
        self.engine.retry(job["id"], indexes=[1])
        with mock.patch.object(cloud_jobs, "CloudRenderer", FakeCloudRenderer):
            self.run_job(job)
        self.assertEqual(self.engine.get(job["id"])["items"][1]["bound_input"], bound)
