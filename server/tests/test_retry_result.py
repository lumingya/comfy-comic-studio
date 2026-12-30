"""A rerun owns its current result, while earlier deliveries remain in the work."""

import unittest
from types import SimpleNamespace
from unittest.mock import patch

from mio_server.jobs import LOCAL, Candidate, ExecError, ItemSpec, JobConflict, JobEngine
from mio_server.models import Episode, Panel, Series, TakeStatus
from mio_server.pipeline.render import RenderService
from mio_server.storage import SQLiteStore


def image(idx, attempt):
    return {"images": [{"asset_id": f"asset-{idx}-{attempt}"}]}


class RetryResultTests(unittest.TestCase):
    def setUp(self):
        self.store = SQLiteStore(":memory:")
        self.addCleanup(self.store.close)
        self.engine = JobEngine(autostart=False)
        self.addCleanup(self.engine.close)
        render = RenderService(self.store, None, self.engine)
        self.executor = SimpleNamespace(
            execute=lambda ctx: image(ctx.idx, ctx.attempt),
            reconcile=lambda ctx: None,
            on_complete=render.apply_result,
            replay_safe=True,
        )
        self.engine.register("cloud.render", self.executor)
        series = self.store.create_series(Series(title="Sketches"))
        episode = self.store.create_episode(
            Episode(series_id=series.id, title="Rain", order=0, panels=[Panel(id="p", order=0)])
        )
        self.episode_id = episode.id
        meta = {"episode_id": episode.id, "panel_id": "p", "adopt_first": True}
        items = [ItemSpec({"meta": meta}) for _ in range(2)]
        self.jid = self.engine.submit("cloud.render", items, owner=episode.id)["id"]
        for idx in range(2):
            self.engine._run(self.claim(idx), LOCAL, None)
        self.original = self.engine.get(self.jid)["items"]
        self.assertEqual([i["result"] for i in self.original], [image(0, 1), image(1, 1)])
        self.history = self.engine.deliveries(self.jid)
        self.takes = self.store.get_episode(episode.id).takes
        self.assertEqual([t.status for t in self.takes], [TakeStatus.adopted, TakeStatus.candidate])

    def claim(self, idx):
        ctx = self.engine._claim(Candidate(self.jid, idx, LOCAL), None)
        self.assertIsNotNone(ctx)
        return ctx

    def assert_empty_rerun(self, state):
        first, other = self.engine.get(self.jid)["items"]
        self.assertEqual(first["state"], state)
        self.assertIsNone(first["result"])
        self.assertEqual(other, self.original[1])
        self.assertEqual(self.engine.deliveries(self.jid), self.history)
        self.assertEqual(self.store.get_episode(self.episode_id).takes, self.takes)

    def test_rerun_has_no_old_image_through_review_and_failure(self):
        self.engine.retry(
            self.jid,
            indexes=[0],
            include_complete=True,
            expected_state="complete",
            expected_epochs={0: self.original[0]["epoch"]},
        )
        self.assert_empty_rerun("pending")
        ctx = self.claim(0)
        self.assert_empty_rerun("running")
        with patch.object(self.executor, "execute", side_effect=ExecError("lost", sent=True)):
            self.engine._run(ctx, LOCAL, None)
        self.assert_empty_rerun("uncertain")
        self.engine.resolve(self.jid, 0, "reconcile")
        self.assert_empty_rerun("uncertain")
        self.engine.resolve(self.jid, 0, "failed")
        self.assert_empty_rerun("failed")

    def test_rejected_rerun_then_retry_failed_only_adds_a_new_candidate(self):
        self.engine.retry(self.jid, [0], include_complete=True)
        with patch.object(self.executor, "execute", side_effect=ExecError("rejected", sent=False)):
            self.engine._run(self.claim(0), LOCAL, None)
        self.assert_empty_rerun("failed")
        self.engine.retry(self.jid)
        self.assert_empty_rerun("pending")
        self.engine._run(self.claim(0), LOCAL, None)
        first, other = self.engine.get(self.jid)["items"]
        self.assertEqual(first["result"], image(0, 3))
        self.assertEqual(other, self.original[1])
        takes = self.store.get_episode(self.episode_id).takes
        self.assertEqual(takes[:-1], self.takes)
        self.assertEqual(takes[-1].asset_id, "asset-0-3")
        self.assertEqual(takes[-1].status, TakeStatus.candidate)
        history = self.engine.deliveries(self.jid)
        self.assertEqual([d["attempt"] for d in history if d["idx"] == 0], [1, 3])

    def test_cancel_after_send_does_not_restore_previous_result(self):
        self.engine.retry(self.jid, [0], include_complete=True)
        ctx = self.claim(0)
        ctx.mark_sent()
        self.engine.cancel(self.jid)
        self.engine._run(ctx, LOCAL, None)
        with self.assertRaises(JobConflict):
            self.engine.retry(self.jid, [0])
        self.assert_empty_rerun("canceled")

    def test_blocked_retry_preserves_completed_and_pending_save_results(self):
        self.engine.retry(self.jid, [1], include_complete=True)
        with self.assertLogs("mio.jobs", level="ERROR"):
            with patch.object(self.executor, "on_complete", side_effect=OSError("disk full")):
                self.engine._run(self.claim(1), LOCAL, None)
        with self.assertRaises(JobConflict):
            self.engine.retry(self.jid, [0, 1], include_complete=True)
        first, pending = self.engine.get(self.jid)["items"]
        self.assertEqual(first, self.original[0])
        self.assertEqual(pending["result"], image(1, 2))
        saved = self.engine.replay_result(self.jid, 1)["items"][1]
        self.assertEqual((saved["state"], saved["result"]), ("complete", image(1, 2)))
