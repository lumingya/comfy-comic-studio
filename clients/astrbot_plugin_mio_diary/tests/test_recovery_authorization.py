"""Restart recovery must respect the current session whitelist without losing diaries."""

from __future__ import annotations

import asyncio
import copy
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core.protocol import normalize_payload  # noqa: E402
from core.service import DiaryService  # noqa: E402


class Event:
    unified_msg_origin = "recovery:GroupMessage:42"

    def get_self_id(self):
        return "10001"

    def get_platform_name(self):
        return "synthetic"


class RecoveryClient:
    """Only the remote Mio boundary is replaced; storage and the driver are real."""

    def __init__(self):
        self.calls = []

    async def request(self, method, path, body=None, params=None):
        self.calls.append((method, path, copy.deepcopy(body)))
        if method == "GET" and path == "/series/series_test":
            return {"bible": {"characters": []}}
        if method == "GET" and path == "/episodes/episode_test":
            return {
                "panels": [{"id": "panel_test"}],
                "takes": [
                    {"panel_id": "panel_test", "status": "adopted", "asset_id": "asset_test"}
                ],
            }
        if method == "POST" and path == "/episodes/episode_test/render":
            return {"id": "job_test"}
        if method == "POST" and path == "/episodes/episode_test/strip/layout":
            return {}
        if method == "GET" and path == "/jobs/job_test":
            return {
                "state": "completed",
                "items": [{"state": "complete", "input": {"meta": {"panel_id": "panel_test"}}}],
            }
        raise AssertionError(f"Unexpected request: {method} {path}")

    async def close(self):
        pass


class RecoveryDelivery:
    def __init__(self):
        self.calls = []

    async def send_frames(self, *args, **kwargs):
        self.calls.append((copy.deepcopy(args), kwargs))
        await kwargs["on_progress"](["panel_test"], [])


class RecoveryAuthorizationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.client = RecoveryClient()
        self.delivery = RecoveryDelivery()
        self.services = []

    async def asyncTearDown(self):
        for service in self.services:
            await service.close()
        self.temp.cleanup()

    async def service(self, allowed):
        service = DiaryService(
            SimpleNamespace(),
            {
                "mio": {"workflow_id": "workflow_test", "delivery_mode": "forward"},
                "capture": {"generation_mode": "realtime"},
                "permissions": {
                    "session_whitelist": [
                        Event.unified_msg_origin if allowed else "another:GroupMessage:99"
                    ]
                },
            },
            self.directory,
        )
        self.services.append(service)
        await service.client.close()
        service.client = self.client
        service.delivery = self.delivery
        return service

    async def close_service(self, service):
        await service.close()
        self.services.remove(service)

    async def seed(self, completed=False):
        """Persist an authorized session, then close its actual SQLite connection."""
        service = await self.service(allowed=True)
        key, state = await service._state(Event())
        self.assertTrue(service._allowed(state))
        panel = normalize_payload({"title": "River", "prompt": "A quiet neutral landscape"})
        panel.update(
            number=1,
            id="panel_test",
            status="completed" if completed else "draft",
            assets=[],
            asset_id="asset_test" if completed else None,
            error="",
            version=1,
            synced_version=1,
            preset_id="",
            render_requested=True,
        )
        state.update(
            panels=[panel],
            next_number=2,
            episode_id="episode_test",
            series_id="series_test",
            storyboard_id="board_test",
            delivery_mode="forward",
            template_done=True,
            finalize=completed,
        )
        await service.store.save(key, state)
        await self.close_service(service)
        return key, state

    async def recover(self, service):
        await service.initialize()
        tasks = list(service.tasks.values())
        if tasks:
            await asyncio.wait_for(asyncio.gather(*tasks), timeout=3)

    def render_posts(self):
        return [
            call
            for call in self.client.calls
            if call[:2] == ("POST", "/episodes/episode_test/render")
        ]

    async def test_restart_revoked_pending_render_stays_saved_without_new_render(self):
        key, before = await self.seed()
        service = await self.service(allowed=False)
        self.assertFalse(service._allowed(await service.store.load(key)))

        await self.recover(service)

        after = await service.store.load(key)
        with self.subTest("no new render after whitelist revocation"):
            self.assertEqual(self.render_posts(), [])
        with self.subTest("no delivery after whitelist revocation"):
            self.assertEqual(self.delivery.calls, [])
        with self.subTest("pending diary remains recoverable"):
            self.assertEqual(after["panels"], before["panels"])
            self.assertEqual(after["history"], before["history"])
            self.assertEqual(after["batch"], before["batch"])

    async def test_restart_revoked_pending_delivery_stays_saved_without_delivery(self):
        key, before = await self.seed(completed=True)
        service = await self.service(allowed=False)
        self.assertFalse(service._allowed(await service.store.load(key)))

        await self.recover(service)

        after = await service.store.load(key)
        with self.subTest("no new render after whitelist revocation"):
            self.assertEqual(self.render_posts(), [])
        with self.subTest("no delivery after whitelist revocation"):
            self.assertEqual(self.delivery.calls, [])
        with self.subTest("completed diary remains recoverable"):
            self.assertEqual(after["panels"], before["panels"])
            self.assertEqual(after["history"], before["history"])
            self.assertEqual(after["batch"], before["batch"])

    async def test_restart_authorized_pending_render_resumes_normally(self):
        key, before = await self.seed()
        service = await self.service(allowed=True)

        await self.recover(service)

        after = await service.store.load(key)
        self.assertEqual(len(self.render_posts()), 1)
        self.assertEqual(after["panels"][0]["status"], "completed")
        self.assertEqual(after["panels"][0]["prompt"], before["panels"][0]["prompt"])
        self.assertEqual(self.delivery.calls, [])

    async def test_reauthorizing_same_session_resumes_retained_delivery(self):
        key, before = await self.seed(completed=True)
        revoked = await self.service(allowed=False)
        await self.recover(revoked)
        await self.close_service(revoked)
        self.delivery.calls.clear()

        restored = await self.service(allowed=True)
        self.assertTrue(restored._allowed(await restored.store.load(key)))
        await self.recover(restored)

        after = await restored.store.load(key)
        self.assertEqual(len(self.delivery.calls), 1)
        self.assertEqual(self.delivery.calls[0][0][0], before["umo"])
        self.assertEqual(after["panels"], [])
        self.assertEqual(after["history"][0]["asset_id"], "asset_test")
        self.assertFalse(after["finalize"])


if __name__ == "__main__":
    unittest.main()
