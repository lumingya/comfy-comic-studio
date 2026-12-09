"""Use real stdlib response parsing and HTTPX exception types at transport boundaries."""

from __future__ import annotations

import io
import unittest
import urllib.error
from http.client import HTTPResponse
from types import SimpleNamespace
from unittest.mock import Mock, patch

import httpx

from mio_server.api.library import instance_health
from mio_server.comfy.client import ComfyClient, ComfyError
from mio_server.llm import LLMError
from mio_server.pipeline.providers import ImageChannel, OpenAIImages


def truncated_response(status=200):
    stream = io.BytesIO(f"HTTP/1.1 {status} Test\r\nContent-Length: 100\r\n\r\n{{}}".encode())
    response = HTTPResponse(SimpleNamespace(makefile=lambda *_args: stream))
    response.begin()
    return response


class NetworkHttpBoundaryTests(unittest.TestCase):
    def test_truncated_success_is_a_structured_connection_failure(self):
        response = truncated_response()
        client = ComfyClient("http://unused.invalid")
        with patch.object(client._opener, "open", return_value=response):
            with self.assertRaises(ComfyError) as caught:
                client.system_stats()
        self.assertEqual(caught.exception.kind, "connection_lost")
        self.assertTrue(response.closed)

    def test_truncated_error_body_is_structured_and_closed(self):
        response = truncated_response(502)
        error = urllib.error.HTTPError("http://unused/", 502, "Bad Gateway", {}, response)
        client = ComfyClient("http://unused.invalid")
        with patch.object(client._opener, "open", side_effect=error):
            with self.assertRaises(ComfyError) as caught:
                client.system_stats()
        self.assertEqual(caught.exception.kind, "connection_lost")
        self.assertTrue(response.closed)

    def test_truncated_health_response_marks_instance_unhealthy(self):
        pool = Mock()
        client = ComfyClient("http://unused.invalid")
        ctx = SimpleNamespace(
            store=SimpleNamespace(get_doc=lambda *_args: SimpleNamespace(base_url="http://unused")),
            engine=SimpleNamespace(pool=pool),
            comfy_client_factory=lambda *_args: client,
        )
        with patch.object(client._opener, "open", return_value=truncated_response()):
            result = instance_health(ctx, "instance-a")
        self.assertFalse(result["ok"])
        self.assertIn("error", result["stats"])
        pool.mark_health.assert_called_once_with("instance-a", False)

    def test_connect_timeout_is_unsent_but_read_timeout_is_uncertain(self):
        for exception, sent in ((httpx.ConnectTimeout, False), (httpx.ReadTimeout, True)):
            with self.subTest(exception=exception.__name__):
                requests = []

                def fail(request):
                    requests.append(request)
                    raise exception("synthetic transport timeout", request=request)

                adapter = OpenAIImages(
                    ImageChannel(id="test", base_url="https://unused.invalid/v1"),
                    httpx.MockTransport(fail),
                )
                with self.assertRaises(LLMError) as caught:
                    adapter.generate_image("neutral fixture", retries=0)
                self.assertIs(caught.exception.sent, sent)
                self.assertEqual(len(requests), 1)

    def test_connect_timeout_during_paid_image_download_stays_sent(self):
        requests = []

        def respond(request):
            requests.append(request)
            if request.method == "POST":
                return httpx.Response(200, json={"data": [{"url": "https://cdn.invalid/a.png"}]})
            raise httpx.ConnectTimeout("synthetic download timeout", request=request)

        adapter = OpenAIImages(
            ImageChannel(id="test", base_url="https://unused.invalid/v1"),
            httpx.MockTransport(respond),
        )
        with self.assertRaises(LLMError) as caught:
            adapter.generate_image("neutral fixture", retries=3)
        self.assertIs(caught.exception.sent, True)
        self.assertFalse(caught.exception.retryable)
        self.assertEqual([request.method for request in requests], ["POST", "GET"])
