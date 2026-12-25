"""Image-channel preferences, frozen job budgets, and safe retry decisions."""

import threading
import unittest
from unittest import mock

from pydantic import ValidationError

from mio_server import settings as SET
from mio_server.jobs import ExecError, ItemSpec, JobConflict, JobEngine
from mio_server.retry_policy import RetryPolicy

from .test_jobs import Recorder
from .test_render_qa import Harness


class PolicyTests(unittest.TestCase):
    def test_settings_validate_custom_codes_and_delays(self):
        for policy in (
            {"mode": "always"},
            {"mode": "custom"},
            {"mode": "custom", "codes": []},
            {"codes": ["code with spaces"]},
            {"codes": ["a" * 65]},
            {"codes": [str(i) for i in range(33)]},
            {"max_retries": 0},
            {"max_retries": 11},
            {"max_retries": 1.5},
            {"initial_delay_ms": 99},
            {"initial_delay_ms": 400, "max_delay_ms": 399},
            {"max_delay_ms": 300001},
            {"jitter": -0.01},
            {"jitter": 1.01},
            {"retry_uncertain": "true"},
        ):
            with self.subTest(policy=policy), self.assertRaises(ValidationError):
                SET.ImageChannel(id="demo", retry_policy=policy)
        self.assertIsNone(SET.ImageChannel(id="demo").retry_policy)
        self.assertEqual(RetryPolicy(codes=["Busy", "busy", "503"]).codes, ["busy", "503"])

    def test_custom_codes_match_status_category_or_provider_but_never_override_guards(self):
        policy = RetryPolicy(
            mode="custom", codes=["503", "Model.Busy-1", "timeout"], retry_uncertain=True
        )
        for detail, allowed in (
            ({"code": "server_error", "status": 503}, True),
            ({"code": "invalid_request", "provider_code": "MODEL.busy-1"}, True),
            ({"code": "timeout"}, True),
            ({"code": "network_error"}, False),
            ({"code": "download_error", "status": 503}, False),
            ({"code": "content_filter", "status": 503}, False),
            ({"code": "auth_error", "status": 503}, False),
        ):
            error = {"kind": "cloud_error", "detail": detail}
            with self.subTest(detail=detail):
                delay = policy.delay(error, uncertain=True, retries=0)
                self.assertEqual(delay is not None, allowed)

    def test_transient_backoff_is_capped_but_respects_a_longer_server_cooldown(self):
        policy = RetryPolicy(initial_delay_ms=500, max_delay_ms=1100, jitter=0.2, max_retries=4)
        error = {"kind": "rate_limited", "detail": {"code": "rate_limited"}}
        with mock.patch("mio_server.retry_policy.random.uniform", return_value=1.1) as jitter:
            delays = [policy.delay(error, uncertain=False, retries=i) for i in range(3)]
        jitter.assert_called_with(0.8, 1.2)
        self.assertEqual(delays, [0.55, 1.1, 1.1])
        error["detail"]["retry_after_seconds"] = 60
        self.assertEqual(policy.delay(error, uncertain=False, retries=3), 60)
        self.assertIsNone(policy.delay(error, uncertain=False, retries=4))
        self.assertIsNone(policy.delay(error, uncertain=True, retries=0))


