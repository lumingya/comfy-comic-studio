"""Revision-checked draft text review, including active prompt modes and exact undo."""

from mio_server.auth import issue
from mio_server.models import (
    Dialogue,
    Episode,
    LetteringLayer,
    Panel,
    PanelOverrides,
    Series,
    Take,
)

from .api_harness import ApiCase


def change(panel_id, field, before, after, **kwargs):
    return {"panel_id": panel_id, "field": field, "before": before, "after": after, **kwargs}


class PanelTextTests(ApiCase):
    def setUp(self):
        super().setUp()
        self.store = self.ctx.store
        series = self.store.create_series(
            Series(title="雨", variables={"prefix": "refer_", "name": "林"})
        )
        ep = Episode(
            series_id=series.id,
            title="站台",
            order=0,
            panels=[
                Panel(
                    id="a",
                    order=0,
                    description="雨天",
                    dialogues=[
                        Dialogue(text="小林"),
                        Dialogue(text="小林，等一下", speaker_id="hero", bridge=True),
                    ],
                    overrides=PanelOverrides(
                        raw_prompt="雨，{name}，refer_image(2)",
                        raw_negative="雨",
                        append_prompt="untouched",
                        negative_prompt="untouched",
                        values={"$local": "雨"},
                        node_overrides={"a": "雨"},
                    ),
                ),
                Panel(
                    id="b",
                    order=1,
                    overrides=PanelOverrides(append_prompt="雨", negative_prompt="雨"),
                ),
                Panel(id="c", order=2, locked=True, description="雨"),
                Panel(id="d", order=3, overrides=PanelOverrides(raw_prompt="", append_prompt="雨")),
            ],
            takes=[
                Take(
                    id="t",
                    panel_id="a",
                    asset_id="asset",
                    status="adopted",
                    parameter_snapshot={"prompt": "雨"},
                )
            ],
        )
        ep.strip.lettering = [
            LetteringLayer(panel_id="a", text="小林", box=(0, 0, 100, 30), manual_text=True)
        ]
        self.ep = self.store.create_episode(ep)
        self.url = f"/api/episodes/{ep.id}/panels/edit-text"
        self.title = change("a", "description", "雨天", "晴天")

    def send(self, changes, *, revision=None, url=None):
        return self.client.post(
            url or self.url,
            json={
                "changes": changes,
                "revision": self.ep.revision if revision is None else revision,
            },
        )

    def test_reviewed_changes_and_inverse_round_trip_without_redrawing_or_changing_layout(self):
        changes = [
            self.title,
            change("a", "dialogue", "小林，等一下", "阿林，等一下", dialogue_index=1),
            change("a", "positive", "雨，{name}，refer_image(2)", "晴，{name}，refer_image(2)"),
            change("a", "negative", "雨", ""),
            change("b", "positive", "雨", "晴"),
            change("b", "negative", "雨", "雾"),
            change("d", "positive", "", "晴"),
        ]
        token, raw = issue("Draft editor", ["read", "write"])
        self.store.put_doc(token)
        self.client.headers.update({"Authorization": f"Bearer {raw}"})
        url = self.url.replace("/api/", "/api/v2/")
        saved = Episode.model_validate(self.ok(self.send(changes, url=url)))
        self.assertEqual(saved.revision, self.ep.revision + 1)
        self.assertEqual(saved.panel("a").description, "晴天")
        self.assertEqual(saved.panel("a").dialogues[0].text, "小林")
        self.assertEqual(
            saved.panel("a").dialogues[1],
            Dialogue(
                text="阿林，等一下",
                speaker_id="hero",
                bridge=True,
            ),
        )
        self.assertEqual(
            saved.panel("a").overrides,
            self.ep.panel("a").overrides.model_copy(
                update={"raw_prompt": "晴，{name}，refer_image(2)", "raw_negative": ""}
            ),
        )
        self.assertEqual(
            saved.panel("b").overrides, PanelOverrides(append_prompt="晴", negative_prompt="雾")
        )
        self.assertEqual(
            saved.panel("d").overrides, PanelOverrides(raw_prompt="晴", append_prompt="雨")
        )
        self.assertEqual(saved.takes, self.ep.takes)
        self.assertEqual(saved.strip, self.ep.strip)
        self.assertEqual(self.store.episode_snapshot(self.ep.id, self.ep.revision)[1], self.ep)
        reverse = [{**c, "before": c["after"], "after": c["before"]} for c in changes]
        undone = Episode.model_validate(
            self.ok(self.send(reverse, revision=saved.revision, url=url))
        )
        self.assertEqual(undone.panels, self.ep.panels)
        self.assertEqual(undone.revision, saved.revision + 1)
        self.assertEqual(self.ctx.engine.list(), [])

    def test_one_bad_field_never_partially_applies_or_adds_history(self):
        snapshots = self.store.episode_snapshots(self.ep.id)
        for item, status in [
            (self.title, 422),
            (change("b", "positive", "雨", "雨"), 422),
            (change("b", "negative", "雨", "晴", dialogue_index=0), 422),
            (change("a", "dialogue", "小林", "阿林"), 422),
            (change("a", "dialogue", "小林", "  ", dialogue_index=0), 422),
            (change("a", "dialogue", "小林", "阿林", dialogue_index=2), 409),
            (change("a", "dialogue", "原文已变化", "阿林", dialogue_index=0), 409),
            (change("c", "description", "雨", "晴"), 409),
            (change("d", "positive", "雨", "晴"), 409),
            (change("d", "unknown", "", "晴"), 422),
            (change("missing", "negative", "雨", "晴"), 404),
        ]:
            with self.subTest(item=item):
                self.ok(self.send([self.title, item]), status)
                self.assertEqual(self.store.get_episode(self.ep.id), self.ep)
        self.ok(self.send([]), 422)
        self.ok(self.client.post(self.url, json={"changes": [self.title]}), 422)
        self.assertEqual(self.store.episode_snapshots(self.ep.id), snapshots)

    def test_protects_variables_escapes_and_image_directives_including_after_expansion(self):
        before = self.ep.panel("a").overrides.raw_prompt
        for after in [
            "雨，{other}，refer_image(2)",
            "雨，{{name}}，refer_image(2)",
            "雨，{name}，refer_image(3)",
            "雨，{name}，refer_image(2)，refer_image(",
            "雨，{name}",
        ]:
            self.ok(self.send([self.title, change("a", "positive", before, after)]), 409)
        self.ep.panel("b").description = "{prefix}scene(1)"
        self.store.save_episode(self.ep)
        hidden = change("b", "description", "{prefix}scene(1)", "{prefix}image(1)")
        self.ok(self.send([self.title, hidden]), 409)
        self.assertEqual(self.store.get_episode(self.ep.id), self.ep)

    def test_locked_lettering_and_stale_undo_preserve_later_edits(self):
        self.ep.strip.lettering[0].locked = True
        self.store.save_episode(self.ep)
        self.ok(self.send([self.title]), 409)
        saved = self.ok(self.send([change("b", "positive", "雨", "晴")]))
        latest = self.store.update_episode(self.ep.id, lambda ep: setattr(ep, "title", "夜"))
        self.ok(self.send([change("b", "positive", "晴", "雨")], revision=saved["revision"]), 409)
        self.assertEqual(self.store.get_episode(self.ep.id), latest)
