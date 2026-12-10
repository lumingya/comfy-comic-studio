"""Real loopback slow-drip responses must respect an absolute HTTP budget."""

import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

from mio_server.comfy.client import ComfyClient, ComfyError
from mio_server.jobs import ItemSpec, JobEngine, ResourcePool
from mio_server.llm import Client, LLMError
from mio_server.pipeline.cloud_jobs import CloudExecutor
from mio_server.pipeline.providers import ImageChannel, OpenAIImages

BUDGET = 0.5
# One second of scheduling slack, while the healthy stream lasts four seconds.
EXIT_BOUND = BUDGET + 1.0
DRIP_INTERVAL = 0.05
DRIP_BYTES = 80


class _SlowDripHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        with self.server.received_lock:
            self.server.received.append(self.path)
        tail = json.dumps({"data": [{"b64_json": "Zml4dHVyZQ=="}]}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(DRIP_BYTES + len(tail)))
        self.end_headers()
        try:
            for _ in range(DRIP_BYTES):
                self.wfile.write(b" ")
                self.wfile.flush()
                self.server.first_byte.set()
                if self.server.stop_drip.wait(DRIP_INTERVAL):
                    return
            self.wfile.write(tail)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


class HttpDeadlineTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _SlowDripHandler)
        self.server.first_byte = threading.Event()
        self.server.stop_drip = threading.Event()
        self.server.received = []
        self.server.received_lock = threading.Lock()
        self.thread = threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.02),
            name="deadline-loopback-server",
        )
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.addCleanup(self._close_server)

    def _close_server(self):
        self.server.stop_drip.set()
        self.server.shutdown()
        self.server.server_close()  # Also joins the non-daemon request handler threads.
        self.thread.join(3)
        self.assertFalse(self.thread.is_alive(), "Loopback server did not stop")

    def _assert_absolute_deadline(self, operation, error_type):
        done = threading.Event()
        outcome = {}

        def invoke():
            try:
                operation()
                outcome["returned"] = True
            except Exception as exc:
                outcome["error"] = exc
            finally:
                done.set()

        worker = threading.Thread(target=invoke, name="deadline-http-client")
        worker.start()
        try:
            started = self.server.first_byte.wait(5)
            ended_in_budget = done.wait(EXIT_BOUND) if started else False
        finally:
            # A red test must interrupt the drip, release its socket and join its worker.
            self.server.stop_drip.set()
            worker.join(5)
        self.assertFalse(worker.is_alive(), "HTTP worker survived test cleanup")
        self.assertTrue(started, "Loopback handler did not start sending its response")
        with self.server.received_lock:
            self.assertEqual(len(self.server.received), 1, "Request was submitted twice")
        self.assertTrue(ended_in_budget, "Healthy slow drip exceeded the absolute HTTP budget")
        self.assertTrue(isinstance(outcome.get("error"), error_type), "Expected a deadline error")

    def test_llm_post_exits_while_response_keeps_dripping(self):
        client = Client(self.base, timeout=BUDGET, retries=0, pace=0)
        self._assert_absolute_deadline(
            lambda: client._post("/chat/completions", {}, BUDGET), LLMError
        )

    def test_comfy_request_exits_while_response_keeps_dripping(self):
        client = ComfyClient(self.base, timeout=BUDGET)
        self._assert_absolute_deadline(
            lambda: client._request(
                "POST", "/prompt", b"{}", {"Content-Type": "application/json"}, timeout=BUDGET
            ),
            ComfyError,
        )

    def test_openai_images_exits_without_resubmitting_slow_response(self):
        provider = OpenAIImages(ImageChannel(id="fixture", base_url=self.base, model="fixture"))
        self._assert_absolute_deadline(
            lambda: provider.generate_image("neutral fixture", timeout=BUDGET, retries=0),
            LLMError,
        )

    def test_cancel_cloud_job_releases_worker_and_local_slot_during_drip(self):
        pool = ResourcePool(local_capacity=1)
        engine = JobEngine(pool=pool, autostart=False, max_workers=1)
        next_started = threading.Event()

        class Followup:
            def execute(self, ctx):
                next_started.set()
                return {"ok": True}

        engine.register(
            "cloud.render",
            CloudExecutor(
                None,
                lambda: Client(self.base, retries=0, pace=0),
                SimpleNamespace(),
            ),
            resources=("local",),
        )
        engine.register("deadline.followup", Followup(), resources=("local",))
        try:
            first = engine.submit(
                "cloud.render", [ItemSpec({"mode": "shape", "story": {}, "panel": {}})]
            )
            engine.tick()
            self.assertTrue(self.server.first_byte.wait(5), "Cloud POST never reached loopback")
            self.assertEqual(pool.snapshot()["local"]["busy"], 1)
            engine.cancel(first["id"])
            second = engine.submit("deadline.followup", [ItemSpec({})])
            deadline = time.monotonic() + EXIT_BOUND
            released = False
            while time.monotonic() < deadline:
                engine.tick()
                with engine.lock:
                    first_running = any(jid == first["id"] for jid, _ in engine.running)
                    second_running = any(jid == second["id"] for jid, _ in engine.running)
                released = (
                    next_started.is_set()
                    and not first_running
                    and not second_running
                    and pool.snapshot()["local"]["busy"] == 0
                )
                if released:
                    break
                self.server.stop_drip.wait(0.02)
            self.assertEqual(engine.get(first["id"])["state"], "canceled")
            with self.server.received_lock:
                self.assertEqual(len(self.server.received), 1, "Canceled POST was resubmitted")
            self.assertTrue(
                released,
                "Canceled cloud HTTP still owns its worker/local slot and blocks the next job",
            )
            self.assertEqual(engine.get(second["id"])["state"], "completed")
        finally:
            # Stop the real response before waiting for all JobEngine workers to join.
            self.server.stop_drip.set()
            engine.close()
