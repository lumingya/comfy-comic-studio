"""Exercise reference combinations with real stores and offline image-provider boundaries."""

from __future__ import annotations

import copy
import hashlib
import queue
import re
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from mio_server.comfy.client import OutputImage, RunResult
from mio_server.context import AppContext
from mio_server.models import AssetRef, Episode, Panel, PanelOverrides, Series, Take, TakeStatus
from mio_server.pipeline import cloud_jobs
from mio_server.render_models import ComfyInstance, RenderStage

from .test_compile_executor import FakeClient, png
from .test_render_qa import FakeVLM


class ProcessLost(BaseException):
    """Leave the running database row intact at a simulated process-loss boundary."""


class OfflineImages:
    """Observe actual provider image bytes and return distinguishable small PNGs."""

    def __init__(self):
        self.lock = threading.Lock()
        self.starts = queue.Queue()
        self.calls = []
        self.files = {}
        self.seed_candidates = {}
        self.gates = {}
        self.observer = None
        self.crash_upload = None
        self.crashed = threading.Event()

    @staticmethod
    def image(stage, frame, candidate=0):
        return png((30 + frame * 20, 30 + candidate * 80, 50 if stage == "cloud" else 180))

    def index_job(self, job):
        for item in job["items"]:
            meta = item["input"]["meta"]
            self.seed_candidates[meta["seed"]] = meta["candidate"]

    def observe(self, stage, frame, candidate, prompt, refs):
        call = {
            "stage": stage,
            "frame": frame,
            "candidate": candidate,
            "prompt": prompt,
            "refs": list(refs),
        }
        if self.observer:
            self.observer(call)
        with self.lock:
            self.calls.append(call)
        self.starts.put(call)
        gate = self.gates.get((stage, frame, candidate))
        if gate is not None and not gate.wait(10):
            raise AssertionError("offline provider gate was not released")

    def release(self):
        for gate in self.gates.values():
            gate.set()

    def client(self, base_url):
        images = self

        class Client(FakeClient):
            def upload_image(self, data, filename, subfolder="mio"):
                if images.crash_upload == data:
                    images.crash_upload = None
                    images.crashed.set()
                    raise ProcessLost()
                name = "offline/" + hashlib.sha256(data).hexdigest()
                with images.lock:
                    images.files[name] = data
                return name

            def run(self, graph, outputs, on_event=None, timeout=0, on_queued=None, cancelled=None):
                prompt = next(
                    node["inputs"]["text"]
                    for node in graph.values()
                    if "FRAME:" in str(node["inputs"].get("text", ""))
                )
                frame = int(re.search(r"FRAME:([0-9]+)", prompt)[1])
                seed = next(
                    node["inputs"]["seed"] for node in graph.values() if "seed" in node["inputs"]
                )
                candidate = images.seed_candidates[seed]
                refs = [
                    images.files[node["inputs"]["image"]]
                    for _, node in sorted(graph.items(), key=lambda pair: int(pair[0]))
                    if isinstance(node["inputs"].get("image"), str)
                    and node["inputs"]["image"] in images.files
                ]
                prompt_id = f"offline-{frame}-{candidate}"
                if on_queued:
                    on_queued(prompt_id)
                images.observe("local", frame, candidate, prompt, refs)
                return RunResult(
                    prompt_id,
                    [
                        OutputImage(
                            str(outputs[0]),
                            "frame.png",
                            "",
                            "output",
                            images.image("local", frame, candidate),
                        )
                    ],
                    0.0,
                )

        return Client(base_url)

    def renderer(self):
        images = self

        class Renderer:
            def __init__(self, client):
                pass

            def panel(self, story, panel, sheets, *, prompt, request, references):
                frame = int(re.search(r"FRAME:([0-9]+)", prompt)[1])
                candidate = images.seed_candidates[request["requested"]["seed"]]
                images.observe("cloud", frame, candidate, prompt, references or [])
                return images.image("cloud", frame, candidate), {"model": "offline"}

        return Renderer


