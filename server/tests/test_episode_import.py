"""Atomic storyboard creation and JSON transfer with independent reference namespaces."""

from mio_server.models import Episode
from mio_server.pipeline.panel_refs import references_in

from .api_harness import ApiCase


def storyboard(name="雨后"):
    return {
        "title": name,
        "synopsis": "收起伞",
        "base_prompt": "street",
        "lettering_mode": "local",
        "panels": [
            {"id": "first", "order": 0, "overrides": {"raw_prompt": "", "raw_negative": "fog"}},
            {
                "id": "next",
                "order": 1,
                "description": "refer_image(1)",
                "references": [{"panel_id": "first"}],
                "overrides": {"append_prompt": "refer_image(first)", "negative_prompt": "rain"},
                "dialogues": [{"text": "雨停了。"}],
                "controls": [{"source": "asset", "asset_id": "local-photo"}],
            },
        ],
    }


class EpisodeImportTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.sid = self.ok(self.client.post("/api/series", json={"title": "路口"}), 201)["id"]
        self.path = f"/api/series/{self.sid}/episodes"

    def page(self):
        return self.ok(self.client.get(self.path))

    def assert_story(self, episode):
        self.assertEqual(episode.revision, 0)
        self.assertEqual(episode.lettering_mode, "local")
        self.assertEqual((episode.synopsis, episode.base_prompt), ("收起伞", "street"))
        self.assertFalse(episode.takes)
        first, last = episode.ordered_panels()
        self.assertEqual([first.order, last.order], [0, 1])
        self.assertTrue({first.id, last.id}.isdisjoint({"first", "next"}))
        self.assertEqual(first.overrides.raw_prompt, "")
        self.assertEqual(first.overrides.raw_negative, "fog")
        self.assertIsNone(last.overrides.raw_prompt)
        self.assertEqual(last.overrides.negative_prompt, "rain")
        self.assertEqual(last.dialogues[0].text, "雨停了。")
        self.assertEqual(last.controls[0].asset_id, "local-photo")
        self.assertEqual(references_in(last.description, episode), [first.id])
        self.assertEqual(references_in(last.overrides.append_prompt, episode), [first.id])
        self.assertEqual(last.references[0].panel_id, first.id)

    def test_create_blank_or_complete_episode_without_intermediate_snapshots(self):
        blank = self.ok(self.client.post(self.path, json={"title": "空白"}), 201)
        self.assertEqual(blank["panels"], [])
        raw = self.ok(self.client.post(self.path, json=storyboard()), 201)
        self.assert_story(Episode.model_validate(raw))
        self.assertEqual(raw["order"], 1)
        self.assertEqual(self.ok(self.client.get(f"/api/episodes/{raw['id']}")), raw)
        self.assertEqual([item["panel_count"] for item in self.page()["items"]], [0, 2])

    def test_group_keeps_input_order_and_remaps_each_story_independently(self):
        first = self.ok(self.client.post(self.path, json={"title": "原稿", "order": 3}), 201)
        body = {"episodes": [storyboard("一"), storyboard("二")]}
        saved = self.ok(self.client.post(self.path + "/import", json=body), 201)
        ids = saved["episode_ids"]
        page = self.page()
        self.assertEqual([row["id"] for row in page["items"]], [first["id"], *ids])
        episodes = [self.ctx.store.get_episode(key) for key in ids]
        self.assertEqual([(e.order, e.title) for e in episodes], [(4, "一"), (5, "二")])
        for episode in episodes:
            self.assert_story(episode)
        self.assertEqual(len({p.id for e in episodes for p in e.panels}), 4)
        self.assertEqual(self.ok(self.client.get(f"/api/episodes/{first['id']}")), first)
        self.assertFalse(self.ctx.engine.list())

    def test_failed_later_story_rolls_back_first_and_preserves_original_and_order(self):
        original = self.ok(self.client.post(self.path, json=storyboard()), 201)
        before = self.page()
        for bad, status in [
            ({"panels": [{"id": "a"}, {"id": "a"}]}, 400),
            ({"panels": [{"description": "refer_image(3)"}]}, 409),
            ({"panels": [{"references": [{"panel_id": "first"}]}]}, 409),
            ({"panels": [{"controls": [{"source": "take", "take_id": "does-not-travel"}]}]}, 409),
            ({"order": 0}, 409),
            ({"panels": [{"gap_after": -1}]}, 400),
        ]:
            with self.subTest(bad=bad):
                response = self.client.post(
                    self.path + "/import",
                    json={"episodes": [storyboard(), {"title": "有误", **bad}]},
                )
                self.assertEqual(response.status_code, status, response.text)
                self.assertIn("第 2 份分镜", response.text)
                self.assertEqual(self.page(), before)
                self.assertEqual(self.ctx.store.next_episode_order(self.sid), 1)
        self.assertEqual(self.ok(self.client.get(f"/api/episodes/{original['id']}")), original)

    def test_invalid_first_panel_leaves_no_empty_episode(self):
        bad = {"title": "不完整", "panels": [{"order": 1, "description": "refer_image(1)"}]}
        self.assertEqual(self.client.post(self.path, json=bad).status_code, 409)
        self.assertEqual(
            self.client.post(self.path + "/import", json={"episodes": []}).status_code, 422
        )
        self.assertEqual(self.page()["total"], 0)
        self.assertEqual(self.ctx.store.next_episode_order(self.sid), 0)
