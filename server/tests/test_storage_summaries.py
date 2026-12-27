"""Progress, cover selection and paging over stored episode JSON."""

import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mio_server.episode_cards import _episode_summary
from mio_server.models import Episode, Panel, Series, Take
from mio_server.storage import NotFound, SQLiteStore


class StorageSummaryTests(unittest.TestCase):
    def setUp(self):
        self.store = SQLiteStore(":memory:")
        self.addCleanup(self.store.close)
        self.series = self.store.create_series(Series(title="Summary test"))

    def episode(self, *, order=0, panels=None, takes=None, **fields):
        episode = Episode(
            series_id=self.series.id,
            title=f"Episode {order}",
            order=order,
            panels=panels or [],
            takes=takes or [],
            **fields,
        )
        return self.store.create_episode(episode)

    def take(self, panel_id, asset_id, *, status="candidate", created_at="2026-01-01", **fields):
        return Take(
            panel_id=panel_id,
            asset_id=asset_id,
            status=status,
            created_at=created_at,
            **fields,
        )

    def summaries(self):
        items, _ = self.store.episode_summaries(self.series.id)
        return items

    def test_counts_only_existing_base_panels_and_deduplicates_adopted_takes(self):
        panels = [Panel(id="first", order=0), Panel(id="second", order=1)]
        self.episode(
            panels=panels,
            takes=[
                self.take("first", "variant", status="adopted", variant_id="variant"),
                self.take("first", "empty-variant", status="adopted", variant_id=""),
                self.take("removed", "orphan", status="adopted"),
                self.take("first", "rejected", status="rejected"),
                self.take("first", "early-candidate"),
                self.take("second", "adopted", status="adopted", created_at="2026-01-03"),
                self.take("second", "duplicate", status="adopted", created_at="2026-01-04"),
            ],
        )

        item = self.summaries()[0]
        self.assertEqual((item["panel_count"], item["adopted_count"]), (2, 1))
        self.assertEqual(item["cover_asset_id"], "adopted")
        self.assertEqual(
            self.store.series_stats()[self.series.id],
            {
                "episodes": 1,
                "imported": 0,
                "panels": 2,
                "adopted": 1,
                "cover": "adopted",
                "synopsis": "",
            },
        )

    def test_candidate_cover_uses_panel_order_then_created_at_then_take_order(self):
        # Neither the panel array nor the take array is sorted by panel order or time.
        self.episode(
            panels=[Panel(id="later", order=9), Panel(id="first", order=0)],
            takes=[
                self.take("later", "older-later-panel", created_at="2025-01-01"),
                self.take("first", "newer-first-panel", created_at="2026-01-03"),
                self.take("first", "first-equal", created_at="2026-01-02"),
                self.take("first", "second-equal", created_at="2026-01-02"),
                self.take("first", "rejected-earliest", status="rejected", created_at="2025-01-01"),
            ],
        )

        self.assertEqual(self.summaries()[0]["cover_asset_id"], "first-equal")
        self.assertEqual(self.store.series_stats()[self.series.id]["cover"], "first-equal")

    def test_episode_adopted_cover_uses_time_but_series_preserves_take_order(self):
        self.episode(
            panels=[Panel(id="later", order=9), Panel(id="first", order=0)],
            takes=[
                self.take("later", "later-panel", status="adopted", created_at="2025-01-01"),
                self.take("first", "first-in-array", status="adopted", created_at="2026-01-03"),
                self.take("first", "earlier-time", status="adopted", created_at="2026-01-02"),
                self.take("first", "same-time", status="adopted", created_at="2026-01-02"),
            ],
        )

        item = self.summaries()[0]
        self.assertEqual((item["adopted_count"], item["cover_asset_id"]), (2, "earlier-time"))
        self.assertEqual(self.store.series_stats()[self.series.id]["cover"], "first-in-array")

    def test_equal_panel_orders_keep_take_order_for_cover_ties(self):
        episode = self.episode(
            panels=[Panel(id="first", order=0), Panel(id="second", order=1)],
            takes=[
                self.take("second", "second-panel-first-take", status="adopted"),
                self.take("first", "first-panel-second-take", status="adopted"),
            ],
        )
        # Read stored JSON directly to exercise stable cover ties across equal panel orders.
        payload = episode.model_dump(mode="json")
        payload["panels"][1]["order"] = 0
        with self.store.tx() as db:
            db.execute(
                "UPDATE episodes SET payload_json = ? WHERE id = ?",
                (json.dumps(payload), episode.id),
            )

        item = self.summaries()[0]
        self.assertEqual(
            (item["adopted_count"], item["cover_asset_id"]), (2, "second-panel-first-take")
        )
        self.assertEqual(
            self.store.series_stats()[self.series.id]["cover"], "second-panel-first-take"
        )

    def test_series_uses_earliest_adopted_episode_and_first_nonblank_synopsis(self):
        # Insert episodes in reverse order to exercise the SQL ordering across episodes.
        self.episode(
            order=4,
            panels=[Panel(id="latest", order=0)],
            takes=[self.take("latest", "latest-adopted", status="adopted")],
            synopsis="Later synopsis",
        )
        self.episode(
            order=3,
            panels=[Panel(id="adopted", order=0)],
            takes=[self.take("adopted", "first-adopted", status="adopted")],
            synopsis="  First synopsis  ",
        )
        self.episode(
            order=2,
            panels=[Panel(id="candidate", order=0)],
            takes=[self.take("candidate", "first-candidate")],
            synopsis=" \n ",
        )
        self.episode(order=1)
        self.episode(
            order=0,
            panels=[Panel(id="deleted", order=0)],
            takes=[self.take("deleted", "deleted-adopted", status="adopted")],
            synopsis="Deleted synopsis",
            deleted_at="2026-01-01",
        )
        other = self.store.create_series(Series(title="Other"))
        self.store.create_episode(
            Episode(series_id=other.id, title="Other", order=0, panels=[Panel(order=0)])
        )

        stats = self.store.series_stats()
        self.assertEqual(
            stats[self.series.id],
            {
                "episodes": 4,
                "imported": 0,
                "panels": 3,
                "adopted": 2,
                "cover": "first-adopted",
                "synopsis": "First synopsis",
            },
        )
        self.assertEqual(
            stats[other.id],
            {
                "episodes": 1,
                "imported": 0,
                "panels": 1,
                "adopted": 0,
                "cover": None,
                "synopsis": "",
            },
        )

    def test_series_falls_back_to_earliest_episode_with_a_nonrejected_base_take(self):
        self.episode(order=0)
        self.episode(
            order=1,
            panels=[Panel(id="rejected", order=0)],
            takes=[self.take("rejected", "rejected", status="rejected")],
        )
        self.episode(
            order=2,
            panels=[Panel(id="candidate", order=0)],
            takes=[self.take("candidate", "first-candidate", created_at="2026-01-02")],
        )
        self.episode(
            order=3,
            panels=[Panel(id="later", order=0)],
            takes=[self.take("later", "later-episode-older-take", created_at="2025-01-01")],
        )

        self.assertEqual(self.store.series_stats()[self.series.id]["cover"], "first-candidate")
        self.assertEqual(
            [item["cover_asset_id"] for item in self.summaries()],
            [None, None, "first-candidate", "later-episode-older-take"],
        )

    def test_paging_keeps_metadata_totals_and_excludes_deleted_and_other_series(self):
        latest = self.episode(order=5)
        self.episode(order=2, deleted_at="2026-01-01")
        middle = self.episode(
            order=3,
            panels=[Panel(id="middle", order=0)],
            takes=[self.take("middle", "middle-cover", status="adopted")],
            revision=7,
            created_at="2026-01-01",
            updated_at="2026-01-02",
        )
        first = self.episode(order=1)
        other = self.store.create_series(Series(title="Other"))
        self.store.create_episode(Episode(series_id=other.id, title="Other", order=0))

        items, total = self.store.episode_summaries(self.series.id, offset=1, limit=1)
        self.assertEqual(total, 3)
        self.assertEqual(
            items,
            [
                {
                    "id": middle.id,
                    "series_id": self.series.id,
                    "title": middle.title,
                    "order": 3,
                    "panel_count": 1,
                    "revision": 7,
                    "adopted_count": 1,
                    "cover_asset_id": "middle-cover",
                    "created_at": "2026-01-01",
                    "updated_at": "2026-01-02",
                }
            ],
        )
        self.assertEqual(
            [item["id"] for item in self.summaries()], [first.id, middle.id, latest.id]
        )
        self.assertEqual(self.store.episode_summaries(self.series.id, offset=3), ([], 3))

    def test_empty_series_and_episodes_and_missing_series(self):
        self.assertEqual(self.store.series_stats(), {})
        self.assertEqual(self.store.episode_summaries(self.series.id), ([], 0))
        self.episode()
        self.assertEqual(
            self.store.series_stats()[self.series.id],
            {
                "episodes": 1,
                "imported": 0,
                "panels": 0,
                "adopted": 0,
                "cover": None,
                "synopsis": "",
            },
        )
        self.assertEqual(
            (self.summaries()[0]["adopted_count"], self.summaries()[0]["cover_asset_id"]), (0, None)
        )
        with self.assertRaises(NotFound):
            self.store.episode_summaries("missing")

    def test_shelf_and_pages_share_cards_and_local_edits_expire_only_one(self):
        episodes = [self.episode(order=i) for i in range(4)]
        with mock.patch(
            "mio_server.episode_cards._episode_summary", wraps=_episode_summary
        ) as read:
            self.store.episode_summaries(self.series.id, offset=2, limit=1)
            self.assertEqual(read.call_count, 1)
            self.store.series_stats()
            self.assertEqual(read.call_count, 4)
            self.summaries()
            self.assertEqual(read.call_count, 4)
            edited = episodes[1]
            edited.panels = [Panel(id="p1", order=0)]
            edited.takes = [self.take("p1", "adopted", status="adopted")]
            edited.synopsis = "雨停了"
            self.store.save_episode(edited)
            card = self.summaries()[1]
            self.assertEqual((card["cover_asset_id"], card["revision"]), ("adopted", 1))
            self.assertEqual(self.store.series_stats()[self.series.id]["synopsis"], "雨停了")
            self.assertEqual(read.call_count, 5)

    def test_cold_cards_decode_utf8_with_emoji_and_nested_take_parameters(self):
        self.episode(
            synopsis="  雨后的车站 🌧️\n明天见。  ",
            panels=[Panel(id="幕一", order=0)],
            takes=[
                self.take(
                    "幕一",
                    "晴空",
                    status="adopted",
                    parameter_snapshot={"seed": 2**64 - 1, "text": ["清晨", {"雨": "☔" * 1024}]},
                )
            ],
        )
        with mock.patch(
            "mio_server.episode_cards._episode_summary", wraps=_episode_summary
        ) as read:
            stats = self.store.series_stats()[self.series.id]
            self.assertIsInstance(read.call_args.args[0], bytes)
        self.assertEqual(stats["synopsis"], "雨后的车站 🌧️\n明天见。")
        self.assertEqual((stats["adopted"], stats["cover"]), (1, "晴空"))
        self.assertEqual(self.summaries()[0]["cover_asset_id"], "晴空")

    def test_rollback_and_reusing_an_id_do_not_reuse_a_stale_card(self):
        item = self.episode(synopsis="before")
        self.summaries()
        with self.assertRaisesRegex(RuntimeError, "abort"):
            with self.store.tx():
                item.synopsis = "inside"
                self.store.save_episode(item)
                self.assertEqual(self.store.series_stats()[self.series.id]["synopsis"], "inside")
                raise RuntimeError("abort")
        self.assertEqual(self.store.series_stats()[self.series.id]["synopsis"], "before")
        self.store.delete_episode(item.id)
        self.episode(id=item.id, synopsis="replacement")
        self.assertEqual(self.store.series_stats()[self.series.id]["synopsis"], "replacement")

    def test_another_connection_committing_during_a_read_expires_the_old_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "studio.sqlite3"
            reader = SQLiteStore(path)
            writer = SQLiteStore(path)
            try:
                reader.create_series(self.series)
                item = reader.create_episode(
                    Episode(series_id=self.series.id, order=0, title="a", synopsis="before")
                )
                with reader.tx():
                    self.assertEqual(reader.series_stats()[self.series.id]["synopsis"], "before")
                    item.synopsis = "after"
                    writer.save_episode(item)
                    page, _ = reader.episode_summaries(self.series.id)
                    self.assertEqual(page[0]["revision"], 0)
                self.assertEqual(reader.series_stats()[self.series.id]["synopsis"], "after")
                self.assertEqual(reader.episode_summaries(self.series.id)[0][0]["revision"], 1)
            finally:
                writer.close()
                reader.close()

    def test_same_revision_raw_updates_expire_cards_and_cache_stays_out_of_backup(self):
        item = self.episode(synopsis="old")
        self.store.series_stats()
        with self.store.tx() as db:
            db.execute(
                "UPDATE episodes SET payload_json = json_set(payload_json, '$.synopsis', ?) "
                "WHERE id = ?",
                ("new", item.id),
            )
        self.assertEqual(self.store.series_stats()[self.series.id]["synopsis"], "new")
        copy = sqlite3.connect(":memory:")
        self.addCleanup(copy.close)
        self.store._conn.backup(copy)
        self.assertFalse(
            copy.execute(
                "SELECT 1 FROM sqlite_master WHERE name = 'episode_cards' OR type = 'trigger'"
            ).fetchone()
        )

    def test_series_stats_parses_each_payload_before_reading_the_next_row(self):
        for order in range(3):
            self.episode(order=order)
        connection = self.store._conn
        case = self

        with mock.patch(
            "mio_server.episode_cards._episode_summary", wraps=_episode_summary
        ) as parse:

            class StreamingCursor:
                def __init__(self, cursor):
                    self.cursor = cursor

                def __iter__(self):
                    for index, row in enumerate(self.cursor):
                        # Reject collecting the cursor into a list before parsing its rows.
                        case.assertEqual(parse.call_count, index)
                        yield row

                def fetchall(self):
                    raise AssertionError("series_stats must not fetch all episode payloads")

            def execute(sql, args=()):
                return StreamingCursor(connection.execute(sql, args))

            proxy = mock.Mock(wraps=connection)
            proxy.execute.side_effect = execute
            with mock.patch.object(self.store, "_conn", proxy):
                stats = self.store.series_stats()

        self.assertEqual(parse.call_count, 3)
        self.assertEqual(stats[self.series.id]["episodes"], 3)


if __name__ == "__main__":
    unittest.main()
