import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mio_server.jobs import LOCAL, Candidate, ExecError, ItemSpec, JobConflict, JobEngine
from mio_server.retry_policy import RetryPolicy

from .test_jobs import Recorder


def disconnected():
    return ExecError("lost response", kind="cloud_error", detail={"code": "network_error"})


def rejected(status=400):
    code = "rate_limited" if status == 429 else "invalid_request"
    return ExecError(
        f"HTTP {status}", kind="cloud_error", sent=False, detail={"code": code, "status": status}
    )


class RetryChainTests(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "jobs.sqlite3"
        self.executor = Recorder()
        self.executor.replay_safe = True
        self.clock = self.enterContext(patch("mio_server.jobs.runtime.time"))
        self.clock.time.return_value = 1000.0
        self.open_engine()

    def open_engine(self):
        self.engine = JobEngine(self.path, autostart=False)
        self.addCleanup(self.engine.close)
        self.engine.register("cloud.render", self.executor)

    def submit(self, retries=1, *, retry_uncertain=True):
        policy = RetryPolicy(max_retries=retries, retry_uncertain=retry_uncertain, jitter=0)
        spec = ItemSpec({}, retry_policy=policy)
        self.job_id = self.engine.submit("cloud.render", [spec])["id"]

    def item(self):
        return self.engine.get(self.job_id)["items"][0]

    def claim(self):
        self.clock.time.return_value = self.item()["retry_after"] or self.clock.time.return_value
        ctx = self.engine._claim(Candidate(self.job_id, 0, LOCAL), None)
        self.assertIsNotNone(ctx)
        return ctx

    def attempt(self, error=None, *, send=True):
        def execute(ctx):
            # The cloud adapter checkpoints before dispatch, including for a later HTTP 400.
            if send:
                ctx.mark_sent()
            if error:
                raise error
            return {"ok": True}

        self.executor.behaviour = execute
        self.engine._run(self.claim(), LOCAL, None)
        return self.item()

    def test_rejection_after_disconnect_requires_confirmation_and_preserves_last_error(self):
        self.submit()
        self.attempt(disconnected())
        item = self.attempt(rejected())
        self.assertEqual(self.engine.get(self.job_id)["state"], "blocked")
        self.assertEqual(
            (item["state"], item["attempts"], item["auto_retries"]), ("uncertain", 2, 1)
        )
        self.assertEqual(item["error"]["kind"], "previous_attempt_uncertain")
        self.assertEqual(
            item["error"]["detail"]["last_error"],
            {
                "kind": "cloud_error",
                "message": "HTTP 400",
                "detail": {"code": "invalid_request", "status": 400},
                "upstream": None,
            },
        )
        with self.assertRaisesRegex(JobConflict, "uncertain"):
            self.engine.retry(self.job_id)
        self.assertEqual(self.engine.tick(), 0)
        self.assertEqual(self.executor.calls, 2)
        self.engine.resolve(self.job_id, 0, "resubmit", expected_epoch=item["epoch"])
        fresh = self.attempt(rejected())
        self.assertEqual((fresh["state"], fresh["auto_retries"]), ("failed", 0))
        self.assertEqual(fresh["error"]["kind"], "cloud_error")

    def test_intermediate_rejections_pause_and_restart_preserve_first_risk_until_settled(self):
        self.submit(retries=3)
        self.attempt(disconnected())
        waiting = self.attempt(rejected(429))
        self.assertTrue(waiting["sent"])
        self.engine.pause(self.job_id)
        self.engine.close()
        self.open_engine()
        self.clock.time.return_value = waiting["retry_after"]
        self.assertEqual(self.engine.tick(), 0)
        self.engine.resume(self.job_id)
        self.attempt(rejected(429))
        item = self.attempt(rejected())
        self.assertEqual((item["state"], item["auto_retries"]), ("uncertain", 3))
        self.assertEqual(self.executor.calls, 4)
        self.engine.resolve(self.job_id, 0, "failed")
        self.assertEqual(self.item()["state"], "failed")
        self.assertEqual(self.item()["error"]["resolution"]["action"], "failed")
        self.engine.retry(self.job_id)
        self.assertEqual(self.attempt(rejected())["state"], "failed")

    def test_restart_before_new_send_keeps_only_the_authorized_retry(self):
        self.submit()
        self.attempt(disconnected())
        self.claim()
        self.assertFalse(self.item()["sent"])
        self.assertIsNone(self.item()["error"])
        self.engine.close()
        self.open_engine()
        item = self.item()
        self.assertEqual((item["state"], item["sent"], item["auto_retries"]), ("pending", True, 1))
        self.assertEqual(self.attempt(rejected())["state"], "uncertain")
        self.assertEqual(self.executor.calls, 2)

    def test_restart_after_new_send_stops_for_review(self):
        self.submit(retries=2)
        self.attempt(disconnected())
        self.claim().mark_sent()
        self.engine.close()
        self.open_engine()
        item = self.item()
        self.assertEqual(item["state"], "uncertain")
        self.assertEqual(item["error"]["kind"], "result_unconfirmed")
        self.assertEqual(self.engine.tick(), 0)

    def test_cancel_before_next_send_still_requires_confirmation(self):
        self.submit(retries=2)
        self.attempt(disconnected())
        self.attempt(rejected(429))
        ctx = self.claim()
        stopped = self.engine.cancel(self.job_id)
        self.engine._run(ctx, LOCAL, None)
        self.assertEqual(stopped["sent_canceled"], 1)
        self.assertEqual(self.item()["error"]["kind"], "canceled_after_send")
        with self.assertRaisesRegex(JobConflict, "uncertain"):
            self.engine.retry(self.job_id)
        self.assertEqual(self.executor.calls, 2)

    def test_known_rejections_and_preflight_failures_do_not_imply_unknown_delivery(self):
        self.submit()
        self.assertFalse(self.attempt(rejected(429))["sent"])
        self.assertEqual(self.attempt(rejected())["state"], "failed")
        self.engine.retry(self.job_id)
        local = self.attempt(ExecError("invalid", kind="bad_input"), send=False)
        self.assertEqual((local["state"], local["sent"]), ("failed", False))

    def test_unsent_failure_after_disconnect_cannot_clear_the_first_request(self):
        self.submit()
        self.attempt(disconnected())
        item = self.attempt(ExecError("invalid", kind="bad_input"), send=False)
        self.assertEqual((item["state"], item["sent"]), ("uncertain", True))
        self.assertEqual(item["error"]["detail"]["last_error"]["kind"], "bad_input")
        self.assertEqual(self.engine.cancel(self.job_id)["sent_canceled"], 1)

    def test_opt_out_and_another_uncertain_outcome_keep_the_actual_error(self):
        self.submit(retry_uncertain=False)
        first = self.attempt(disconnected())
        self.assertEqual((first["state"], first["auto_retries"]), ("uncertain", 0))
        self.assertEqual(self.engine.tick(), 0)
        self.submit()
        self.attempt(disconnected())
        last = self.attempt(disconnected())
        self.assertEqual((last["state"], last["error"]["kind"]), ("uncertain", "cloud_error"))

    def test_success_delivers_once_and_failed_local_save_only_replays(self):
        self.submit()
        self.attempt(disconnected())
        success = self.attempt()
        self.assertEqual((success["state"], success["error"]), ("complete", None))
        self.assertEqual(len(self.executor.applied), 1)
        self.submit()
        self.attempt(disconnected())
        with patch.object(self.executor, "on_complete", side_effect=RuntimeError("save failed")):
            pending = self.attempt()
        self.assertEqual((pending["state"], pending["save_status"]), ("failed", "ready"))
        self.assertEqual(pending["error"]["kind"], "apply_failed")
        with self.assertRaisesRegex(JobConflict, "replay"):
            self.engine.retry(self.job_id)
        self.engine.replay_result(self.job_id, 0)
        self.assertEqual(self.item()["state"], "complete")
        self.assertEqual(len(self.executor.applied), 2)
        self.assertEqual(self.executor.calls, 4)
