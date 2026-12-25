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

    def test_pending_saves_do_not_count_as_generation_failures(self):
        job = {"kind": "render", "state": "paused", "done": 1, "total": 4, "failed": 2}
        self.mio.list_jobs.return_value = [
            {**job, "pending_saves": 1},
            {**job, "pending_saves": 2},
        ]
        _, mixed, only_saves = flow.job_summary(self.mio).splitlines()
        self.assertIn("1 项失败 · 1 项待保存", mixed)
        self.assertIn("2 项待保存", only_saves)
        self.assertNotIn("失败", only_saves)

    def test_pending_save_points_to_original_item_without_exposing_provider_text(self):
        for status, action in (("ready", "重新保存"), ("unavailable", "检查原执行器")):
            with self.subTest(status=status):
                self.mio.reset_mock()
                self.mio.wait_job.return_value = {
                    "state": "failed",
                    "items": [
                        {"idx": 0, "state": "failed"},
                        {
                            "idx": 1,
                            "state": "failed",
                            "save_status": status,
                            "error": {"message": "private text"},
                        },
                    ],
                }
                with self.assertRaises(flow.MioError) as caught:
                    flow.draw(self.mio, "风筝")
                error = caught.exception
                self.assertEqual(error.kind, "job_pending_save")
                self.assertIn("第 2 项已收到结果", error.detail)
                self.assertIn(action, error.detail)
                self.assertIn("/jobs?job=job&item=1", error.detail)
                self.assertNotIn("private text", error.detail)
                self.assertNotIn("补图", error.detail)
                self.mio.render_episode.assert_called_once()
                self.mio.replay_job_result.assert_not_called()
                self.mio.retry_job.assert_not_called()
                self.mio.get_episode.assert_not_called()
                self.mio.strip_png.assert_not_called()

    def test_sent_canceled_and_uncertain_items_require_review_before_export(self):
        for status in ("canceled", "uncertain"):
            with self.subTest(status=status):
                self.mio.reset_mock()
                self.mio.wait_job.return_value = {
                    "state": "completed" if status == "canceled" else "blocked",
                    "items": [
                        {"idx": 0, "state": "canceled", "sent": False},
                        {"idx": 1, "state": status, "sent": True},
                    ],
                }
                with self.assertRaises(flow.MioError) as caught:
                    flow.draw(self.mio, "风筝")
                self.assertEqual(caught.exception.kind, "job_review")
                self.assertIn("核对原请求", caught.exception.detail)
                self.assertIn("/jobs?job=job&item=1", caught.exception.detail)
                self.assertNotIn("补图", caught.exception.detail)
                self.mio.render_episode.assert_called_once()
                self.mio.get_episode.assert_not_called()
                self.mio.strip_png.assert_not_called()

    def test_interrupted_wait_keeps_original_job_reference_and_never_resubmits(self):
        for exception, message in ((TimeoutError, "等待结果超时"), (OSError, "连接中断")):
            with self.subTest(exception=exception):
                self.mio.reset_mock()
                self.mio.wait_job.side_effect = exception("private text")
                with self.assertRaises(flow.MioError) as caught:
                    flow.draw(self.mio, "风筝")
                detail = caught.exception.detail
                self.assertIn("出图已提交", detail)
                self.assertIn(message, detail)
                self.assertIn("/jobs?job=job", detail)
                self.assertNotIn("private text", detail)
                self.mio.render_episode.assert_called_once()
                self.mio.wait_job.assert_called_once()
                self.mio.get_episode.assert_not_called()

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
