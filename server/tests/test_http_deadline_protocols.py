"""Connected HTTP/TLS protocol reads must stop their original worker and supervisor."""

import socketserver
import threading
import unittest
from unittest.mock import patch

from mio_server import http_operation as HTTP
from mio_server.comfy.client import ComfyClient, ComfyError
from mio_server.llm import Client, LLMError
from mio_server.pipeline.providers import ImageChannel, OpenAIImages

BUDGET = 0.5
EXIT_BOUND = BUDGET + 1.0
INTERVAL = 0.05


class _ProtocolHandler(socketserver.StreamRequestHandler):
    def handle(self):
        server = self.server
        with server.state_lock:
            server.connections += 1
        self.request.settimeout(3)
        try:
            if server.mode == "tls":
                # Consume ClientHello, but send no ServerHello and require no certificate/key.
                if self.request.recv(4096):
                    server.stage.set()
                server.stop.wait(5)
                return
            line = self.rfile.readline()
            if not line:
                return
            length = 0
            while True:
                header = self.rfile.readline()
                if header in (b"\r\n", b"\n", b""):
                    break
                name, _, value = header.partition(b":")
                if name.lower() == b"content-length":
                    length = int(value.strip())
            self.rfile.read(length)
            with server.state_lock:
                server.posts += int(line.startswith(b"POST "))
            if server.mode == "status":
                prefix, drip, suffix = (
                    b"HTTP/1.1 200 ",
                    b"O" * 80,
                    b"\r\nContent-Length: 2\r\n\r\n{}",
                )
            elif server.mode == "headers":
                prefix = b"HTTP/1.1 200 OK\r\nX-Fixture: "
                drip, suffix = b"a" * 80, b"\r\nContent-Length: 2\r\n\r\n{}"
            elif server.mode == "error_body":
                prefix = b"HTTP/1.1 500 Error\r\nContent-Length: 82\r\n\r\n"
                drip, suffix = b" " * 80, b"{}"
            elif server.mode == "chunk_size":
                prefix = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1;fixture="
                drip, suffix = b"a" * 80, b"\r\nx\r\n0\r\n\r\n"
            else:
                prefix = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Fixture: "
                drip, suffix = b"a" * 80, b"\r\n\r\n"
            self.wfile.write(prefix)
            self.wfile.flush()
            for byte in drip:
                self.wfile.write(bytes([byte]))
                self.wfile.flush()
                server.stage.set()
                if server.stop.wait(INTERVAL):
                    return
            self.wfile.write(suffix)
            self.wfile.flush()
        except (OSError, ValueError):
            # The expected shutdown can race any buffered write/read during cleanup.
            pass


class ProtocolDeadlineTests(unittest.TestCase):
    def _exercise(self, mode, kind, *, cancel_on_connected=False):
        server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _ProtocolHandler)
        server.mode = mode
        server.state_lock = threading.Lock()
        server.connections = server.posts = 0
        server.stage, server.stop = threading.Event(), threading.Event()
        serving = threading.Thread(
            target=lambda: server.serve_forever(poll_interval=0.02), name="protocol-loopback-server"
        )
        serving.start()
        base = f"{'https' if mode == 'tls' else 'http'}://127.0.0.1:{server.server_address[1]}"
        if kind == "llm":
            client = Client(base, timeout=BUDGET, retries=0, pace=0)

            def call():
                return client._post("/chat/completions", {}, BUDGET)

        elif kind == "comfy":
            client = ComfyClient(base, timeout=BUDGET)

            def call():
                return client._request("POST", "/prompt", b"{}", timeout=BUDGET)

        else:
            provider = OpenAIImages(ImageChannel(id="fixture", base_url=base, model="fixture"))

            def call():
                return provider.generate_image("neutral fixture", timeout=BUDGET, retries=0)

        done, connected, cancel = threading.Event(), threading.Event(), threading.Event()
        outcome, supervisors = {}, []
        original_watch = HTTP.Operation.watch

        def observe_watch(operation, sock):
            original_watch(operation, sock)
            supervisors.append(operation.watcher)
            connected.set()
            if cancel_on_connected:
                cancel.set()

        def invoke():
            try:
                if cancel_on_connected:
                    # Preserve the adapter's normalized error before the parent rechecks cancel.
                    with HTTP.operation(5, cancel=cancel):
                        try:
                            call()
                        except (LLMError, ComfyError) as exc:
                            outcome["error"] = exc
                else:
                    call()
            except Exception as exc:
                outcome.setdefault("error", exc)
            finally:
                done.set()

        worker = threading.Thread(target=invoke, name="protocol-http-worker")
        try:
            with patch.object(HTTP.Operation, "watch", observe_watch):
                worker.start()
                registered = connected.wait(5)
                reached_stage = True if cancel_on_connected else server.stage.wait(5)
                bounded = done.wait(EXIT_BOUND)
                worker.join(0.1)
                worker_finished_before_cleanup = not worker.is_alive()
                supervisors_finished_before_cleanup = bool(supervisors) and all(
                    not watcher.is_alive() for watcher in supervisors
                )
        finally:
            server.stop.set()
            worker.join(5)
            server.shutdown()
            server.server_close()  # Join all non-daemon request handlers and close the listener.
            serving.join(3)
        self.assertFalse(worker.is_alive(), "Original HTTP worker survived cleanup")
        self.assertFalse(serving.is_alive(), "Loopback listener survived cleanup")
        self.assertTrue(registered, "TCP connection never registered with deadline supervision")
        self.assertTrue(reached_stage, "Server did not reach the selected protocol boundary")
        self.assertTrue(bounded, "Protocol read exceeded absolute deadline/cancellation bound")
        self.assertTrue(worker_finished_before_cleanup, "Caller returned before its worker stopped")
        self.assertTrue(
            supervisors_finished_before_cleanup,
            "mio-http-deadline supervisor survived the completed call",
        )
        self.assertTrue(all(w.name == "mio-http-deadline" for w in supervisors))
        self.assertEqual(server.connections, 1, "Adapter opened a second connection")
        if cancel_on_connected:
            # The cancel may win before transmission, or just after the single POST.
            self.assertLessEqual(server.posts, 1, "Canceled call sent a second POST")
        else:
            self.assertEqual(server.posts, 0 if mode == "tls" else 1)
        error = outcome.get("error")
        if kind == "comfy":
            self.assertTrue(isinstance(error, ComfyError), "Expected normalized ComfyError")
            self.assertEqual(error.kind, "connection_lost")
        else:
            self.assertTrue(isinstance(error, LLMError), "Expected normalized LLMError")
            self.assertTrue(error.sent)
            self.assertFalse(error.retryable)
        self.assertIn("canceled" if cancel_on_connected else "deadline", str(error).lower())

    def _all_adapters(self, mode):
        for kind in ("llm", "comfy", "images"):
            with self.subTest(adapter=kind):
                self._exercise(mode, kind)

    def test_slow_status_line(self):
        self._all_adapters("status")

    def test_slow_response_headers(self):
        self._all_adapters("headers")

    def test_slow_http_500_error_body(self):
        self._all_adapters("error_body")

    def test_slow_chunk_size_line(self):
        self._all_adapters("chunk_size")

    def test_slow_chunk_trailer_line(self):
        self._all_adapters("trailer")

    def test_tcp_connected_but_tls_handshake_silent(self):
        self._all_adapters("tls")

    def test_cancel_immediately_after_connected_registration(self):
        for kind in ("llm", "comfy", "images"):
            with self.subTest(adapter=kind):
                self._exercise("headers", kind, cancel_on_connected=True)
