"""Recover a lost generation receipt without resubmitting the original request."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import patch

from fastapi.testclient import TestClient

from mio_server.jobs import ItemSpec
from mio_server.models import Episode, Panel, PanelOverrides, Series

from .api_harness import LOCAL, ApiCase
from .test_compile_executor import FakeClient
from .test_jobs import Recorder


class RenderReceiptTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.engine = self.ctx.engine
        self.book = self.ctx.store.create_series(Series(title="旅行札记")).id
        self.eid = self.chapter(0)
        self.path = f"/api/episodes/{self.eid}/render"
        self.body = {"panel_ids": ["p0"], "candidates": 1, "idempotency_key": "rerun"}

    def chapter(self, order):
        return self.ctx.store.create_episode(
            Episode(
                series_id=self.book,
                order=order,
                title="初雪",
                panels=[
                    Panel(id=f"p{i}", order=i, overrides=PanelOverrides(raw_prompt="snowy hill"))
                    for i in range(2)
                ],
            )
        ).id

    def lookup(self, key, episode=None, **options):
        return self.ok(
            self.client.post(
                f"/api/episodes/{episode or self.eid}/render-receipt",
                json={"idempotency_key": key, **options},
            )
        )

    def test_lost_response_recovers_the_job_without_running_or_replaying_it(self):
        original = self.engine.submit

        def lose_response(*args, **kwargs):
            original(*args, **kwargs)
            raise ConnectionError("lost response after commit")

        client = TestClient(self.client.app, base_url=LOCAL, raise_server_exceptions=False)
        with patch.object(self.engine, "submit", side_effect=lose_response):
            self.assertEqual(client.post(self.path, json=self.body).status_code, 500)
        [job] = self.engine.list(owner=self.eid)
        with (
            patch.object(self.engine, "submit", side_effect=AssertionError),
            patch.object(self.engine, "get", side_effect=AssertionError),
            patch.object(self.engine, "executor_status", side_effect=AssertionError),
        ):
            self.assertEqual(self.lookup("rerun"), {"job_id": job["id"]})
            self.assertEqual(self.lookup("rerun", self.chapter(1)), {"job_id": None})
            self.assertEqual(self.lookup("unknown"), {"job_id": None})
        self.assertEqual(self.engine.list(owner=self.eid), [job])
        self.assertEqual(FakeClient.graphs, [])
        self.drain(job)
        self.assertEqual(self.lookup("rerun"), {"job_id": job["id"]})
        self.assertEqual(len(FakeClient.graphs), 1)
        self.engine.delete(job["id"])
        self.assertEqual(self.lookup("rerun"), {"job_id": None})

    def test_fill_and_redraw_are_separate_even_for_the_same_key(self):
        first = self.ok(self.client.post(self.path, json=self.body))
        body = self.body | {"series_id": self.book, "panel_ids": ["p1"]}
        second = self.ok(self.client.post(self.path + "-missing", json=body))
        self.assertNotEqual(first["id"], second["job_id"])
        self.assertEqual(self.lookup("rerun"), {"job_id": first["id"]})
        self.assertEqual(self.lookup("missing:rerun"), {"job_id": None})
        self.assertEqual(
            self.lookup("rerun", operation="render-missing"), {"job_id": second["job_id"]}
        )
        self.assertEqual(FakeClient.graphs, [])

    def test_v2_requires_read_and_never_accepts_render_arguments(self):
        job = self.ok(self.client.post(self.path, json=self.body))
        path = f"/api/v2/episodes/{self.eid}/render-receipt"
        lookup = {"idempotency_key": "rerun"}
        self.assertEqual(self.client.post(path, json=lookup).status_code, 401)
        for scope, status in (("render", 403), ("read", 200)):
            token = self.ok(
                self.client.post("/api/tokens", json={"name": "test", "scopes": [scope]}), 201
            )["token"]
            headers = {"Authorization": f"Bearer {token}"}
            response = self.ok(self.client.post(path, json=lookup, headers=headers), status)
            if scope == "read":
                self.assertEqual(response, {"job_id": job["id"]})
                self.ok(self.client.post(path, json=self.body, headers=headers), 422)
        self.assertEqual(len(self.engine.list(owner=self.eid)), 1)

    def test_key_is_matched_verbatim_and_only_against_render_snapshots(self):
        key = " " + "长" * 300 + " "
        job = self.ok(self.client.post(self.path, json=self.body | {"idempotency_key": key}))
        self.assertEqual(self.lookup(key), {"job_id": job["id"]})
        self.assertEqual(self.lookup(key.strip()), {"job_id": None})
        self.ok(self.client.post(self.path + "-receipt", json={"idempotency_key": ""}), 422)
        self.engine.register("cloud.render", Recorder())
        intent = {"episode_id": self.eid, "only_missing": False}
        for kind, key, snapshot in (
            ("cloud.render", "cloud", {"render_request": intent}),
            ("cloud.render", "edit", {"purpose": "edit"}),
            ("cloud.render", "mismatch", {"render_request": intent | {"episode_id": "other"}}),
            ("other", "other", {"render_request": intent}),
        ):
            job = self.engine.submit(
                kind, [ItemSpec(input={"n": 1})], snapshot, owner=self.eid, idempotency_key=key
            )
            self.assertEqual(self.lookup(key), {"job_id": job["id"] if key == "cloud" else None})

    def test_receipt_waits_for_a_submission_already_being_planned(self):
        started = Event()
        operation = self.engine.hold_operation

        def observe():
            started.set()
            return operation()

        with ThreadPoolExecutor(max_workers=1) as worker:
            with operation(), patch.object(self.engine, "hold_operation", side_effect=observe):
                lookup = worker.submit(self.lookup, "late")
                self.assertTrue(started.wait(5))
                job = self.ctx.render.render(self.eid, ["p0"], idempotency_key="late")
            self.assertEqual(lookup.result(timeout=5), {"job_id": job["id"]})
        self.assertEqual(FakeClient.graphs, [])
