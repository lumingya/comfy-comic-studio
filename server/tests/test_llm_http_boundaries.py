"""Exercise generation redirects with real loopback HTTP, without real credentials."""

import http.client
import io
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from mio_server.llm import Client, LLMError


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.received.append((self.command, bool(self.headers.get("Authorization"))))
        self.send_response(self.server.status)
        self.send_header("Location", self.server.destination)
        self.send_header("Content-Length", "100" if self.server.truncated else "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def do_GET(self):
        self.server.received.append((self.command, bool(self.headers.get("Authorization"))))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")


class LlmHttpBoundaryTests(unittest.TestCase):
    def server(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.received = []
        server.truncated = False
        server.status = 302
        server.destination = "/target"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def test_generation_post_never_follows_redirects_or_forwards_authorization(self):
        source, target = self.server(), self.server()
        client = Client(f"http://127.0.0.1:{source.server_port}", api_key="synthetic-fixture")
        for status in (301, 302, 303, 307, 308):
            for destination in (
                f"http://127.0.0.1:{target.server_port}/target",
                "/target",
                "http://unused.invalid:invalid/target",
                "http://[broken/target",
            ):
                with self.subTest(status=status, destination=destination):
                    source.status, source.destination = status, destination
                    source.received.clear()
                    target.received.clear()
                    with self.assertRaises(LLMError) as caught:
                        client._post("/chat/completions", {}, 2)
                    self.assertEqual(caught.exception.status, status)
                    self.assertFalse(caught.exception.retryable)
                    self.assertEqual(source.received, [("POST", True)])
                    self.assertEqual(target.received, [])

    def test_truncated_http_error_body_is_a_retryable_sent_failure(self):
        source = self.server()
        source.status, source.truncated = 502, True
        client = Client(f"http://127.0.0.1:{source.server_port}")
        with self.assertRaises(LLMError) as caught:
            client._post("/chat/completions", {}, 2)
        self.assertTrue(caught.exception.retryable)
        self.assertIs(caught.exception.sent, True)
        self.assertEqual(len(source.received), 1)

    def test_error_body_is_closed_even_when_reading_or_closing_fails(self):
        for failure in ("read", "close"):
            with self.subTest(failure=failure):

                class Body(io.BytesIO):
                    def read(self, *args):
                        if failure == "read":
                            raise http.client.IncompleteRead(b"", 2)
                        return super().read(*args)

                    def close(self):
                        super().close()
                        if failure == "close":
                            raise http.client.HTTPException("synthetic close failure")

                body = Body(b"{}")
                error = urllib.error.HTTPError("http://unused/", 502, "Bad Gateway", {}, body)
                client = Client()
                with patch.object(client._opener, "open", side_effect=error):
                    with self.assertRaises(LLMError) as caught:
                        client._post("/chat/completions", {}, 2)
                self.assertTrue(body.closed)
                self.assertTrue(caught.exception.retryable)
                self.assertIs(caught.exception.sent, True)

    def test_open_time_transport_error_is_redacted_and_normalized(self):
        secret = "synthetic-open-credential"
        client = Client(api_key=secret)
        with patch.object(client._opener, "open", side_effect=urllib.error.URLError(secret)):
            with self.assertRaises(LLMError) as caught:
                client._post("/chat/completions", {}, 2)
        self.assertNotIn(secret, str(caught.exception))
        self.assertTrue(caught.exception.sent)