class DiaryReferenceCombinationTests(unittest.TestCase):
    def open(self, root, images):
        ctx = AppContext.create(
            root,
            autostart=False,
            comfy_client_factory=images.client,
            seed_instance=False,
            llm_factory=FakeVLM,
        )
        ctx.store.put_doc(
            ComfyInstance(id="offline", base_url="http://offline.invalid", capacity=3)
        )
        ctx.refresh_instances()
        ctx.engine.pool.local_capacity = 3
        ctx.engine.poll = 60
        return ctx

    def prepare(self, ctx, *, cloud, hybrid=False, frames=2, slots=1):
        static = [
            ctx.assets.put(png((5, 20 + index * 30, 6)), source="offline reference").id
            for index in range(max(2, slots))
        ]
        workflow = ctx.render.workflow("builtin_t2i_sdxl").model_copy(deep=True)
        workflow.id, workflow.name = "offline-references", "Offline references"
        output = next(
            node
            for node in workflow.graph.values()
            if node["class_type"] in ("SaveImage", "PreviewImage")
        )
        previous = output["inputs"]["images"]
        for index in range(slots):
            workflow.graph[str(90 + index)] = {
                "class_type": "LoadImage",
                "inputs": {"image": "unused.png"},
                "_meta": {"title": f"[mio:ref:{index + 1}]"},
            }
            batch_id = str(120 + index)
            workflow.graph[batch_id] = {
                "class_type": "ImageBatch",
                "inputs": {"image1": previous, "image2": [str(90 + index), 0]},
            }
            previous = [batch_id, 0]
        output["inputs"]["images"] = previous
        ctx.store.put_doc(workflow)
        profile = ctx.render.profile(None).model_copy(deep=True)
        profile.id, profile.name = "reference-combinations", "Reference combinations"
        profile.instances = ["offline"]
        profile.cloud_shape, profile.cloud_refine = cloud, hybrid
        profile.draft = [RenderStage(id="draft", workflow_id=workflow.id)]
        ctx.store.put_doc(profile)
        series = ctx.store.create_series(Series(title="Offline reference combinations"))
        episode = ctx.store.create_episode(
            Episode(
                series_id=series.id,
                title="A quiet afternoon",
                order=0,
                panels=[
                    Panel(
                        id=f"frame{number}",
                        order=number * 10,
                        reference_mode="manual",
                        references=[AssetRef(asset_id=static[index]) for index in range(slots)],
                        overrides=PanelOverrides(raw_prompt=f"FRAME:{number}"),
                    )
                    for number in range(1, frames + 1)
                ],
            )
        )
        return profile, episode, static

    def reference(self, ctx, episode, frame, source):
        def mutate(ep):
            panel = ep.panel(f"frame{frame}")
            panel.references = [AssetRef(panel_id=f"frame{source}")]
            panel.overrides.raw_prompt = f"FRAME:{frame} refer_image({source}) continues the scene"

        ctx.store.update_episode(episode.id, mutate)

    def wait_for(self, condition):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            value = condition()
            if value:
                return value
            time.sleep(0.005)
        self.fail("offline integration condition did not become true")

    def test_local_and_cloud_five_frames_fill_vacancies_with_real_adopted_asset_bytes(self):
        for cloud in (False, True):
            with self.subTest(cloud=cloud), tempfile.TemporaryDirectory() as directory:
                images = OfflineImages()
                ctx = self.open(Path(directory), images)
                try:
                    profile, episode, _ = self.prepare(ctx, cloud=cloud, frames=5)
                    self.reference(ctx, episode, 2, 1)
                    self.reference(ctx, episode, 3, 2)
                    stage = "cloud" if cloud else "local"
                    images.gates = {(stage, frame, 0): threading.Event() for frame in (1, 4, 5)}

                    def observe(call):
                        if call["frame"] in (2, 3):
                            source = ctx.store.get_episode(episode.id).adopted(
                                f"frame{call['frame'] - 1}"
                            )
                            self.assertIsNotNone(source)
                            self.assertTrue(ctx.assets.exists(source.asset_id))
                            self.assertEqual(call["refs"], [ctx.assets.read(source.asset_id)])

                    images.observer = observe
                    job = ctx.render.render(
                        episode.id, profile_id=profile.id, candidates=1, adopt_first=True
                    )
                    images.index_job(job)
                    ctx.engine.set_window(job["id"], 3)
                    with mock.patch.object(cloud_jobs, "CloudRenderer", images.renderer()):
                        ctx.engine.start()
                        self.assertEqual(
                            {images.starts.get(timeout=5)["frame"] for _ in range(3)}, {1, 4, 5}
                        )
                        self.assertIsNone(ctx.store.get_episode(episode.id).adopted("frame1"))
                        images.gates[(stage, 1, 0)].set()
                        self.assertEqual(images.starts.get(timeout=5)["frame"], 2)
                        self.assertEqual(images.starts.get(timeout=5)["frame"], 3)
                        items = ctx.engine.get(job["id"])["items"]
                        self.assertEqual(
                            [items[index]["state"] for index in (3, 4)], ["running", "running"]
                        )
                        self.assertFalse(images.gates[(stage, 4, 0)].is_set())
                        self.assertFalse(images.gates[(stage, 5, 0)].is_set())
                        images.release()
                        self.assertEqual(
                            ctx.engine.wait(job["id"], timeout=8)["state"], "completed"
                        )
                    saved = ctx.store.get_episode(episode.id)
                    self.assertTrue(
                        all(saved.adopted(f"frame{frame}") is not None for frame in range(1, 6))
                    )
                finally:
                    images.release()
                    ctx.close()

    def test_cloud_and_hybrid_two_candidates_wait_for_candidate_zero_final_image(self):
        for hybrid in (False, True):
            with self.subTest(hybrid=hybrid), tempfile.TemporaryDirectory() as directory:
                images = OfflineImages()
                ctx = self.open(Path(directory), images)
                try:
                    profile, episode, _ = self.prepare(ctx, cloud=True, hybrid=hybrid)
                    self.reference(ctx, episode, 2, 1)
                    images.gates[("cloud", 1, 0)] = threading.Event()
                    job = ctx.render.render(
                        episode.id, profile_id=profile.id, candidates=2, adopt_first=True
                    )
                    images.index_job(job)
                    ctx.engine.set_window(job["id"], 3)
                    with mock.patch.object(cloud_jobs, "CloudRenderer", images.renderer()):
                        ctx.engine.start()
                        self.wait_for(
                            lambda: [
                                take
                                for take in ctx.store.get_episode(episode.id).takes
                                if take.panel_id == "frame1"
                                and take.stage == "draft"
                                and take.parameter_snapshot["candidate"] == 1
                            ]
                        )
                        self.assertIsNone(ctx.store.get_episode(episode.id).adopted("frame1"))
                        self.assertFalse(any(call["frame"] == 2 for call in images.calls))
                        images.release()
                        self.assertEqual(
                            ctx.engine.wait(job["id"], timeout=8)["state"], "completed"
                        )
                    saved = ctx.store.get_episode(episode.id)
                    adopted = saved.adopted("frame1")
                    self.assertEqual(adopted.parameter_snapshot["candidate"], 0)
                    self.assertEqual(adopted.stage, "draft")
                    expected = images.image("local" if hybrid else "cloud", 1, 0)
                    self.assertEqual(ctx.assets.read(adopted.asset_id), expected)
                    downstream = [
                        call
                        for call in images.calls
                        if call["stage"] == "cloud" and call["frame"] == 2
                    ]
                    self.assertEqual(len(downstream), 2)
                    self.assertTrue(all(call["refs"] == [expected] for call in downstream))
                    self.assertTrue(
                        all(
                            take.parameter_snapshot["refs"][0]["asset_id"] == adopted.asset_id
                            for take in saved.takes
                            if take.panel_id == "frame2" and take.stage == "draft"
                        )
                    )
                    if hybrid:
                        self.assertIsNotNone(adopted.parent_take_id)
                        self.assertNotEqual(
                            ctx.assets.read(saved.take(adopted.parent_take_id).asset_id), expected
                        )
                finally:
                    images.release()
                    ctx.close()

    def test_two_upstream_images_and_two_static_images_keep_interleaved_provider_order(self):
        for cloud in (False, True):
            with self.subTest(cloud=cloud), tempfile.TemporaryDirectory() as directory:
                images = OfflineImages()
                ctx = self.open(Path(directory), images)
                try:
                    profile, episode, static = self.prepare(ctx, cloud=cloud, frames=3, slots=4)

                    def mutate(ep):
                        panel = ep.panel("frame3")
                        panel.references = [
                            AssetRef(panel_id="frame2"),
                            AssetRef(asset_id=static[0]),
                            AssetRef(panel_id="frame1"),
                            AssetRef(asset_id=static[1]),
                        ]
                        panel.overrides.raw_prompt = "FRAME:3 refer_image(1) beside refer_image(2)"

                    ctx.store.update_episode(episode.id, mutate)
                    job = ctx.render.render(
                        episode.id, profile_id=profile.id, candidates=1, adopt_first=True
                    )
                    images.index_job(job)
                    frozen = copy.deepcopy(job["items"][2]["input"])
                    self.assertEqual(job["items"][2]["depends_on"], [0, 1])
                    with mock.patch.object(cloud_jobs, "CloudRenderer", images.renderer()):
                        ctx.engine.start()
                        done = ctx.engine.wait(job["id"], timeout=8)
                    self.assertEqual(done["state"], "completed")
                    saved = ctx.store.get_episode(episode.id)
                    expected_ids = [
                        saved.adopted("frame2").asset_id,
                        static[0],
                        saved.adopted("frame1").asset_id,
                        static[1],
                    ]
                    call = next(call for call in images.calls if call["frame"] == 3)
                    self.assertEqual(
                        call["refs"], [ctx.assets.read(asset_id) for asset_id in expected_ids]
                    )
                    self.assertEqual(call["prompt"], "FRAME:3 参考图3 beside 参考图1")
                    self.assertEqual(
                        [
                            ref["asset_id"]
                            for ref in saved.adopted("frame3").parameter_snapshot["refs"]
                        ],
                        expected_ids,
                    )
                    self.assertEqual(done["items"][2]["input"], frozen)
                finally:
                    ctx.close()

    def test_hybrid_restart_retains_first_binding_in_both_real_stores_without_reposting_shapes(
        self,
    ):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            images = OfflineImages()
            ctx = self.open(root, images)
            try:
                profile, episode, _ = self.prepare(ctx, cloud=True, hybrid=True)
                self.reference(ctx, episode, 2, 1)
                job = ctx.render.render(
                    episode.id,
                    profile_id=profile.id,
                    candidates=1,
                    adopt_first=True,
                    idempotency_key="hybrid-restart-bound",
                )
                images.index_job(job)
                images.crash_upload = images.image("cloud", 2)
                with mock.patch.object(cloud_jobs, "CloudRenderer", images.renderer()):
                    ctx.engine.start()
                    self.assertTrue(images.crashed.wait(8))
                    self.wait_for(lambda: not ctx.engine.running)
                interrupted = ctx.engine.get(job["id"])
                final_item = interrupted["items"][3]
                self.assertEqual(final_item["state"], "running")
                self.assertFalse(final_item["sent"])
                bound = copy.deepcopy(final_item["bound_input"])
                self.assertIsNotNone(bound)
                saved = ctx.store.get_episode(episode.id)
                original_source = saved.adopted("frame1").asset_id
                original_parent = next(
                    take
                    for take in saved.takes
                    if take.panel_id == "frame2" and take.stage == "shape"
                ).id
                replacement = ctx.assets.put(png((1, 2, 250)), source="later manual pick").id

                def edit(ep):
                    ep.adopted("frame1").status = TakeStatus.candidate
                    ep.takes.append(
                        Take(panel_id="frame1", asset_id=replacement, status=TakeStatus.adopted)
                    )
                    ep.panel("frame2").overrides.raw_prompt = "FRAME:99 edited after interruption"

                ctx.store.update_episode(episode.id, edit)
                ctx.close()
                ctx = self.open(root, images)
                recovered = ctx.engine.get(job["id"])
                self.assertEqual(recovered["snapshot_sha"], job["snapshot_sha"])
                self.assertEqual(recovered["items"][3]["bound_input"], bound)
                self.assertEqual(recovered["items"][3]["state"], "pending")
                replay = ctx.render.render(
                    episode.id,
                    profile_id=profile.id,
                    candidates=1,
                    adopt_first=True,
                    idempotency_key="hybrid-restart-bound",
                )
                self.assertEqual(replay["id"], job["id"])
                with mock.patch.object(cloud_jobs, "CloudRenderer", images.renderer()):
                    ctx.engine.start()
                    done = ctx.engine.wait(job["id"], timeout=8)
                self.assertEqual(done["state"], "completed")
                self.assertEqual(done["snapshot_sha"], job["snapshot_sha"])
                self.assertEqual(done["items"][3]["bound_input"], bound)
                final = ctx.store.get_episode(episode.id).adopted("frame2")
                self.assertEqual(final.parent_take_id, original_parent)
                self.assertEqual(final.parameter_snapshot["refs"][0]["asset_id"], original_source)
                self.assertIn("FRAME:2", final.parameter_snapshot["prompt"])
                self.assertNotIn("FRAME:99", final.parameter_snapshot["prompt"])
                self.assertEqual(
                    [
                        (call["frame"], call["candidate"])
                        for call in images.calls
                        if call["stage"] == "cloud"
                    ],
                    [(1, 0), (2, 0)],
                )
                self.assertEqual(
                    [call["frame"] for call in images.calls if call["stage"] == "local"], [1, 2]
                )
                self.assertEqual(len(ctx.engine.list()), 1)
            finally:
                images.release()
                ctx.close()
