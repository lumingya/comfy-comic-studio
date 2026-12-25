"""Image-channel preferences, frozen job budgets, and safe retry decisions."""

import threading
import unittest
from unittest import mock

import httpx
from pydantic import ValidationError

from mio_server import settings as SET
from mio_server.jobs import ExecError, ItemSpec, JobConflict, JobEngine
from mio_server.models import Episode, Panel, Series
from mio_server.pipeline.providers import OpenAIImages
from mio_server.retry_policy import RetryPolicy

from .api_harness import ApiCase
from .test_jobs import Recorder, drain
from .test_providers import Recorder as HttpRecorder
from .test_render_qa import Harness


class PolicyTests(unittest.TestCase):
    def test_settings_validate_custom_codes_and_delays(self):
        for policy in (
            {"mode": "always"},
            {"mode": "custom"},
            {"mode": "custom", "codes": []},
            {"mode": "custom", "stop_keywords": ["quota"]},
            {"codes": ["code with spaces"]},
            {"codes": ["a" * 65]},
            {"codes": [str(i) for i in range(33)]},
            {"retry_keywords": ["   "]},
            {"retry_keywords": ["a" * 65]},
            {"stop_keywords": [str(i) for i in range(33)]},
            {"backoff_multiplier": 0.5},
            {"backoff_multiplier": 10.1},
            {"backoff_multiplier": True},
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

    def test_custom_codes_match_status_category_or_provider_but_never_repeat_downloads(self):
        policy = RetryPolicy(
            mode="custom", codes=["403", "503", "Model.Busy-1", "timeout"], retry_uncertain=True
        )
        for detail, allowed in (
            ({"code": "server_error", "status": 503}, True),
            ({"code": "invalid_request", "provider_code": "MODEL.busy-1"}, True),
            ({"code": "timeout"}, True),
            ({"code": "network_error"}, False),
            ({"code": "download_error", "status": 503}, False),
            ({"code": "content_filter", "status": 403}, True),
            ({"code": "auth_error", "status": 403}, True),
            ({"code": "auth_error", "status": 401}, False),
        ):
            error = {"kind": "cloud_error", "detail": detail}
            with self.subTest(detail=detail):
                delay = policy.delay(error, uncertain=True, retries=0)
                self.assertEqual(delay is not None, allowed)

    def test_all_still_requires_opt_in_for_unknown_delivery_and_excludes_local_failures(self):
        default = RetryPolicy(retry_uncertain=True)
        all_errors = RetryPolicy(mode="all", stop_keywords=["quota"])
        for status, code in (
            (400, "rate_limited"),
            (403, "auth_error"),
            (422, "invalid_request"),
            (500, "server_error"),
            (200, "content_filter"),
        ):
            kind = "content_filter" if code == "content_filter" else "cloud_error"
            error = {"kind": kind, "detail": {"status": status, "code": code}}
            with self.subTest(status=status):
                self.assertIsNone(default.delay(error, uncertain=True, retries=0))
                self.assertIsNotNone(all_errors.delay(error, uncertain=False, retries=0))
                self.assertIsNone(all_errors.delay(error, uncertain=True, retries=0))
                self.assertIsNone(RetryPolicy(mode="off").delay(error, uncertain=False, retries=0))
        all_errors.retry_uncertain = True
        for error in (
            {"kind": "cloud_error", "detail": {"code": "download_error", "status": 500}},
            {"kind": "bad_input"},
            {"kind": "guard"},
            {"kind": "executor_crash"},
            {"kind": "canceled"},
            {"kind": "cloud_image_invalid"},
        ):
            self.assertIsNone(all_errors.delay(error, uncertain=True, retries=0))

    def test_custom_keywords_alone_and_fractional_backoff(self):
        policy = RetryPolicy(
            mode="custom",
            retry_keywords=["  Try Again  ", "try again", "繁忙"],
            stop_keywords=["Quota", " quota "],
            backoff_multiplier=1.5,
            max_retries=3,
            jitter=0,
        )
        self.assertEqual(policy.retry_keywords, ["Try Again", "繁忙"])
        self.assertEqual(policy.stop_keywords, ["Quota"])
        self.assertIsNone(policy.keyword_match("an unrelated error"))
        self.assertIs(policy.keyword_match("繁忙 · please TRY AGAIN"), True)
        self.assertIs(policy.keyword_match("please TRY AGAIN once you have QUOTA"), False)
        error = {"kind": "cloud_error", "detail": {"keyword_retry": True}}
        delays = [policy.delay(error, uncertain=False, retries=i) for i in range(4)]
        self.assertEqual(delays, [1, 1.5, 2.25, None])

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
    def test_local_pause_limit_counts_failed_candidates_and_stays_frozen(self):
        settings = SET.AppSettings(retry_count=0, generation_failure_limit=2)
        self.store.put_doc(settings)
        panels = ["p02", "p03"]
        job = self.render.render(self.episode.id, panels, candidates=2)
        self.assertEqual(job["failure_limit"], 2)
        self.engine.set_window(job["id"], 1)
        settings.generation_failure_limit = 0
        self.store.put_doc(settings)
        with mock.patch.object(
            self.engine.executors["comfy.render"],
            "execute",
            side_effect=ExecError("rejected", sent=False),
        ):
            stopped = drain(self.engine, job["id"])
            self.assertEqual(stopped["state"], "paused")
            self.assertEqual(
                [i["state"] for i in stopped["items"]], ["failed", "failed", "pending", "pending"]
            )
            self.engine.cancel(job["id"])
            next_job = self.render.render(self.episode.id, panels, candidates=2)
            self.assertEqual(next_job["failure_limit"], 0)
            self.engine.set_window(next_job["id"], 1)
            finished = drain(self.engine, next_job["id"])
            self.assertEqual(finished["state"], "failed")
            self.assertEqual([i["state"] for i in finished["items"]], ["failed"] * 4)

    def test_channel_overrides_shared_rules_and_local_refinement_keeps_its_own_budget(self):
        settings = SET.AppSettings(
            retry_count=3,
            image_retry_policy=RetryPolicy(mode="all", max_retries=4),
            image_channels=[
                SET.ImageChannel(id="named"),
                SET.ImageChannel(id="quiet", retry_policy=RetryPolicy(mode="off")),
            ],
        )
        self.store.put_doc(settings)
        specs = [ItemSpec({"request": {"channel_id": name}}) for name in ("", "named", "quiet")]
        specs.append(ItemSpec({"mode": "refine"}))
        self.assertEqual(
            self.render.generation_limits(specs), {"max_retries": 3, "failure_limit": 3}
        )
        self.assertEqual([s.retry_policy.limit for s in specs[:3]], [4, 4, 0])
        self.assertIsNone(specs[-1].retry_policy)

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


class RetrySettingsApiTests(ApiCase):
    def test_generation_failure_limit_is_strict_and_compares_the_saved_value(self):
        key = "generation_failure_limit"
        self.assertEqual(self.ok(self.client.get("/api/settings"))[key], 3)
        for value in (-1, 101, 1.5, False, "2", None):
            with self.subTest(value=value):
                self.assertEqual(
                    self.client.patch("/api/settings", json={key: value}).status_code, 400
                )
        update = {key: 100, "expected": {key: 3}}
        self.assertEqual(self.ok(self.client.patch("/api/settings", json=update))[key], 100)
        self.assertEqual(self.client.patch("/api/settings", json=update).status_code, 409)
        self.assertEqual(self.ok(self.client.patch("/api/settings", json={key: 0}))[key], 0)

    def test_external_render_uses_frozen_keywords_with_one_post_per_attempt(self):
        series = self.ctx.store.create_series(Series(title="Cloud retry test"))
        episode = self.ctx.store.create_episode(
            Episode(
                series_id=series.id,
                title="Rain",
                order=0,
                panels=[Panel(order=0, description="A quiet shower")],
            )
        )
        profile = self.ctx.render.profile(None).model_copy(
            update={"id": "cloud-retry", "cloud_shape": True, "cloud_refine": False}
        )
        self.ctx.store.put_doc(profile)
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "offline", "scopes": ["render"]}),
            201,
        )["token"]
        policy = RetryPolicy(
            mode="custom",
            codes=["429"],
            retry_keywords=["请稍后"],
            stop_keywords=["余额不足"],
            initial_delay_ms=100,
            jitter=0,
        )
        patch = {
            "image_retry_policy": policy.model_dump(),
            "expected": {"image_retry_policy": None},
            "image_channels": [{"id": "provider"}],
            "image_channel": "provider",
            "retry_count": 0,
            "generation_failure_limit": 1,
        }
        self.ok(self.client.patch("/api/settings", json=patch))
        self.assertEqual(self.client.patch("/api/settings", json=patch).status_code, 409)
        saved = self.ok(self.client.get("/api/settings"))
        self.assertEqual(saved["image_retry_policy"], policy.model_dump())
        rec = HttpRecorder(
            httpx.Response(400, json={"error": {"message": "private" * 80 + "请稍后"}}),
            httpx.Response(429, json={"error": {"message": "余额不足，请稍后"}}),
        )
        client = OpenAIImages(SET.ImageChannel(id="provider"), rec.transport())
        self.ctx.engine.executors["cloud.render"].backend = lambda channel_id: client
        job = self.ok(
            self.client.post(
                f"/api/v2/episodes/{episode.id}/render",
                headers={"Authorization": f"Bearer {token}"},
                json={"candidates": 1, "profile_id": profile.id},
            )
        )
        self.assertEqual(job["max_retries"], 0)
        self.assertEqual(job["failure_limit"], 1)
        self.assertEqual(job["items"][0]["input"]["retry_policy"], policy.model_dump())
        self.ok(
            self.client.patch(
                "/api/settings", json={"image_retry_policy": None, "generation_failure_limit": 0}
            )
        )
        done = drain(self.ctx.engine, job["id"])
        self.assertEqual(done["failure_limit"], 1)
        item = done["items"][0]
        self.assertEqual([req.method for req in rec.requests], ["POST", "POST"])
        self.assertEqual((item["state"], item["attempts"], item["auto_retries"]), ("failed", 2, 1))
        self.assertIs(item["error"]["detail"]["keyword_retry"], False)
        self.assertEqual(item["error"]["detail"]["status"], 429)
        self.assertNotIn("private", str(done))
        self.assertNotIn("private", str(self.ctx.engine.events(job["id"])))
