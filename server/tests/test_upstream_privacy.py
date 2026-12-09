"""Provider output must not disclose configured credentials or read local files."""

import io
import json
import socket
import tempfile
import threading
import unittest
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx
from PIL import Image

from mio_server import llm as L
from mio_server import settings as S
from mio_server.jobs import ItemSpec, JobEngine
from mio_server.pipeline.cloud_jobs import CloudExecutor
from mio_server.pipeline.providers import ImageChannel, OpenAIImages, build

from .api_harness import ApiCase


class UpstreamPrivacyTests(ApiCase):
    def test_structured_json_error_cannot_expose_a_quoted_key(self):
        secret = "synthetic'and\"credential\\fixture"
        client = S.ConfiguredClient(S.LLMSettings(api_key=secret, text_models=["fixture"]))
        client.retries = 0
        client._post = lambda *args: {"error": {"message": secret}}
        self.ctx.llm_factory = lambda: client
        series = self.ok(self.client.post("/api/series", json={"title": "Fixture"}), 201)
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "fixture", "scopes": ["render"]}), 201
        )["token"]
        response = self.client.post(
            f"/api/v2/series/{series['id']}/episodes/generate",
            headers={"Authorization": "Bearer " + token},
            json={"sentence": "A quiet park"},
        )
        self.assertEqual(response.status_code, 502)
        self.assertIn("<redacted>", response.json()["detail"])
        self.assertNotIn("credential", response.json()["detail"])

    def test_render_scope_cannot_read_configured_key_in_upstream_error(self):
        secret = "synthetic-upstream-error-fixture"
        client = S.ConfiguredClient(S.LLMSettings(api_key=secret, text_models=["fixture"]))
        client.retries = 0

        def reject(request, **kwargs):
            self.assertEqual(request.get_header("Authorization"), "Bearer " + secret)
            # Put a key across the old 300-character truncation boundary as well.
            body = ("invalid key: " + secret + "; " + "x" * 270 + secret).encode()
            raise urllib.error.HTTPError(
                request.full_url, 401, "Unauthorized", {}, io.BytesIO(body)
            )

        client._opener = SimpleNamespace(open=reject)
        self.ctx.llm_factory = lambda: client
        series = self.ok(self.client.post("/api/series", json={"title": "Fixture"}), 201)
        token = self.ok(
            self.client.post("/api/tokens", json={"name": "fixture", "scopes": ["render"]}), 201
        )["token"]
        headers = {"Authorization": "Bearer " + token}
        self.assertEqual(self.client.get("/api/v2/settings", headers=headers).status_code, 403)
        response = self.client.post(
            f"/api/v2/series/{series['id']}/episodes/generate",
            headers=headers,
            json={"sentence": "A quiet park"},
        )
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["kind"], "upstream")
        self.assertNotIn(secret, response.text)
        self.assertIn("HTTP 401", response.text)
        self.assertNotIn(secret[:10], response.text)


