"""Exercise the independent diary driver against real v2 API, storage and fake compute."""

from __future__ import annotations

import asyncio
import base64
import importlib
import io
import re
import sys
import types
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from PIL import Image

from mio_server.album.media import preview

from .api_harness import ApiCase
from .test_compile_executor import FakeClient, builtin, png
from .test_jobs import drain

PLUGIN = Path(__file__).resolve().parents[2] / "clients" / "astrbot_plugin_mio_diary"


def plugin_module(name):
    package = "_mio_diary_contract"
    if package not in sys.modules:
        module = types.ModuleType(package)
        module.__path__ = [str(PLUGIN)]
        sys.modules[package] = module
    return importlib.import_module(f"{package}.core.{name}")


class DiaryEvent:
    unified_msg_origin = "test-bot:GroupMessage:100"
    role = "admin"

    def get_self_id(self):
        return "10001"

    def get_platform_name(self):
        return "aiocqhttp"

    def get_sender_id(self):
        return "20001"

    def get_sender_name(self):
        return "Reader"


class ApiTransport:
    """Route async plugin calls into the authenticated in-process HTTP API."""

    def __init__(self, case, token):
        self.case = case
        self.headers = {"Authorization": f"Bearer {token}"}
        self.jobs = []
        self.downloads = []
        self.failure = None
        self.requests = []

    async def request(self, method, path, body=None, params=None):
        self.requests.append((method, path, body))
        response = self.case.client.request(
            method, "/api/v2" + path, json=body, params=params, headers=self.headers
        )
        if response.status_code >= 300:
            self.failure = (method, path, response.status_code, response.text)
        self.case.assertLess(response.status_code, 300, response.text)
        result = response.json() if response.content else None
        if method == "POST" and (path.endswith("/render") or path.startswith("/export/jobs/")):
            self.jobs.append(result["id"])
            done = drain(self.case.ctx.engine, result["id"], timeout=15)
            self.case.assertEqual(done["state"], "completed", done)
        return result

    async def download(self, method, path, target, body=None, params=None):
        response = self.case.client.request(
            method, "/api/v2" + path, json=body, params=params, headers=self.headers
        )
        self.case.assertEqual(response.status_code, 200, response.text)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(response.content)
        self.downloads.append((path, target))
        return target

    async def close(self):
        pass


