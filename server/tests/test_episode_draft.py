"""Atomic saves from the editor's reviewed draft, including concurrent rendering."""

from mio_server.auth import issue
from mio_server.models import Episode, Panel, PanelOverrides, Series, Take

from .api_harness import ApiCase


class EpisodeDraftTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.store = self.ctx.store
        series = self.store.create_series(Series(title="晴空"))
        self.ep = self.store.create_episode(
            Episode(
                series_id=series.id,
                order=0,
                title="朝阳",
                synopsis="旧梗概",
                panels=[
                    Panel(id="a", order=0, overrides=PanelOverrides(seed=789)),
                    Panel(id="b", order=1, description="远处"),
                ],
            )
        )
        self.url = f"/api/episodes/{self.ep.id}/draft"

    def test_header_and_panel_use_one_revision_and_keep_intervening_generation(self):
        def render(ep):
            ep.panel("a").lighting = "斜阳"
            ep.takes.append(Take(panel_id="a", asset_id="sun", status="adopted"))

        external = self.store.update_episode(self.ep.id, render)
        patch = {
            "revision": self.ep.revision,
            "title": "晨光",
            "synopsis": "",
            "base_prompt": "清新的街角",
            "panel_id": "a",
            "changes": {"description": "雨停了", "overrides": {"raw_prompt": "雨后"}},
        }
        self.ok(self.client.patch(self.url, json=patch), 409)
        self.assertEqual(self.store.get_episode(self.ep.id), external)
        saved = self.ok(self.client.patch(self.url, json={**patch, "revision": external.revision}))
        self.assertEqual(saved["revision"], external.revision + 1)
        result = self.store.get_episode(self.ep.id)
        self.assertEqual(
            (result.title, result.synopsis, result.base_prompt), ("晨光", "", "清新的街角")
        )
        self.assertEqual(
            (result.panel("a").lighting, result.panel("a").description), ("斜阳", "雨停了")
        )
        self.assertEqual(result.panel("a").overrides, PanelOverrides(seed=789, raw_prompt="雨后"))
        self.assertEqual(result.panel("b"), external.panel("b"))
        self.assertEqual(result.takes, external.takes)
        self.assertEqual(result.strip, external.strip)
        self.assertEqual(self.store.episode_snapshot(self.ep.id, external.revision)[1], external)

    def test_invalid_requests_and_disappearing_panels_never_save_the_header_alone(self):
        before = self.store.episode_snapshots(self.ep.id)
        for body, code in [
            ({"synopsis": "missing revision"}, 422),
            ({"revision": 0}, 422),
            ({"revision": 0, "title": "  "}, 422),
            ({"revision": 0, "strip": {}}, 422),
            ({"revision": 0, "changes": {"description": "a"}}, 422),
            ({"revision": 0, "panel_id": "a", "changes": {}}, 422),
            ({"revision": 0, "panel_id": "a", "changes": {"order": 1}}, 422),
            ({"revision": 0, "panel_id": "a", "changes": {"id": "b"}}, 422),
            ({"revision": 0, "panel_id": "a", "changes": {"overrides": {"width": 2}}}, 400),
            ({"revision": 0, "panel_id": "gone", "changes": {"description": "X"}}, 409),
        ]:
            with self.subTest(body=body):
                if body.get("panel_id"):
                    body["synopsis"] = "未保存"
                self.ok(self.client.patch(self.url, json=body), code)
        self.assertEqual(self.store.get_episode(self.ep.id), self.ep)
        self.assertEqual(self.store.episode_snapshots(self.ep.id), before)

    def test_v2_requires_write_scope_and_accepts_header_only_or_panel_only(self):
        url = self.url.replace("/api/", "/api/v2/")
        for scopes, status in [(["read"], 403), (["read", "write"], 200)]:
            token, raw = issue("Editor", scopes)
            self.store.put_doc(token)
            self.client.headers.update({"Authorization": f"Bearer {raw}"})
            self.ok(self.client.patch(url, json={"revision": 0, "synopsis": "晴"}), status)
        saved = self.ok(
            self.client.patch(
                url,
                json={"revision": 1, "panel_id": "b", "changes": {"description": "远处飘来一朵云"}},
            )
        )
        self.assertEqual(
            (saved["synopsis"], saved["panels"][1]["description"]), ("晴", "远处飘来一朵云")
        )
        self.assertEqual(saved["revision"], 2)