class ImageOutputPrivacyTests(unittest.TestCase):
    def test_chat_image_uses_the_same_nested_option_redaction(self):
        secret = "synthetic-extra-password-fixture"
        client = build(
            ImageChannel(
                id="fixture", kind="chat_image", model="fixture", extra_options={"password": secret}
            ),
            lambda: L.Client(retries=0),
        )
        client._post = lambda *args: {"error": {"message": secret}}
        with self.assertRaises(L.LLMError) as caught:
            client.generate_image("fixture", models=["fixture"], retries=0)
        self.assertNotIn(secret, str(caught.exception))
        self.assertIn("<redacted>", str(caught.exception))

    def test_repeated_redaction_preserves_authoritative_status_for_chat_and_cdn(self):
        chat = L.Client(api_key="1", retries=0)
        chat._post = mock.Mock(side_effect=L.LLMError("HTTP 401: key=1", 401))
        with self.assertRaises(L.LLMError) as caught:
            chat.generate_image("fixture", models=["fixture"], retries=0)
        self.assertIn("HTTP 401", str(caught.exception))
        self.assertIn("key=<redacted>", str(caught.exception))

        def respond(request):
            if request.method == "POST":
                return httpx.Response(200, json={"data": [{"url": "https://cdn.invalid/image"}]})
            return httpx.Response(401, text="password=1")

        images = OpenAIImages(
            ImageChannel(id="fixture", extra_options={"password": 1}), httpx.MockTransport(respond)
        )
        with self.assertRaises(L.LLMError) as caught:
            images.generate_image("fixture", retries=0)
        self.assertIn("HTTP 401", str(caught.exception))
        self.assertIn("password=<redacted>", str(caught.exception))

    def test_chat_image_cdn_http_error_preserves_status_after_redaction(self):
        secret = "1"
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                calls.append("POST")
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                body = json.dumps(
                    {
                        "choices": [
                            {
                                "message": {
                                    "content": "![image](http://127.0.0.1:%d/cdn)"
                                    % self.server.server_port
                                }
                            }
                        ]
                    }
                ).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                calls.append("GET")
                self.send_error(401, "password=1")

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        client = L.Client(
            base_url=f"http://127.0.0.1:{server.server_port}/v1", api_key=secret, retries=0
        )
        channel = ImageChannel(
            id="fixture", kind="chat_image", model="fixture", extra_options={"password": secret}
        )
        client._image_channel = channel
        client._post = L.Client._post.__get__(client, L.Client)
        with mock.patch.object(L.time, "sleep"):
            with self.assertRaises(L.LLMError) as caught:
                client.generate_image("fixture", models=["fixture"], retries=0)
        self.assertEqual(caught.exception.status, 401)
        self.assertIn("HTTP 401", str(caught.exception))
        self.assertNotIn(secret, str(caught.exception).replace("401", ""))
        self.assertEqual(calls, ["POST", "GET", "GET", "GET", "GET"])

    def test_failed_download_closes_each_http_error_response(self):
        bodies, errors = [], []

        def reject(*args, **kwargs):
            body = io.BytesIO(b"fixture failure")
            bodies.append(body)
            error = urllib.error.HTTPError("http://fixture.invalid/image", 500, "fixture", {}, body)
            errors.append(error)
            raise error

        with mock.patch.object(urllib.request.OpenerDirector, "open", side_effect=reject):
            with mock.patch.object(L.time, "sleep"):
                with self.assertRaises(L.LLMError) as caught:
                    L.Client.download("http://fixture.invalid/image")
        self.assertEqual(len(bodies), 4)
        self.assertTrue(all(body.closed for body in bodies))
        self.assertEqual(caught.exception.status, 500)
        self.assertIn("HTTP 500", str(caught.exception))

    def test_short_numeric_secret_does_not_destroy_http_status_diagnostic(self):
        client = OpenAIImages(
            ImageChannel(id="fixture", extra_options={"password": 1}),
            httpx.MockTransport(lambda request: httpx.Response(401, text="password=1")),
        )
        with self.assertRaises(L.LLMError) as caught:
            client.generate_image("fixture", retries=0)
        self.assertEqual(caught.exception.status, 401)
        self.assertIn("HTTP 401", str(caught.exception))
        self.assertIn("password=<redacted>", str(caught.exception))

    def test_unicode_json_escaped_secret_is_redacted(self):
        secret = '合成"credential\\fixture'
        for ascii_only in (False, True):
            text = json.dumps({"error": secret}, ensure_ascii=ascii_only)
            self.assertIn("<redacted>", L.redact_error(text, [secret]))
            self.assertNotIn("credential", L.redact_error(text, [secret]))

    def test_image_http_redirect_cannot_dispatch_an_ftp_reader(self):
        class Redirect(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "ftp://fixture.invalid/image.png")
                self.send_header("Content-Length", "0")
                self.end_headers()

        server = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with mock.patch.object(
            urllib.request.FTPHandler, "ftp_open", side_effect=AssertionError("FTP reader reached")
        ) as reader:
            with self.assertRaises(L.LLMError) as caught:
                L.Client.download(f"http://127.0.0.1:{server.server_port}/image")
            self.assertIs(caught.exception.sent, True)
            reader.assert_not_called()

    def test_download_failure_never_falls_back_to_another_generation_model(self):
        client = L.Client(retries=0)
        calls = []
        client._post = lambda *args: (
            calls.append("POST")
            or {"choices": [{"message": {"content": "![image](https://cdn.invalid/fixture.png)"}}]}
        )
        client.download = mock.Mock(side_effect=L.LLMError("CDN failed", sent=True))
        with self.assertRaises(L.LLMError) as caught:
            client.generate_image("fixture", models=["first", "second"], retries=0)
        self.assertIs(caught.exception.sent, True)
        self.assertEqual(calls, ["POST"])
        client.download.assert_called_once()

    def test_numeric_secret_options_are_hidden_in_persisted_errors(self):
        secret = 918273645
        for mode in ("http", "format", "transport"):
            with self.subTest(mode=mode):

                def reject(request):
                    text = "credential=" + str(secret)
                    if mode == "transport":
                        raise httpx.ReadError(text, request=request)
                    return httpx.Response(401 if mode == "http" else 200, text=text)

                client = OpenAIImages(
                    ImageChannel(id="fixture", extra_options={"password": {"nested": [secret]}}),
                    httpx.MockTransport(reject),
                )
                assets = mock.Mock()
                image = io.BytesIO()
                Image.new("RGB", (2, 2), "red").save(image, "PNG")
                assets.read.return_value = image.getvalue()
                engine = JobEngine(autostart=False)
                self.addCleanup(engine.close)
                engine.register("cloud.render", CloudExecutor(assets, lambda: client, mock.Mock()))
                job = engine.submit(
                    "cloud.render",
                    [ItemSpec({"mode": "edit", "image": "fixture", "instruction": "blue"})],
                )
                engine.tick()
                item = engine.wait(job["id"], timeout=3)["items"][0]
                self.assertEqual(item["error"]["kind"], "cloud_error")
                self.assertNotIn(str(secret), str(item["error"]))
                self.assertNotIn(str(secret), str(engine.events(job["id"])))

    def test_transport_errors_are_sanitized_without_claiming_unsent_or_retrying(self):
        secret = "synthetic-channel-transport-credential"
        for error in (httpx.ReadError, httpx.WriteError, httpx.RemoteProtocolError):
            with self.subTest(error=error.__name__):
                requests = []

                def reject(request):
                    requests.append(request)
                    raise error("upstream echoed " + secret, request=request)

                client = OpenAIImages(
                    ImageChannel(id="fixture", api_key=secret), httpx.MockTransport(reject)
                )
                with self.assertRaises(L.LLMError) as caught:
                    client.generate_image("fixture", retries=3)
                self.assertNotIn(secret, str(caught.exception))
                self.assertIsNone(caught.exception.sent)
                self.assertFalse(caught.exception.retryable)
                self.assertEqual(len(requests), 1)

    def test_real_protocol_error_does_not_persist_an_echoed_key(self):
        secret = "synthetic-loopback-transport-credential"
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(3)

            def serve():
                connection, _ = listener.accept()
                with connection:
                    connection.settimeout(3)
                    data = b""
                    while b"\r\n\r\n" not in data:
                        chunk = connection.recv(65536)
                        if not chunk:
                            raise AssertionError("request headers incomplete")
                        data += chunk
                    headers, body = data.split(b"\r\n\r\n", 1)
                    length = next(
                        int(line.split(b":", 1)[1])
                        for line in headers.split(b"\r\n")
                        if line.lower().startswith(b"content-length:")
                    )
                    while len(body) < length:
                        chunk = connection.recv(65536)
                        if not chunk:
                            raise AssertionError("request body incomplete")
                        body += chunk
                    connection.sendall(secret.encode() + b"\r\n\r\n")

            with ThreadPoolExecutor(max_workers=1) as workers:
                served = workers.submit(serve)
                client = OpenAIImages(
                    ImageChannel(
                        id="fixture",
                        api_key=secret,
                        base_url=f"http://127.0.0.1:{listener.getsockname()[1]}",
                    )
                )
                assets = mock.Mock()
                image = io.BytesIO()
                Image.new("RGB", (2, 2), "red").save(image, "PNG")
                assets.read.return_value = image.getvalue()
                engine = JobEngine(autostart=False)
                self.addCleanup(engine.close)
                engine.register("cloud.render", CloudExecutor(assets, lambda: client, mock.Mock()))
                job = engine.submit(
                    "cloud.render",
                    [ItemSpec({"mode": "edit", "image": "fixture", "instruction": "blue"})],
                )
                engine.tick()
                item = engine.wait(job["id"], timeout=5)["items"][0]
                self.assertEqual(item["state"], "uncertain")
                self.assertEqual(item["error"]["kind"], "cloud_error")
                self.assertNotIn(secret, str(item["error"]))
                self.assertNotIn(secret, str(engine.events(job["id"])))
                served.result(timeout=3)

    def test_remote_chat_image_cannot_read_a_local_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "private.png"
            Image.new("RGB", (2, 2), "red").save(source)
            client = L.Client(retries=0)
            client._post = lambda *args: {
                "choices": [{"message": {"content": f"![image]({source.as_uri()})"}}]
            }
            with self.assertRaises(L.LLMError) as caught:
                client.generate_image("fixture", models=["fixture"], retries=0)
            self.assertIs(caught.exception.sent, True)
            self.assertFalse(caught.exception.retryable)
            self.assertNotIn(str(source), str(caught.exception))

    def test_http_image_error_cannot_disclose_channel_key(self):
        secret = "synthetic-image-key-fixture"

        def reject(request):
            return httpx.Response(401, text="Incorrect API key: " + secret)

        client = OpenAIImages(
            ImageChannel(id="fixture", kind="openai", api_key=secret),
            httpx.MockTransport(reject),
        )
        with self.assertRaises(L.LLMError) as caught:
            client.generate_image("fixture", retries=0)
        self.assertEqual(caught.exception.status, 401)
        self.assertNotIn(secret, str(caught.exception))
        self.assertIn("401", str(caught.exception))

    def test_json_error_and_diagnostic_clipping_never_retain_key_fragments(self):
        secret = "synthetic-long-credential-fixture"
        client = L.Client(api_key=secret, retries=0)
        client._post = lambda *args: {"error": "x" * 290 + secret}
        with self.assertRaises(L.LLMError) as caught:
            client.chat([], models=["fixture"])
        self.assertNotIn(secret[:10], str(caught.exception))

        def reject(request):
            return httpx.Response(401, text="x" * 290 + secret)

        images = OpenAIImages(
            ImageChannel(id="fixture", kind="openai", api_key=secret),
            httpx.MockTransport(reject),
        )
        with self.assertRaises(L.LLMError) as caught:
            images.generate_image("fixture", retries=0)
        self.assertNotIn(secret[:10], str(caught.exception))
