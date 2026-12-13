"""Edition placements are scoped to one template and one episode."""

import tempfile
import unittest

from fastapi.testclient import TestClient

from mio_server.api import create_app
from mio_server.context import AppContext
from mio_server.models import Episode, Panel, Series


class EditionOrderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        ctx = AppContext.create(tmp.name, autostart=False, seed_instance=False, memory=True)
        self.addCleanup(ctx.close)
        self.store = ctx.store
        self.client = TestClient(create_app(ctx, serve_web=False), base_url="http://localhost")
        self.addCleanup(self.client.close)
        self.work = self.store.create_series(
            Series(
                title="蓝调",
                variables={"season": "春天"},
                edition_orders={
                    "export-blue-hour": {"sibling": ["y", "x"]},
                    "export-color-issue": {"first": ["b", "c", "a"]},
                },
            )
        )
        self.episode = self.store.create_episode(
            Episode(
                id="first",
                series_id=self.work.id,
                title="第一话",
                order=0,
                panels=[Panel(id=pid, order=i) for i, pid in enumerate("abc")],
            )
        )
        self.base = f"/api/series/{self.work.id}/edition-orders/"
        self.url = self.base + "export-blue-hour"
        self.params = {"episode_id": self.episode.id}
        self.body = {
            **self.params,
            "expected_series_revision": self.work.revision,
            "expected_episode_revision": self.episode.revision,
            "panel_ids": ["c", "b", "a"],
        }

    def read(self, url=None):
        response = self.client.get(url or self.url, params=self.params)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_save_only_changes_the_selected_order_and_noop_preserves_revision(self):
        original = self.read()
        self.assertEqual(
            original,
            {
                **self.params,
                "series_revision": self.work.revision,
                "episode_revision": self.episode.revision,
                "panel_ids": ["a", "b", "c"],
                "can_reorder": True,
            },
        )
        noop = self.client.put(self.url, json={**self.body, "panel_ids": original["panel_ids"]})
        self.assertEqual(noop.json(), original)
        self.assertEqual(self.store.get_series(self.work.id), self.work)
        result = self.client.put(self.url, json=self.body)
        self.assertEqual(result.status_code, 200, result.text)
        saved = result.json()
        self.assertEqual(
            saved,
            {**original, "panel_ids": ["c", "b", "a"], "series_revision": self.work.revision + 1},
        )
        self.assertEqual(self.read(), saved)
        self.assertEqual(self.read(self.base + "export-color-issue")["panel_ids"], ["b", "c", "a"])
        work = self.store.get_series(self.work.id)
        self.assertEqual(work.variables, self.work.variables)
        self.assertEqual(work.edition_orders["export-blue-hour"]["sibling"], ["y", "x"])
        self.assertEqual(self.store.get_episode(self.episode.id), self.episode)
        same = {**self.body, "expected_series_revision": saved["series_revision"]}
        self.assertEqual(self.client.put(self.url, json=same).json(), saved)
        self.assertEqual(self.store.get_series(self.work.id), work)

    def test_rejects_locked_editions_and_traditional_templates(self):
        for template in ["export-tideline", "export-monograph"]:
            with self.subTest(template=template):
                url = self.base + template
                current = self.read(url)
                self.assertFalse(current["can_reorder"])
                self.assertEqual(current["panel_ids"], ["a", "b", "c"])
                self.assertEqual(self.client.put(url, json=self.body).status_code, 409)
        self.assertEqual(self.store.get_series(self.work.id), self.work)

    def test_each_stale_revision_blocks_writes_even_if_the_panels_match(self):
        self.store.update_episode(self.episode.id, lambda ep: setattr(ep, "title", "已修改"))
        self.assertEqual(self.client.put(self.url, json=self.body).status_code, 409)
        body = {**self.body, "expected_episode_revision": self.read()["episode_revision"]}
        work = self.store.update_series(self.work.id, lambda s: setattr(s, "title", "新书名"))
        self.assertEqual(self.client.put(self.url, json=body).status_code, 409)
        self.assertEqual(self.store.get_series(self.work.id), work)

    def test_rejects_omissions_duplicates_and_unknown_panels(self):
        for ids in ["ab", "acc", "abca", "abx", ""]:
            with self.subTest(ids=ids):
                result = self.client.put(self.url, json={**self.body, "panel_ids": list(ids)})
                self.assertEqual(result.status_code, 400, result.text)
        self.assertEqual(self.store.get_series(self.work.id), self.work)

    def test_other_series_and_unknown_template_are_not_found(self):
        other = self.store.create_series(Series(title="另一本"))
        for url in (self.url.replace(self.work.id, other.id), self.base + "unknown"):
            with self.subTest(url=url):
                self.assertEqual(self.client.get(url, params=self.params).status_code, 404)
                self.assertEqual(self.client.put(url, json=self.body).status_code, 404)
        self.assertEqual(self.store.get_series(other.id), other)

    def test_removed_panels_drop_out_and_new_panels_follow_the_saved_order(self):
        def change(ep):
            ep.panels = [Panel(id=pid, order=i) for i, pid in enumerate("dace")]

        episode = self.store.update_episode(self.episode.id, change)
        current = self.read(self.base + "export-color-issue")
        self.assertEqual(current["panel_ids"], ["c", "a", "d", "e"])
        self.assertEqual(current["episode_revision"], episode.revision)
        self.assertEqual(self.store.get_series(self.work.id), self.work)
