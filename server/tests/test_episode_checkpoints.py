"""A chapter rollback must leave the rest of a serial and all newer artwork intact."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from mio_server.api import create_app
from mio_server.checkpoints import Checkpoints
from mio_server.checkpoints.models import CheckpointCreate
from mio_server.context import AppContext
from mio_server.jobs import ItemSpec, JobConflict
from mio_server.models import Episode, LetteringLayer, Panel, Series, Take, TakeStatus
from mio_server.storage import Conflict, NotFound


class EpisodeCheckpointTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.ctx = AppContext.create(self.root, autostart=False, seed_instance=False)
        self.addCleanup(lambda: self.ctx.close())
        self.store = self.ctx.store
        self.work = self.store.create_series(Series(title="连载"))
        panels = [Panel(order=i, description=f"初稿 {i}") for i in range(48)]
        self.panel = panels[31].id
        self.take = Take(
            panel_id=self.panel,
            asset_id=self.ctx.assets.put(b"first").id,
            status=TakeStatus.adopted,
        )
        ep = Episode(
            series_id=self.work.id, title="第八话", order=7, panels=panels, takes=[self.take]
        )
        ep.strip.lettering = [
            LetteringLayer(panel_id=self.panel, text="初稿", box=(0.1, 0.2, 0.3, 0.4))
        ]
        self.ep = self.store.create_episode(ep)
        self.sibling = self.store.create_episode(
            Episode(series_id=self.work.id, title="第九话", order=8)
        )
        self.service = Checkpoints(self.ctx, self.ep.id)
        self.saved = self.service.create(self.work.id, CheckpointCreate(name="选图前"))

    def test_restore_and_reopen_retains_new_takes_layout_and_siblings(self):
        newer = Take(
            panel_id=self.panel,
            asset_id=self.ctx.assets.put(b"second").id,
            status=TakeStatus.adopted,
        )

        def edit(ep):
            ep.order = 6
            ep.takes[0].status = TakeStatus.candidate
            ep.takes.append(newer)
            ep.panels[31].description = "手改"
            ep.strip.lettering[0].text = "后来"

        edited = self.store.update_episode(self.ep.id, edit)
        self.store.update_series(self.work.id, lambda work: setattr(work, "title", "新标题"))
        preview = self.service.preview(self.work.id, self.saved.id)
        self.assertEqual(
            preview.episode_changes,
            {
                "added": 0,
                "changed": 1,
                "removed": 0,
                "selections": 1,
                "layout": 1,
                "title": 0,
                "synopsis": 0,
                "base_prompt": 0,
                "lettering_mode": 0,
            },
        )
        self.assertFalse(preview.series_changed)
        self.assertEqual(preview.removed_episode_ids, [])
        sibling = self.store.update_episode(
            self.sibling.id, lambda ep: setattr(ep, "title", "新版")
        )
        self.ctx.engine.submit("test", [ItemSpec({})], owner=sibling.id, paused=True)
        result = self.service.restore(self.work.id, self.saved.id, preview.current_head)
        self.assertEqual(result.restored_episode_ids, [self.ep.id])
        self.assertEqual(result.trashed_episode_ids, [])
        ep = self.store.get_episode(self.ep.id)
        self.assertEqual(ep.order, 6)
        self.assertGreater(ep.revision, edited.revision)
        self.assertEqual(ep.panels[31].description, "初稿 31")
        self.assertEqual(ep.strip.lettering[0].text, "初稿")
        self.assertEqual(ep.adopted(self.panel).id, self.take.id)
        self.assertEqual(ep.take(newer.id).status, TakeStatus.candidate)
        self.assertEqual(self.store.get_episode(self.sibling.id), sibling)
        self.assertEqual(self.store.get_series(self.work.id).title, "新标题")
        self.ctx.close()
        self.ctx = AppContext.create(self.root, autostart=False, seed_instance=False)
        reopened = Checkpoints(self.ctx, self.ep.id)
        self.assertEqual(reopened.referenced_assets(), {newer.asset_id, self.take.asset_id})
        protection = reopened.list(self.work.id)[0]
        self.assertEqual(protection.kind, "pre_restore")
        self.assertEqual(protection.id, result.pre_restore_checkpoint.id)
        reopened.restore(self.work.id, protection.id, reopened.head(self.work.id))
        self.assertEqual(self.ctx.store.get_episode(self.ep.id).adopted(self.panel).id, newer.id)

    def test_preview_identifies_each_episode_setting_without_panel_changes(self):
        for field, changed in (
            ("title", "新标题"),
            ("synopsis", "修改后的梗概"),
            ("base_prompt", "雨后的街道"),
            ("lettering_mode", "model"),
        ):
            with self.subTest(field=field):
                draft = self.ep.model_copy(deep=True)
                setattr(draft, field, changed)
                self.store.save_episode(draft)
                preview = self.service.preview(self.work.id, self.saved.id)
                self.assertEqual(preview.changed_episode_ids, [draft.id])
                self.assertEqual(
                    {k: v for k, v in preview.episode_changes.items() if v}, {field: 1}
                )

    def test_wrong_scope_cannot_list_preview_delete_or_restore(self):
        for service in [Checkpoints(self.ctx), Checkpoints(self.ctx, self.sibling.id)]:
            self.assertEqual(service.list(self.work.id), [])
            with self.assertRaises(NotFound):
                service.preview(self.work.id, self.saved.id)
            with self.assertRaises(NotFound):
                service.restore(self.work.id, self.saved.id, self.saved.head)
            with self.assertRaises(NotFound):
                service.delete(self.work.id, self.saved.id)
        work = self.store.create_series(Series(title="其他作品"))
        with self.assertRaises(NotFound):
            self.service.create(work.id, CheckpointCreate(name="错误归属"))
        self.assertEqual(len(self.service.list(self.work.id)), 1)

    def test_active_render_and_concurrent_edit_block_restore(self):
        self.ctx.engine.submit("test", [ItemSpec({})], owner=self.ep.id, paused=True)
        self.assertFalse(self.service.preview(self.work.id, self.saved.id).can_restore)
        with self.assertRaises(JobConflict):
            self.service.restore(self.work.id, self.saved.id, self.saved.head)
        self.assertEqual(len(self.service.list(self.work.id)), 1)

    def test_stale_head_and_failed_save_do_not_create_protection(self):
        self.store.update_episode(self.ep.id, lambda ep: setattr(ep, "title", "更新"))
        with self.assertRaises(Conflict):
            self.service.restore(self.work.id, self.saved.id, self.saved.head)
        with patch.object(self.store, "save_episode", side_effect=RuntimeError("interrupt")):
            with self.assertRaises(RuntimeError):
                self.service.restore(self.work.id, self.saved.id, self.service.head(self.work.id))
        self.assertEqual(self.store.get_episode(self.ep.id).title, "更新")
        self.assertEqual(len(self.service.list(self.work.id)), 1)

    def test_episode_api_does_not_expose_checkpoints_at_work_scope(self):
        client = TestClient(create_app(self.ctx, serve_web=False), base_url="http://127.0.0.1")
        base = f"/api/series/{self.work.id}"
        params = {"episode_id": self.ep.id}
        head = client.get(f"{base}/head", params=params).json()["head"]
        create = client.post(
            f"{base}/checkpoints", params=params, json={"name": "复核", "expected_head": head}
        )
        self.assertEqual(create.status_code, 201, create.text)
        self.assertEqual(create.json()["episode_id"], self.ep.id)
        url = f"{base}/checkpoints/{create.json()['id']}"
        self.assertEqual(client.get(url).status_code, 404)
        report = client.get(url + "/preview", params=params).json()
        result = client.post(
            url + "/restore", params=params, json={"expected_head": report["current_head"]}
        )
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()["restored_episode_ids"], [self.ep.id])
        self.assertEqual(client.get(f"{base}/checkpoints").json(), [])
        self.assertEqual(client.delete(url, params=params).status_code, 204)
