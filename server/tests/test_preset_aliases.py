"""Keep workshop hints, assembly diagnostics and the compiled panel on the same values."""

import unittest
from unittest.mock import Mock

from mio_server.assembly import build_snapshot, inspect_snapshot
from mio_server.models import (
    Bible,
    Character,
    Dialogue,
    Episode,
    Location,
    Panel,
    PanelCharacter,
    PanelOverrides,
    Preset,
    PresetEntry,
    Series,
    Style,
    VariantSet,
)
from mio_server.pipeline import compiler
from mio_server.pipeline import variables as V
from mio_server.render_models import RenderProfile


class PresetAliasTests(unittest.TestCase):
    def setUp(self):
        self.preset = Preset(
            title="潮池水彩",
            entries=[
                PresetEntry(key="style", value="水彩"),
                PresetEntry(key="character", value="守灯人"),
                PresetEntry(key="scene", value="潮池"),
                PresetEntry(key="小灯塔", value="塔灯"),
            ],
        )
        self.workshop = Series(title="工坊", kind="workshop", presets=[self.preset])
        self.board = Episode(
            series_id=self.workshop.id,
            title="小灯塔借光记",
            order=0,
            lettering_mode="local",
            panels=[
                Panel(
                    order=0,
                    overrides=PanelOverrides(
                        raw_prompt="{画风}，{角色}站在{场景}，{小灯塔}",
                        raw_negative="避免{画风}",
                    ),
                    dialogues=[Dialogue(text="{角色}借来了{场景}的光")],
                ),
                Panel(order=1, overrides=PanelOverrides(raw_prompt="{画风}|{style}")),
            ],
        )
        self.store = Mock()
        self.store.get_doc.return_value = RenderProfile(name="本地", dialect="natural")

    def snapshot(self, **variables):
        return build_snapshot(
            self.workshop, self.board, [self.preset.id], "灯塔", variables=variables
        )

    def test_preview_compile_and_sources_match_without_persisting_aliases(self):
        snapshot = self.snapshot()
        series, episode = snapshot.series, snapshot.episode
        original = series.model_dump(), episode.model_dump()
        first = inspect_snapshot(self.store, snapshot, self.board.id).panels[0]
        self.assertEqual(first.positive, "水彩，守灯人站在潮池，塔灯")
        self.assertEqual(first.negative, "避免水彩")
        self.assertEqual(first.dialogues, ["守灯人借来了潮池的光"])
        for row in first.variables:
            self.assertEqual(row.status, "resolved")
            self.assertEqual(row.source, "preset")
            self.assertEqual(row.source_id, self.preset.id)
            self.assertEqual(row.source_title, self.preset.title)
            self.assertEqual(row.chain, [row.key])
        self.assertEqual({row.key for row in first.variables}, {"角色", "场景", "画风", "小灯塔"})
        for dialect in ("tags", "natural"):
            actual = compiler.compile_panel(series, episode, episode.panels[0], dialect=dialect)
            self.assertEqual(actual.positive, first.positive)
            self.assertEqual(actual.negative, first.negative)
            self.assertEqual(actual.lettering_texts, first.dialogues)
        self.assertEqual(series.variables, self.preset.variables())
        self.assertEqual(set(snapshot.sources), set(self.preset.variables()))
        self.assertEqual((series.model_dump(), episode.model_dump()), original)

    def test_sources_follow_the_effective_peer_but_exact_blanks_and_keys_win(self):
        panel = self.board.panels[1]
        panel.overrides.values = {"$style": "本幕"}
        preview = inspect_snapshot(self.store, self.snapshot(), self.board.id).panels[1]
        self.assertEqual(preview.positive, "本幕|本幕")
        self.assertEqual([v.source_id for v in preview.variables], [panel.id, panel.id])
        self.workshop.variables = {"画风": "工坊"}
        preview = inspect_snapshot(self.store, self.snapshot(), self.board.id).panels[1]
        self.assertEqual(preview.positive, "工坊|本幕")
        self.assertEqual([v.source for v in preview.variables], ["workshop", "panel"])
        preview = inspect_snapshot(self.store, self.snapshot(画风=""), self.board.id).panels[1]
        self.assertEqual(preview.positive, "|本幕")
        self.assertEqual(preview.variables[0].status, "empty")
        self.assertEqual(preview.variables[0].source, "request")
        panel.overrides.values = {"$画风": ""}
        preview = inspect_snapshot(self.store, self.snapshot(style="手写"), self.board.id).panels[1]
        self.assertEqual(preview.positive, "|手写")
        self.assertEqual([v.source for v in preview.variables], ["panel", "request"])

    def test_reverse_fallback_only_for_the_three_preset_pairs(self):
        panel = Panel(order=0)
        series = Series(
            title="灯塔",
            variables={"画风": "蜡笔", "角色": "守灯人", "场景": "海岸", "描述": "旁白"},
        )
        self.assertEqual(
            V.expand("{style}|{character}|{scene}|{description}", V.table(series, panel)),
            "蜡笔|守灯人|海岸|",
        )
        series.variables["style"] = ""
        panel.overrides.values = {"$角色": "", "$scene": "海湾"}
        self.assertEqual(
            V.expand("{style}|{画风}|{角色}|{character}|{scene}|{场景}", V.table(series, panel)),
            "|蜡笔|||海湾|海岸",
        )

    def test_nonempty_bible_bindings_remain_independent(self):
        self.workshop.bible = Bible(
            characters=[Character(id="c", name="小林", age=30, tag_description=["短发"])],
            locations=[Location(id="l", name="码头", tags=["栈桥"])],
            styles=[Style(tag_description=["钢笔"])],
        )
        panel = self.board.panels[0]
        panel.characters = [PanelCharacter(character_id="c")]
        panel.location_id = "l"
        snapshot = self.snapshot()
        first = inspect_snapshot(self.store, snapshot, self.board.id).panels[0]
        self.assertEqual(first.positive, "钢笔，短发站在栈桥，塔灯")
        self.assertEqual([v.source for v in first.variables[:3]], ["builtin"] * 3)
        values = V.table(snapshot.series, panel)
        self.assertEqual(V.expand("{style}|{character}|{scene}", values), "水彩|守灯人|潮池")
        self.assertEqual(V.expand("{char1}|{小林}|{c}", values), "短发|短发|短发")

    def test_synced_values_and_variants_derive_per_panel_after_protection(self):
        snapshot = self.snapshot(scene="潮池")
        album, episode = snapshot.series, snapshot.episode
        ref = album.preset_sources[0].id
        episode.panels[0].preset_values[ref] = {"style": "油彩", "scene": "山顶", "角色": ""}
        saved = Episode.model_validate_json(episode.model_dump_json())
        first, second = saved.panels
        variant = VariantSet(name="变体", variables={"画风": "", "character": "旅人"})
        self.assertEqual(V.expand("{画风}|{场景}|{角色}", V.table(album, first)), "油彩|潮池|")
        self.assertEqual(V.table(album, second)["画风"], "水彩")
        self.assertEqual(
            V.expand("{style}|{画风}|{角色}|{character}", V.table(album, first, variant=variant)),
            "油彩|||旅人",
        )
        album.variables["style"] = "手调"
        self.assertEqual(V.table(album, first)["画风"], "手调")
        self.assertEqual(first.preset_values, episode.panels[0].preset_values)
        self.assertNotIn("画风", album.variables)

    def test_synced_sources_follow_new_keys_and_keep_protected_input_provenance(self):
        later = Preset(title="夜航", entries=[PresetEntry(key="小灯塔", value="灯光")])
        self.workshop.presets.append(later)
        snapshot = build_snapshot(
            self.workshop,
            self.board,
            [self.preset.id, later.id],
            "灯塔",
            variables={"scene": "潮池"},
        )
        first, last = snapshot.series.preset_sources
        snapshot.episode.panels[0].preset_values = {
            first.id: {"小灯塔": "被后续预设覆盖"},
            last.id: {"style": "蓝墨水", "角色": "", "scene": "被输入保护"},
        }
        preview = inspect_snapshot(self.store, snapshot, self.board.id).panels[0]
        rows = {row.key: row for row in preview.variables}
        self.assertEqual(preview.positive, "蓝墨水，站在潮池，灯光")
        self.assertEqual(rows["画风"].source_id, later.id)
        self.assertEqual(rows["角色"].source_id, later.id)
        self.assertEqual(rows["角色"].status, "empty")
        self.assertEqual(rows["小灯塔"].source_id, later.id)
        self.assertEqual(rows["场景"].source, "request")

    def test_fallback_does_not_add_cycles_or_consume_a_reference_level(self):
        panel = Panel(order=0)
        for inputs in (
            {"style": "边框{画风}"},
            {"style": "{颜料}", "颜料": "{画风 }"},
            {"style": "{角色}", "character": "{画风}"},
        ):
            with self.subTest(inputs=inputs):
                values = V.table(Series(title="灯塔", variables=inputs), panel)
                self.assertEqual(values["画风"], "")
                self.assertEqual(values["角色"], "")
                self.assertEqual(values["style"], inputs["style"])
        inputs = {"style": "{{画风}}{a}", "a": "{b}", "b": "{c}", "c": "{d}", "d": "水彩"}
        values = V.table(Series(title="灯塔", variables=inputs), panel)
        self.assertEqual(V.expand("{画风}|{style}", values), "{画风}水彩|{画风}水彩")
