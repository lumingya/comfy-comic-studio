"""Exercise cloud error classification through the real client and executor boundary."""

import http.client
import io
import json
import unittest
import urllib.error
from datetime import UTC, datetime
from unittest import mock

import httpx

from mio_server import llm as L
from mio_server.cloud_errors import provider_error
from mio_server.jobs import ExecError
from mio_server.pipeline.cloud_jobs import CloudExecutor
from mio_server.pipeline.providers import OpenAIImages
from mio_server.retry_policy import RetryPolicy

from .test_providers import Recorder, channel, png


class CloudErrorTests(unittest.TestCase):
    def execute(self, client, policy=None):
        assets = mock.Mock()
        assets.read.return_value = png()
        executor = CloudExecutor(assets, lambda: client, mock.Mock())
        ctx = mock.Mock()
        ctx.cancelled.return_value = False
        ctx.input = {"mode": "edit", "image": "one", "instruction": "blue sky"}
        if policy:
            ctx.input["retry_policy"] = policy
        with self.assertRaises(ExecError) as caught:
            executor.execute(ctx)
        ctx.mark_sent.assert_called_once()
        ctx.publish_result.assert_not_called()
        return caught.exception

    def chat(self, body, *, status=200, headers=None, policy=None):
        client = L.Client(pace=0, api_key="synthetic-secret")
        if isinstance(body, Exception):
            client._opener.open = mock.Mock(side_effect=body)
        else:
            stream = io.BytesIO(body if isinstance(body, bytes) else json.dumps(body).encode())
            if status == 200:
                client._opener.open = mock.Mock(return_value=stream)
            else:
                error = urllib.error.HTTPError("http://fixture", status, "", headers, stream)
                client._opener.open = mock.Mock(side_effect=error)
        error = self.execute(client, policy)
        client._opener.open.assert_called_once()
        return error

    def test_keyword_matching_uses_only_the_message_and_never_stores_upstream_text(self):
        policy = {"mode": "custom", "retry_keywords": ["忙碌"], "stop_keywords": ["欠费"]}
        for status, body, matched in (
            (400, {"error": {"message": "忙碌，private", "prompt": "欠费"}}, True),
            (400, {"error": {"message": "private", "prompt": "忙碌"}}, None),
            (400, {"error": {"message": "忙碌，但欠费 private"}}, False),
            (400, {"detail": "忙碌 private"}, True),
            (200, {"error": {"message": "忙碌 private"}}, True),
            (200, {"choices": [{"message": {"content": "忙碌 private"}}]}, True),
            (200, {"choices": [{"message": {"refusal": "忙碌 private"}}]}, True),
        ):
            with self.subTest(status=status, body=body):
                error = self.chat(body, status=status, policy=policy)
                self.assertIs(error.detail.get("keyword_retry"), matched)
                self.assertNotIn("private", str(error))
                self.assertNotIn("private", str(error.detail))

    def test_chat_empty_invalid_truncated_and_refused_replies_are_distinguishable(self):
        for body, expected in (
            (b"", "empty_response"),
            (b"not json", "invalid_response"),
            ([], "invalid_response"),
            ({"choices": []}, "empty_response"),
            ({"choices": [{"message": {"content": "  "}}]}, "empty_response"),
            ({"choices": [{"message": {"content": "Only text."}}]}, "invalid_response"),
            ({"choices": [{"message": {}, "finish_reason": "length"}]}, "stream_ended"),
            ({"choices": [{"message": {}, "finish_reason": "content_filter"}]}, "content_filter"),
            ({"choices": [{"message": {"refusal": "Private prompt"}}]}, "content_filter"),
            (
                {"choices": [{"message": {"content": "抱歉，我无法生成这张图片。"}}]},
                "content_filter",
            ),
            ({"error": {"code": "insufficient_quota"}}, "quota_exhausted"),
            ({"error": {"type": "authentication_error"}}, "auth_error"),
            ({"error": {"code": "invalid_tool_arguments"}}, "invalid_tool_arguments"),
        ):
            with self.subTest(expected=expected, body=body):
                error = self.chat(body)
                self.assertEqual(error.detail["code"], expected)
                self.assertEqual(error.detail["status"], 200)
                self.assertIs(
                    error.sent, expected not in {"auth_error", "content_filter", "quota_exhausted"}
                )
                if expected == "content_filter":
                    self.assertEqual(error.kind, "content_filter")
                    self.assertIn("修改提示词", str(error))
                    self.assertNotIn("Private prompt", str(error))

    def test_chat_accepts_image_parts_without_resending_a_successful_request(self):
        url = L.image_part(png())["image_url"]["url"]
        content = [
            {"type": "text", "text": "Done"},
            {"type": "image_url", "image_url": {"url": url}},
            {"type": "image_url", "image_url": url},
        ]
        body = {"choices": [{"message": {"content": content}}]}
        client = L.Client(pace=0)
        client._opener.open = mock.Mock(return_value=io.BytesIO(json.dumps(body).encode()))
        messages = [{"role": "user", "content": "blue sky"}]
        reply = client.chat(messages, models=["image"], need_image=True, retries=2)
        client._opener.open.assert_called_once()
        self.assertEqual(reply.images, [url])
        self.assertEqual(reply.text, "Done")

    def test_status_and_provider_specific_code_are_retained_separately(self):
        for status, body, code, sent in (
            (400, {"error": {"message": "Bad input"}}, "invalid_request", False),
            (401, {"detail": "Invalid API key"}, "auth_error", False),
            (403, {"detail": "触发cloudflare风控机制，请修改提示词"}, "content_filter", False),
            (408, {}, "timeout", True),
            (429, {"error": {"code": "insufficient_quota"}}, "quota_exhausted", False),
            (429, {"error": {"code": "rate_limit_exceeded"}}, "rate_limited", False),
            (503, {"error": {"code": "Resource.Busy-2"}}, "server_error", True),
            (503, {"error": {"code": "_BUSY"}}, "server_error", True),
        ):
            with self.subTest(status=status, code=code):
                error = self.chat(body, status=status, headers={"Retry-After": "10"})
                self.assertEqual(error.detail["code"], code)
                self.assertEqual(error.detail["status"], status)
                self.assertEqual(error.detail["retry_after_seconds"], 10)
                self.assertIs(error.sent, sent)
                if status == 503:
                    self.assertEqual(error.detail["provider_code"], body["error"]["code"])

    @mock.patch("mio_server.cloud_errors.datetime")
    def test_chat_retry_after_date_rounds_up_and_overrides_local_delay_cap(self, clock):
        clock.now.return_value = datetime(2026, 1, 1, microsecond=541000, tzinfo=UTC)
        policy = RetryPolicy(initial_delay_ms=100, max_delay_ms=100, max_retries=1, jitter=0)
        error = self.chat(
            {"error": {"code": "rate_limit_exceeded"}},
            status=429,
            headers={"Retry-After": "Thu, 01 Jan 2026 00:00:05 GMT"},
        )
        clock.now.assert_called_once_with(UTC)
        self.assertEqual(error.detail["retry_after_seconds"], 5)
        failure = {"kind": error.kind, "detail": error.detail}
        self.assertEqual(policy.delay(failure, uncertain=False, retries=0), 5)

    @mock.patch("mio_server.cloud_errors.datetime")
    def test_retry_after_bounds_and_invalid_headers(self, clock):
        clock.now.return_value = datetime(2026, 1, 1, tzinfo=UTC)
        for value, expected in (
            (" 00001\t", 1),
            ("86400", 86400),
            ("Fri, 02 Jan 2026 00:00:00 GMT", 86400),
            ("Fri, 02 Jan 2026 00:00:01 GMT", None),
            ("Thu, 01 Jan 2026 00:00:00 GMT", None),
            ("Wed, 31 Dec 2025 23:59:59 GMT", None),
            ("Thu, 01 Jan 2026 00:00:05", None),
            ("Thu, 01 Jan 2026 00:00:05 PST", None),
            ("Thu, 01 Jan 2026 00:00:99 GMT", None),
            ("Bad, 01 Jan 2026 00:00:05 GMT", None),
            ("Fri, 31 Dec 9999 23:59:59 GMT", None),
            ("0", None),
            ("86401", None),
            ("1.5", None),
            ("9" * 5000, None),
            (None, None),
        ):
            with self.subTest(value=value):
                detail, _ = provider_error(429, headers={"Retry-After": value})
                if expected is None:
                    self.assertNotIn("retry_after_seconds", detail)
                else:
                    self.assertEqual(detail["retry_after_seconds"], expected)

    def test_never_persist_opaque_diagnostics_or_treat_free_text_as_a_custom_code(self):
        for code in ("synthetic-secret", "a" * 65, "invalid code", {"key": "private"}, None):
            with self.subTest(code=code):
                body = {"error": {"code": code, "message": "private description " * 30}}
                error = self.chat(body, status=400)
                self.assertNotIn("provider_code", error.detail)
                self.assertNotIn("synthetic-secret", str(error))
                self.assertNotIn("private", str(error))

    def test_transport_classification_does_not_guess_delivery_from_error_text(self):
        for cause, code, sent in (
            (ConnectionRefusedError(), "network_error", False),
            (TimeoutError(), "timeout", True),
            (http.client.IncompleteRead(b"partial"), "stream_ended", True),
            (ConnectionResetError("connection refused"), "network_error", True),
        ):
            with self.subTest(code=code):
                error = self.chat(urllib.error.URLError(cause))
                self.assertEqual(error.detail, {"code": code})
                self.assertIs(error.sent, sent)

    def test_generated_image_download_is_not_a_new_generation_failure(self):
        client = L.Client(pace=0)
        client._post = mock.Mock(
            return_value={"choices": [{"message": {"content": "![one](https://cdn.test/a)"}}]}
        )
        client.download = mock.Mock(side_effect=L.LLMError("failed", 503, sent=True))
        error = self.execute(client)
        self.assertEqual(error.detail, {"code": "download_error", "status": 503})
        self.assertTrue(error.sent)
        client._post.assert_called_once()
        rec = Recorder(
            httpx.Response(200, json={"data": [{"url": "https://cdn.test/a"}]}),
            httpx.Response(429, json={"error": {"code": "rate_limit_exceeded"}}),
        )
        error = self.execute(OpenAIImages(channel(), rec.transport()))
        self.assertEqual(error.detail, {"code": "download_error", "status": 429})
        self.assertEqual(error.kind, "cloud_error")
        self.assertTrue(error.sent)
        self.assertEqual([req.method for req in rec.requests], ["POST", "GET"])

    def test_images_api_uses_the_same_error_categories(self):
        empty = Recorder(httpx.Response(200, json={"data": []}))
        error = self.execute(OpenAIImages(channel(), empty.transport()))
        self.assertEqual(error.detail, {"code": "empty_response", "status": 200})
        self.assertTrue(error.sent)
        rec = Recorder(
            httpx.Response(
                429,
                json={"error": {"code": "insufficient_quota"}},
                headers={"Retry-After": "60"},
            )
        )
        error = self.execute(OpenAIImages(channel(), rec.transport()))
        self.assertEqual(
            error.detail,
            {
                "code": "quota_exhausted",
                "provider_code": "insufficient_quota",
                "status": 429,
                "retry_after_seconds": 60,
            },
        )
        self.assertEqual(len(rec.requests), 1)
