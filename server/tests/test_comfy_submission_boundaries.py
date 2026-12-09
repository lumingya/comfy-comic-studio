"""Real loopback submission races and redirect delivery evidence."""

import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from mio_server.comfy.client import ComfyClient, ComfyError
from mio_server.comfy.executor import ComfyRenderExecutor
from mio_server.jobs import ItemSpec, JobEngine


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def reply(self, status, body=b"{}", **headers):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.server.requests.append(("GET", self.path))
        if self.path.startswith("/ws"):
            if self.server.cancel_at == "handshake":
                self.server.cancel()
            self.reply(404)
        elif self.path == "/receipt":
            self.reply(403)
        else:
            self.reply(404)

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(("POST", self.path))
        if self.path == "/prompt":
            if self.server.cancel_at == "response":
                self.server.cancel()
            if self.server.redirect:
                self.reply(self.server.redirect, Location=self.server.destination)
            else:
                self.reply(200, b'{"prompt_id":"synthetic-late-prompt"}')
        elif self.path == "/queue":
            self.server.deleted.extend(payload["delete"])
            self.reply(200)
        else:
            self.reply(404)


class ComfySubmissionBoundaryTests(unittest.TestCase):
    def server(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.requests, server.deleted = [], []
        server.cancel_at, server.cancel = "", lambda: None
        server.redirect, server.destination = 0, "/receipt"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server, ComfyClient(f"http://127.0.0.1:{server.server_port}")

    def test_prompt_redirects_never_replace_first_post_delivery_evidence(self):
        server, client = self.server()
        for status in (301, 302, 303, 307, 308):
            for destination in ("/receipt", "http://[broken/receipt"):
                with self.subTest(status=status, destination=destination):
                    server.redirect, server.destination = status, destination
                    server.requests.clear()
                    with self.assertRaises(ComfyError) as caught:
                        client.queue_prompt({})
                    self.assertNotEqual(caught.exception.kind, "rejected")
                    self.assertEqual(caught.exception.status, status)
                    self.assertEqual(server.requests, [("POST", "/prompt")])

    def test_cancel_during_handshake_does_not_submit_a_prompt(self):
        self.cancel_submission("handshake")

    def test_cancel_during_post_deletes_the_late_prompt_id(self):
        self.cancel_submission("response")

    def cancel_submission(self, phase):
        server, client = self.server()
        engine = JobEngine(autostart=False)
        self.addCleanup(engine.close)
        executor = ComfyRenderExecutor(None)

        class Probe:
            def execute(self, ctx):
                return executor._run(ctx, client, {}, [], 0)

        engine.register("probe", Probe())
        job = engine.submit("probe", [ItemSpec({})])
        server.cancel_at, server.cancel = phase, lambda: engine.cancel(job["id"])
        engine.tick()
        self.assertEqual(engine.wait(job["id"], timeout=4)["state"], "canceled")
        deadline = time.monotonic() + 3
        while engine.running and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertFalse(engine.running)
        if phase == "handshake":
            self.assertNotIn(("POST", "/prompt"), server.requests)
        else:
            self.assertEqual(server.requests.count(("POST", "/prompt")), 1)
            self.assertEqual(server.deleted, ["synthetic-late-prompt"])
