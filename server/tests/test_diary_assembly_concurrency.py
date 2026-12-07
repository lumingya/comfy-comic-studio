"""Scoped assembly freezes initial concurrency atomically without overwriting later edits."""

import hashlib
import json

from mio_server import workshop as W

from .api_harness import ApiCase


class DiaryAssemblyConcurrencyTests(ApiCase):
    def setUp(self):
        super().setUp()
        token = self.ok(
            self.client.post(
                "/api/tokens",
                json={"name": "assembly concurrency test", "scopes": ["read", "write"]},
            ),
            201,
        )["token"]
        self.headers = {"Authorization": "Bearer " + token}
        board = self.ok(
            self.client.post(
                "/api/v2/workshop/storyboards",
                headers=self.headers,
                json={
                    "title": "One quiet frame",
                    "panels": [{"order": 0, "overrides": {"raw_prompt": "a quiet room"}}],
                },
            ),
            201,
        )
        self.body = {"storyboard_id": board["id"], "title": "Diary concurrency"}

    def assemble(self, **changes):
        return self.client.post(
            "/api/v2/workshop/assemble", headers=self.headers, json={**self.body, **changes}
        )

    def albums(self):
        return self.ok(self.client.get("/api/v2/series", headers=self.headers))

    def test_initial_concurrency_is_persisted_and_same_key_replay_preserves_manual_change(self):
        first = self.ok(self.assemble(concurrency=5, idempotency_key="diary-atomic-five"), 201)
        series_id, episode_id = first["series"]["id"], first["episode"]["id"]
        self.assertEqual(first["series"]["concurrency"], 5)
        self.assertEqual(
            self.ok(self.client.get(f"/api/v2/series/{series_id}", headers=self.headers))[
                "concurrency"
            ],
            5,
        )
        edited = self.ok(
            self.client.patch(
                f"/api/v2/series/{series_id}", headers=self.headers, json={"concurrency": 7}
            )
        )
        self.assertEqual(edited["concurrency"], 7)
        replay = self.ok(self.assemble(concurrency=5, idempotency_key="diary-atomic-five"), 201)
        self.assertEqual((replay["series"]["id"], replay["episode"]["id"]), (series_id, episode_id))
        self.assertEqual(replay["series"]["concurrency"], 7)
        self.assertEqual(
            self.ok(self.client.get(f"/api/v2/series/{series_id}", headers=self.headers))[
                "concurrency"
            ],
            7,
        )
        before = self.albums()
        conflict = self.assemble(concurrency=6, idempotency_key="diary-atomic-five")
        self.assertEqual(conflict.status_code, 409, conflict.text)
        self.assertEqual(self.albums(), before)
        self.assertEqual(self.ctx.engine.list(), [])

    def test_omitted_and_null_concurrency_share_legacy_request_hash_and_default(self):
        for explicit_first in (False, True):
            with self.subTest(explicit_first=explicit_first):
                key = f"legacy-optional-{explicit_first}"
                first_options = {"concurrency": None} if explicit_first else {}
                second_options = {} if explicit_first else {"concurrency": None}
                first = self.ok(self.assemble(idempotency_key=key, **first_options), 201)
                replay = self.ok(self.assemble(idempotency_key=key, **second_options), 201)
                self.assertEqual(replay, first)
                self.assertIsNone(first["series"]["concurrency"])
                legacy_request = {
                    "storyboard_id": self.body["storyboard_id"],
                    "preset_ids": [],
                    "title": self.body["title"],
                    "profile_id": None,
                    "variables": {},
                    "generation": None,
                }
                legacy_sha = hashlib.sha256(
                    json.dumps(
                        legacy_request, sort_keys=True, ensure_ascii=False, separators=(",", ":")
                    ).encode()
                ).hexdigest()
                saved, episode = self.ctx.store.assembly_receipt(key, legacy_sha)
                self.assertEqual(
                    (saved.id, episode.id), (first["series"]["id"], first["episode"]["id"])
                )
        self.assertEqual(self.ctx.engine.list(), [])

    def test_invalid_concurrency_is_422_without_creating_an_album(self):
        before = self.albums()
        for value in (True, False, 5.0, 0, 129, "5"):
            with self.subTest(concurrency=value):
                response = self.assemble(concurrency=value, idempotency_key="invalid-concurrency")
                self.assertEqual(response.status_code, 422, response.text)
                self.assertEqual(self.albums(), before)
        self.assertEqual(self.ctx.engine.list(), [])

    def test_direct_assembly_rejects_invalid_concurrency_without_creating_an_album(self):
        before = self.albums()
        for value in (True, False, 5.0, 0, 129, "5"):
            with self.subTest(concurrency=value), self.assertRaisesRegex(ValueError, "并发数"):
                W.assemble(
                    self.ctx.store,
                    self.body["storyboard_id"],
                    [],
                    self.body["title"],
                    concurrency=value,
                    idempotency_key="direct-invalid-concurrency",
                )
            self.assertEqual(self.albums(), before)
        self.assertEqual(self.ctx.engine.list(), [])
