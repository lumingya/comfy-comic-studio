"""Exercise SDK redirects over real loopback HTTP, without external services."""

from __future__ import annotations

import io
import socket
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from .test_client_runtime import load_client


@contextmanager
def endpoint(respond):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            respond(self)

        do_POST = do_GET

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01))
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def json_response(request):
    request.send_response(200)
    request.send_header("Content-Type", "application/json")
    request.send_header("Content-Length", "2")
    request.end_headers()
    request.wfile.write(b"[]")


class SdkRedirectTests(unittest.TestCase):
    def test_encoded_authorities_follow_http_connection_host_and_port_parsing(self):
        sdk = load_client()
        for source, target, allowed, initial in (
            ("http://[::1:8788]", "http://%3A%3A1%3A8788/next", False, ("::1:8788", 80)),
            ("http://[::1]", "http://%3A%3A0%3A1/next", False, ("::1", 80)),
            (
                "http://mio.invalid:8788",
                "http://mio.invalid%3A8788/next",
                True,
                ("mio.invalid", 8788),
            ),
            (
                "http://[::1]:8788",
                "http://%5B%3A%3A1%5D%3A8788/next",
                True,
                ("::1", 8788),
            ),
        ):
            with self.subTest(source=source, target=target):
                connections, streams = [], []

                class MemorySocket:
                    def __init__(self, response):
                        self.response = io.BytesIO(response)

                    def sendall(self, data):
                        pass

                    def makefile(self, *_args, **_kwargs):
                        return self.response

                    def setsockopt(self, *_args):
                        pass

                    def close(self):
                        pass

                def connect(address, *_args, **_kwargs):
                    connections.append(address)
                    wire = (
                        f"HTTP/1.1 302 Found\r\nLocation: {target}\r\nContent-Length: 0\r\n\r\n".encode()
                        if len(connections) == 1
                        else b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        b"Content-Length: 2\r\n\r\n[]"
                    )
                    sock = MemorySocket(wire)
                    streams.append(sock.response)
                    return sock

                opener = urllib.request.build_opener(
                    urllib.request.ProxyHandler({}), sdk._SameOriginRedirect()
                )
                with (
                    mock.patch.object(socket, "create_connection", side_effect=connect),
                    mock.patch.object(sdk, "_opener", opener),
                ):
                    client = sdk.MioClient(source, token="synthetic-audit-only")
                    if allowed:
                        self.assertEqual(client.list_series(), [])
                    else:
                        with self.assertRaises(sdk.MioError):
                            client.list_series()
                self.assertEqual(connections, [initial] * (2 if allowed else 1))
                self.assertTrue(all(stream.closed for stream in streams))

    def test_percent_encoded_idna_location_uses_actual_transport_origin(self):
        sdk = load_client()
        received = []
        resolve = socket.getaddrinfo

        def loopback_only(host, *args, **kwargs):
            self.assertEqual(host.encode("idna").decode("ascii"), "xn--tst-qla.invalid")
            return resolve("127.0.0.1", *args, **kwargs)

        def respond(request):
            received.append(request.headers.get("Authorization"))
            if request.path == "/api/v2/series":
                request.send_response(302)
                request.send_header(
                    "Location", f"http://t%C3%A4st.invalid:{request.server.server_port}/next"
                )
                request.send_header("Content-Length", "0")
                request.end_headers()
            else:
                json_response(request)

        with endpoint(respond) as address:
            port = urllib.parse.urlsplit(address).port
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler({}), sdk._SameOriginRedirect()
            )
            with (
                mock.patch.object(socket, "getaddrinfo", side_effect=loopback_only),
                mock.patch.object(sdk, "_opener", opener),
            ):
                client = sdk.MioClient(
                    f"http://xn--tst-qla.invalid:{port}", token="synthetic-audit-only"
                )
                self.assertEqual(client.list_series(), [])
        self.assertEqual(received, ["Bearer synthetic-audit-only"] * 2)

    def test_explicit_zero_port_is_a_different_origin(self):
        sdk = load_client()
        for scheme in ("http", "https"):
            with self.subTest(scheme=scheme):
                request = urllib.request.Request(f"{scheme}://mio.invalid/api/v2/series")
                with self.assertRaises(urllib.error.HTTPError):
                    sdk._SameOriginRedirect().redirect_request(
                        request, None, 302, "Found", {}, f"{scheme}://mio.invalid:0/target"
                    )

    def test_equivalent_host_spellings_keep_same_origin_redirects(self):
        sdk = load_client()
        for origin, target in (
            ("http://täst.invalid", "http://xn--tst-qla.invalid"),
            ("http://[::1]:8788", "http://[0:0:0:0:0:0:0:1]:8788"),
            ("http://MIO.invalid", "http://mio.invalid:80"),
        ):
            with self.subTest(origin=origin):
                request = urllib.request.Request(origin + "/api/v2/series")
                redirected = sdk._SameOriginRedirect().redirect_request(
                    request, None, 302, "Found", {}, target + "/next"
                )
                self.assertEqual(redirected.full_url, target + "/next")

    def test_invalid_redirect_ports_are_structured_failures(self):
        sdk = load_client()
        for port in ("bad", "65536", "80]", "[80"):
            with self.subTest(port=port):

                def redirect(request):
                    request.send_response(302)
                    request.send_header("Location", f"http://127.0.0.1:{port}/next")
                    request.send_header("Content-Length", "0")
                    request.end_headers()

                with endpoint(redirect) as origin:
                    with self.assertRaises(sdk.MioError):
                        sdk.MioClient(origin).list_series()

    def test_cross_origin_redirect_never_reaches_other_server(self):
        sdk = load_client()
        received = []

        def destination(request):
            received.append(request.headers.get("Authorization"))
            json_response(request)

        with endpoint(destination) as other:
            for status in (301, 302, 303, 307, 308):
                for method in ("GET", "POST"):
                    with self.subTest(status=status, method=method):
                        received.clear()

                        def redirect(request):
                            request.send_response(status)
                            request.send_header("Location", other + "/capture")
                            request.send_header("Content-Length", "0")
                            request.end_headers()

                        with endpoint(redirect) as origin:
                            client = sdk.MioClient(origin, token="synthetic-audit-only")
                            with self.assertRaises(sdk.MioError):
                                client._request(
                                    method, "/series", json={} if method == "POST" else None
                                )
                        self.assertEqual(len(received), 0, "cross-origin request was sent")

    def test_same_origin_redirect_keeps_authentication(self):
        sdk = load_client()
        received = []

        def respond(request):
            received.append(request.headers.get("Authorization"))
            if request.path == "/api/v2/series":
                request.send_response(302)
                request.send_header("Location", "/api/v2/redirected")
                request.send_header("Content-Length", "0")
                request.end_headers()
            else:
                json_response(request)

        with endpoint(respond) as origin:
            self.assertEqual(sdk.MioClient(origin, token="synthetic-audit-only").list_series(), [])
        self.assertEqual(received, ["Bearer synthetic-audit-only"] * 2)