class CloudRetryTests(unittest.TestCase):
    def setUp(self):
        self.engine = JobEngine(":memory:", poll=0.01)
        self.addCleanup(self.engine.close)

    def test_each_channel_keeps_its_own_budget_and_manual_retry_resets_only_that_item(self):
        def execute(ctx):
            if ctx.idx == 0 or ctx.attempt == 1:
                raise ExecError("limited", kind="rate_limited", sent=False)
            return {"attempt": ctx.attempt}

        recorder = Recorder(execute)
        self.engine.register("cloud.render", recorder)
        saved = RetryPolicy(max_retries=1, initial_delay_ms=100, jitter=0)
        specs = [
            ItemSpec({}, retry_policy=RetryPolicy(mode="off")),
            ItemSpec({}, retry_policy=saved),
            ItemSpec({}),
        ]
        job = self.engine.submit("cloud.render", specs, max_retries=0, idempotency_key="mixed")
        saved.mode = "off"
        again = self.engine.submit("cloud.render", specs, max_retries=5, idempotency_key="mixed")
        self.assertEqual(job["id"], again["id"])
        self.assertEqual([item["max_retries"] for item in again["items"]], [0, 1, 0])
        done = self.engine.wait(job["id"])
        self.assertEqual([item["attempts"] for item in done["items"]], [1, 2, 1])
        self.engine.retry(job["id"], indexes=[2])
        done = self.engine.wait(job["id"])
        self.assertEqual([item["attempts"] for item in done["items"]], [1, 2, 2])
        self.assertEqual([item["auto_retries"] for item in done["items"]], [0, 1, 0])
        self.assertEqual(recorder.calls, 5)

    def test_uncertain_retry_requires_opt_in_and_preserves_delivery_on_cancel(self):
        scheduled = threading.Event()
        self.engine.listeners.append(
            lambda evt: scheduled.set() if evt["type"] == "retry_scheduled" else None
        )

        def execute(ctx):
            ctx.mark_sent()
            raise ExecError("read timeout", kind="cloud_error", detail={"code": "timeout"})

        self.engine.register("cloud.render", Recorder(execute))
        regular = self.engine.submit("cloud.render", [ItemSpec({})], max_retries=2)
        unresolved = self.engine.wait(regular["id"])["items"][0]
        self.assertEqual((unresolved["state"], unresolved["attempts"]), ("uncertain", 1))
        self.assertFalse(scheduled.is_set())
        opted_in = RetryPolicy(retry_uncertain=True, initial_delay_ms=30000, jitter=0)
        job = self.engine.submit("cloud.render", [ItemSpec({}, retry_policy=opted_in)])
        self.assertTrue(scheduled.wait(3))
        item = self.engine.get(job["id"])["items"][0]
        self.assertEqual(item["state"], "pending")
        self.assertIsNotNone(item["retry_after"])
        stopped = self.engine.cancel(job["id"])["items"][0]
        self.assertIsNone(stopped["retry_after"])
        self.assertTrue(stopped["sent"])
        with self.assertRaises(JobConflict):
            self.engine.retry(job["id"])

    def test_default_only_retries_definitive_temporary_errors(self):
        def execute(ctx):
            if ctx.idx == 0 and ctx.attempt == 2:
                return {"ok": True}
            code = ("network_error", "quota_exhausted", "invalid_request", "unknown")[ctx.idx]
            raise ExecError("failure", kind="cloud_error", sent=False, detail={"code": code})

        self.engine.register("cloud.render", Recorder(execute))
        job = self.engine.submit(
            "cloud.render", [ItemSpec({}) for _ in range(4)], max_retries=2, failure_limit=0
        )
        done = self.engine.wait(job["id"])
        self.assertEqual([item["attempts"] for item in done["items"]], [2, 1, 1, 1])


class PlannedPolicyTests(Harness):
    def test_default_channel_and_edit_both_freeze_policy_without_credentials(self):
        channel = SET.ImageChannel(
            id="named", kind="chat_image", api_key="private-value", retry_policy={"max_retries": 4}
        )
        settings = SET.AppSettings(
            image_channels=[channel], image_channel=channel.id, retry_count=0
        )
        self.store.put_doc(settings)
        self.engine.executors["cloud.render"].backend = lambda name: SET.image_backend(
            SET.load(self.store), SET.llm_factory(self.store), name
        )
        profile = self.render.profile(None).model_copy(
            update={"id": "cloud-default", "cloud_shape": True, "cloud_refine": False}
        )
        self.store.put_doc(profile)
        job = self.render.render(self.episode.id, ["p02"], profile_id=profile.id, candidates=1)
        self.assertEqual(job["max_retries"], 0)
        self.assertEqual(job["items"][0]["max_retries"], 4)
        self.assertNotIn("private-value", str(job))
        settings.image_channels[0].retry_policy = RetryPolicy(mode="off")
        self.store.put_doc(settings)
        self.assertEqual(self.engine.get(job["id"])["items"][0]["max_retries"], 4)
        self.engine.cancel(job["id"])
        episode = self.run_job(self.render.render(self.episode.id, ["p02"], candidates=1))
        edited = self.render.edit(
            episode.id, episode.takes[0].id, "edit", {"instruction": "green door"}
        )
        self.assertEqual(edited["items"][0]["input"]["retry_policy"]["mode"], "off")
        self.assertEqual(edited["items"][0]["max_retries"], 0)