class DiaryPluginIntegrationTests(ApiCase):
    def setUp(self):
        super().setUp()
        token = self.ok(
            self.client.post(
                "/api/tokens", json={"name": "diary-fixture", "scopes": ["read", "write", "render"]}
            ),
            201,
        )["token"]
        self.transport = ApiTransport(self, token)
        workflow = builtin("builtin_t2i_sdxl").model_copy(deep=True)
        workflow.id = "diary_contract_workflow"
        for index in range(1, 3):
            workflow.graph[str(900 + index)] = {
                "class_type": "LoadImage",
                "inputs": {"image": "unchanged.png"},
                "_meta": {"title": f"[mio:ref:{index}]"},
            }
        output = next(
            node for node in workflow.graph.values() if node["class_type"] == "PreviewImage"
        )
        image = output["inputs"]["images"]
        for index in range(1, 3):
            node = str(910 + index)
            workflow.graph[node] = {
                "class_type": "ImageBatch",
                "inputs": {"image1": image, "image2": [str(900 + index), 0]},
            }
            image = [node, 0]
        output["inputs"]["images"] = image
        self.ctx.store.put_doc(workflow)

    async def make_service(self, mode="batch"):
        service = plugin_module("service").DiaryService(
            SimpleNamespace(persona_manager=None),
            {
                "mio": {
                    "workflow_id": "diary_contract_workflow",
                    "delivery_mode": "html",
                    "candidates": 1,
                },
                "capture": {
                    "generation_mode": mode,
                    "min_interval_seconds": 0,
                    "min_turns_between_records": 0,
                    "auto_generate_threshold": 0,
                    "min_generate_interval_seconds": 0,
                },
            },
            Path(self.tmp) / "diary-plugin-data",
        )
        await service.client.close()
        await service.media.close()
        service.client = self.transport
        service.media = SimpleNamespace(collect=AsyncMock(return_value=[]), close=AsyncMock())
        service.delivery = plugin_module("delivery").Delivery(
            SimpleNamespace(), self.transport, Path(self.tmp) / "delivery", service.config["mio"]
        )
        service.delivery.send_html = AsyncMock()
        service.delivery.send_frames = AsyncMock()
        return service

    async def wait_driver(self, service, event):
        key = service.identity(event)[0]
        task = service.tasks.get(key)
        if task:
            await asyncio.wait_for(task, timeout=30)
        self.assertIsNone(self.transport.failure)
        state = await service.store.load(key)
        self.assertNotEqual(state["phase"], "uncertain", state["pending_feedback"])
        return state

    def test_batch_reference_chain_actual_v2_render_unlettered_html(self):
        async def scenario():
            service = await self.make_service()
            event = DiaryEvent()
            try:
                workshop = self.ok(self.client.get("/api/workshop"))
                inherited_bible = {
                    "characters": [{"id": "driver", "name": "司机", "age": 38}],
                    "locations": [],
                    "props": [],
                    "styles": [],
                }
                workshop = self.ok(
                    self.client.patch(
                        f"/api/series/{workshop['id']}", json={"bible": inherited_bible}
                    )
                )
                self.assertEqual(
                    await service.capture(event, {"title": "等车", "prompt": "青年在雨中等车"}),
                    "已记录",
                )
                avatar = self.ctx.assets.put(png((10, 20, 30)), source="test")
                service.media.collect.return_value = [{"asset_id": avatar.id, "label": "角色头像"}]
                self.assertEqual(
                    await service.capture(
                        event,
                        {
                            "title": "上车",
                            "prompt": "refer_image (1) 的青年登上公交",
                            "dialogues": [
                                {"speaker": "乘客甲", "text": "谢谢。", "kind": "speech"},
                                {"speaker": "司机", "text": "不客气。", "kind": "speech"},
                            ],
                        },
                    ),
                    "已记录",
                )
                before = (await service._state(event))[1]
                self.assertEqual(self.transport.jobs, [], "capture must not consume compute")
                await service.generate(event)
                after = await self.wait_driver(service, event)
                self.assertEqual(after["panels"], [], after["pending_feedback"])
                self.assertEqual(len(after["history"]), 2, after["pending_feedback"])
                episode_id = after["history"][0]["episode_id"]
                episode = self.ctx.store.get_episode(episode_id)
                self.assertEqual(
                    [p.id for p in episode.ordered_panels()], [p["id"] for p in before["panels"]]
                )
                self.assertEqual(len(episode.takes), 2)
                self.assertTrue(all(t.status == "adopted" for t in episode.takes))
                self.assertEqual(episode.strip.lettering, [])
                self.assertFalse(
                    any(path.endswith("/layout") for _, path, _ in self.transport.requests)
                )
                exports = [
                    body
                    for method, path, body in self.transport.requests
                    if method == "POST" and path.startswith("/export/jobs/")
                ]
                self.assertEqual(len(exports), 1)
                self.assertIs(exports[0]["lettered"], False)
                self.assertEqual(
                    [line.text for line in episode.panels[1].dialogues], ["谢谢。", "不客气。"]
                )
                generated_series = self.ctx.store.get_series(episode.series_id)
                speaker_id = episode.panels[1].dialogues[0].speaker_id
                self.assertEqual(generated_series.bible.character(speaker_id).name, "乘客甲")
                self.assertEqual(episode.panels[1].dialogues[1].speaker_id, "driver")
                self.assertEqual(generated_series.bible.character("driver").age, 38)
                self.assertEqual(
                    self.ctx.store.get_series(workshop["id"]).bible.model_dump(), workshop["bible"]
                )
                job = self.ctx.engine.get(self.transport.jobs[0])
                self.assertEqual(job["items"][1]["depends_on"], [0])
                self.assertEqual(len(FakeClient.uploads), 2)
                self.assertEqual(service.delivery.send_html.await_count, 1)
                html_paths = [
                    target for path, target in self.transport.downloads if path.endswith("/file")
                ]
                self.assertEqual(len(html_paths), 1)
                html = html_paths[0].read_text(encoding="utf-8")
                self.assertIn("谢谢。", html)
                self.assertIn("乘客甲", html)
                encoded_images = re.findall(r"data:image/[^;]+;base64,([A-Za-z0-9+/=]+)", html)
                self.assertTrue(encoded_images)
                adopted = episode.adopted(episode.panels[1].id)
                with Image.open(io.BytesIO(self.ctx.assets.read(adopted.asset_id))) as original:
                    # AlbumExport's default is the JPEG preview profile. Compare with
                    # the same encoding of the adopted original, without composition.
                    with Image.open(io.BytesIO(preview(original, 1400))) as processed:
                        expected = processed.convert("RGB")
                try:
                    decoded = []
                    for encoded in encoded_images:
                        with Image.open(io.BytesIO(base64.b64decode(encoded))) as image:
                            with image.convert("RGB") as rgb:
                                decoded.append((rgb.size, rgb.tobytes()))
                    self.assertTrue(
                        any(
                            size == expected.size and pixels == expected.tobytes()
                            for size, pixels in decoded
                        )
                    )
                finally:
                    expected.close()
                reading = self.ok(
                    self.client.get(
                        f"/api/v2/episodes/{episode_id}/reading", headers=self.transport.headers
                    )
                )
                self.assertIn("乘客甲", str(reading))
                panel_image = self.client.get(
                    f"/api/v2/episodes/{episode_id}/panels/{episode.panels[1].id}/image",
                    headers=self.transport.headers,
                )
                self.assertEqual(panel_image.status_code, 200)
                self.assertEqual(panel_image.content[:8], b"\x89PNG\r\n\x1a\n")
            finally:
                await service.close()

        asyncio.run(scenario())

    def test_realtime_append_reuses_episode_and_completed_static_reference(self):
        async def scenario():
            service = await self.make_service("realtime")
            event = DiaryEvent()
            try:
                await service.capture(event, {"title": "开场", "prompt": "青年站在车站"})
                state = await self.wait_driver(service, event)
                self.assertEqual(
                    state["panels"][0]["status"], "completed", state["pending_feedback"]
                )
                episode_id = state["episode_id"]
                first_asset = state["panels"][0]["asset_id"]
                await service.capture(event, {"title": "续幕", "prompt": "refer_image(1) 青年抬头"})
                state = await self.wait_driver(service, event)
                self.assertEqual(state["episode_id"], episode_id)
                self.assertEqual([p["status"] for p in state["panels"]], ["completed", "completed"])
                second = self.ctx.engine.get(self.transport.jobs[1])["items"][0]
                self.assertEqual(second["depends_on"], [])
                refs = second["input"]["meta"]["refs"]
                self.assertEqual(refs[0]["asset_id"], first_asset)
                await service.generate(event)
                state = await self.wait_driver(service, event)
                self.assertEqual(len(state["history"]), 2)
                render_jobs = [self.ctx.engine.get(j) for j in self.transport.jobs]
                self.assertEqual(sum(j["kind"] == "comfy.render" for j in render_jobs), 2)
                service.delivery.send_html.assert_awaited_once()
            finally:
                await service.close()

        asyncio.run(scenario())
