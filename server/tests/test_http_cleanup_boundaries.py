"""Real five-second Comfy cleanup and accepted-without-receipt cancellation boundaries."""

import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from mio_server import http_operation as HTTP
from mio_server.comfy.client import ComfyClient
from mio_server.comfy.executor import ComfyRenderExecutor
from mio_server.jobs import ExecError


class _CleanupHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        # Exercise the real WebSocket attempt; reject it so Comfy falls back to HTTP.
        self.send_response(426)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        with self.server.state_lock:
            self.server.posts.append(self.path)
        if self.path == "/prompt":
            self.server.cancel.set()
            self.server.accepted.set()
            # The request is accepted; its prompt_id receipt is deliberately lost.
            self.connection.shutdown(socket.SHUT_RDWR)
            self.connection.close()
            return
        self.send_response(200)
        self.send_header("Content-Length", "162")
        self.end_headers()
        try:
            for _ in range(160):
                self.wfile.write(b" ")
                self.wfile.flush()
                self.server.accepted.set()
                if self.server.stop.wait(0.05):
                    return
            self.wfile.write(b"{}")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


class _Context:
    def __init__(self, cancel):
        self.cancelled = cancel
        self.abort_hooks = []
        self.marked = False
        self.checkpoints = []

    def on_abort(self, hook):
        self.abort_hooks.append(hook)

    def mark_sent(self):
        self.marked = True

    def checkpoint(self, upstream):
        self.checkpoints.append(upstream)

    def progress(self, **data):
        pass


class ComfyCleanupBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _CleanupHandler)
        self.server.state_lock = threading.Lock()
        self.server.posts = []
        self.server.cancel = threading.Event()
        self.server.accepted = threading.Event()
        self.server.stop = threading.Event()
        self.serving = threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.02),
            name="cleanup-loopback-server",
        )
        self.serving.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.addCleanup(self._close_server)

    def _close_server(self):
        self.server.stop.set()
        self.server.shutdown()
        self.server.server_close()
        self.serving.join(3)
        self.assertFalse(self.serving.is_alive())

    def _invoke(self, call, *, exit_bound):
        done = threading.Event()
        outcome, supervisors = {}, []
        original_watch = HTTP.Operation.watch

        def watch(operation, sock):
            original_watch(operation, sock)
            supervisors.append(operation.watcher)

        def invoke():
            started = time.monotonic()
            try:
                outcome["value"] = call()
            except Exception as exc:
                outcome["error"] = exc
            finally:
                outcome["elapsed"] = time.monotonic() - started
                done.set()

        worker = threading.Thread(target=invoke, name="cleanup-comfy-worker")
        try:
            with patch.object(HTTP.Operation, "watch", watch):
                worker.start()
                accepted = self.server.accepted.wait(5)
                bounded = done.wait(exit_bound)
                worker.join(0.1)
                worker_ended = not worker.is_alive()
                supervisors_ended = bool(supervisors) and all(
                    not thread.is_alive() for thread in supervisors
                )
        finally:
            self.server.stop.set()
            worker.join(5)
        self.assertFalse(worker.is_alive(), "Original HTTP worker survived cleanup")
        self.assertTrue(accepted, "Real server never accepted the request")
        self.assertTrue(bounded, "Connected HTTP request exceeded its cleanup budget")
        self.assertTrue(worker_ended, "HTTP worker ended only after test cleanup")
        self.assertTrue(supervisors_ended, "HTTP supervisor ended only after test cleanup")
        self.assertTrue(all(thread.name == "mio-http-deadline" for thread in supervisors))
        return outcome

    def _assert_best_effort_cleanup(self, method, path):
        # This deliberately exceeds the method's REAL five-second cleanup budget.
        client = ComfyClient(self.base, timeout=30)
        call = (
            client.interrupt if method == "interrupt" else lambda: client.delete_queued("fixture")
        )
        outcome = self._invoke(call, exit_bound=7)
        self.assertGreaterEqual(outcome["elapsed"], 4.5, "Cleanup budget was shortened")
        self.assertLess(outcome["elapsed"], 7, "Cleanup did not respect its five-second budget")
        with self.server.state_lock:
            self.assertEqual(self.server.posts, [path], "Cleanup submitted more than one POST")
        self.assertFalse(
            isinstance(outcome.get("error"), HTTP.HttpStopped),
            "Best-effort cleanup leaked HttpStopped at its real five-second deadline",
        )
        self.assertTrue(outcome.get("error") is None, "Best-effort cleanup leaked an exception")
        self.assertIsNone(outcome["value"])

    def test_interrupt_exits_at_real_five_second_budget_without_httpstopped(self):
        self._assert_best_effort_cleanup("interrupt", "/interrupt")

    def test_delete_queued_exits_at_real_five_second_budget_without_httpstopped(self):
        self._assert_best_effort_cleanup("delete", "/queue")

    def test_cancel_after_accepted_post_without_prompt_id_preserves_sent(self):
        ctx = _Context(self.server.cancel)
        client = ComfyClient(self.base, timeout=10)
        executor = ComfyRenderExecutor(None, timeout=10)
        outcome = self._invoke(lambda: executor._run(ctx, client, {}, [], 0), exit_bound=2)
        with self.server.state_lock:
            self.assertEqual(self.server.posts, ["/prompt"], "Prompt POST was resubmitted")
        self.assertTrue(ctx.cancelled.is_set())
        self.assertTrue(ctx.marked, "Submission was not marked sent before the request")
        self.assertEqual(ctx.checkpoints, [], "Lost receipt unexpectedly produced a prompt_id")
        self.assertEqual(ctx.abort_hooks, [], "Executor failed to remove its abort hook")
        error = outcome.get("error")
        self.assertTrue(isinstance(error, ExecError), "Expected the executor's exact ExecError")
        self.assertEqual(error.kind, "canceled")
        self.assertTrue(
            error.sent,
            "Accepted POST became sent=False merely because its prompt_id receipt was lost",
        )
