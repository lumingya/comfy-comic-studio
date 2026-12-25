"""Exercise chat responses and incomplete image sets without starting a server."""

import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[2] / "clients"), *sys.path]):
    from astrbot_mio import flow


class AstrBotFlowTests(unittest.TestCase):
    def setUp(self):
        self.mio = Mock(spec=flow.MioClient)
        self.mio.list_series.return_value = [{"id": "book", "title": "机器人作品"}]
        self.episode = {
            "id": "episode",
            "title": "风筝",
            "panels": [{"id": "back", "order": 1}, {"id": "front", "order": 0}],
            "takes": [],
        }
        self.mio.generate_episode.return_value = self.episode
        self.mio.get_episode.return_value = self.episode
        self.mio.render_episode.return_value = {"id": "job"}
        self.mio.wait_job.return_value = {"state": "completed", "skipped": 1}

    def test_flat_counts_distinguish_completed_skipped_and_unconfirmed(self):
        self.mio.list_jobs.return_value = [
            {
                "title": "风筝",
                "state": "running",
                "done": 2,
                "total": 10,
                "failed": 2,
                "skipped": 1,
                "uncertain": 1,
                "sent_canceled": 1,
                "canceled_count": 3,
            },
            {"kind": "render", "state": "paused", "done": 0, "total": 3},
        ]
        summary = flow.job_summary(self.mio)
        self.mio.list_jobs.assert_called_once_with(active=True)
        self.assertIn("风筝 · 进行中 · 完成 2/10", summary)
        self.assertIn("2 项失败 · 1 项跳过 · 1 项待核对", summary)
        self.assertIn("1 项发出后取消，需核对 · 2 项发出前取消", summary)
        self.assertIn("render · 已暂停 · 完成 0/3", summary)

    def test_incomplete_job_prevents_partial_adoption_and_export(self):
        self.episode["takes"] = [
            {"id": "one", "panel_id": "front", "status": "candidate"},
            {"id": "two", "panel_id": "back", "status": "rejected"},
            {"id": "other", "panel_id": "back", "status": "adopted", "variant_id": "extra"},
        ]
        with self.assertRaises(flow.MioError) as caught:
            flow.draw(self.mio, "风筝")
        self.assertEqual(caught.exception.kind, "missing_panel_images")
        self.assertIn("第 2 格缺图", caught.exception.detail)
        self.assertIn("生成任务", caught.exception.detail)
        self.mio.render_episode.assert_called_once()
        self.mio.adopt_take.assert_not_called()
        self.mio.strip_png.assert_not_called()

    def test_skips_do_not_block_export_when_base_images_are_available(self):
        self.episode["takes"] = [
            {"id": "old", "panel_id": "front", "status": "adopted"},
            {"id": "new", "panel_id": "front", "status": "candidate"},
            {"id": "low", "panel_id": "back", "status": "candidate", "score": 0.5},
            {"id": "high", "panel_id": "back", "status": "candidate", "score": 0.8},
            {
                "id": "other",
                "panel_id": "back",
                "status": "candidate",
                "score": 1,
                "variant_id": "extra",
            },
        ]
        self.mio.adopt_take.return_value = {
            **self.episode,
            "takes": [
                self.episode["takes"][0],
                {"id": "high", "panel_id": "back", "status": "adopted"},
            ],
        }
        self.mio.strip_png.return_value = b"png"
        self.assertEqual(flow.draw(self.mio, "风筝")[1], b"png")
        self.mio.adopt_take.assert_called_once_with("episode", "high")
        self.mio.strip_png.assert_called_once_with("episode", width=720)

    def test_an_adoption_lost_while_picking_prevents_export(self):
        self.episode["takes"] = [
            {"id": "first", "panel_id": "front", "status": "adopted"},
            {"id": "second", "panel_id": "back", "status": "candidate"},
        ]
        self.mio.adopt_take.return_value = {
            **self.episode,
            "takes": [{"id": "second", "panel_id": "back", "status": "adopted"}],
        }
        with self.assertRaisesRegex(flow.MioError, "第 1 格缺图"):
            flow.draw(self.mio, "风筝")
        self.mio.strip_png.assert_not_called()

    def test_canceled_job_points_to_review_without_echoing_upstream_details(self):
        self.mio.wait_job.return_value = {"state": "canceled", "error": "private text"}
        with self.assertRaises(flow.MioError) as caught:
            flow.draw(self.mio, "风筝")
        self.assertIn("已取消", caught.exception.detail)
        self.assertIn("核对", caught.exception.detail)
        self.assertNotIn("private text", caught.exception.detail)
        self.mio.render_episode.assert_called_once()
        self.mio.get_episode.assert_not_called()
        self.mio.strip_png.assert_not_called()
