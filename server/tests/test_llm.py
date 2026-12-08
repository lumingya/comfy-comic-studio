import base64
import io
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from mio_server import llm as L

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


class FakeProxy(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, code, payload, raw=False):
        body = payload if raw else json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_truncated(self, payload: bytes, sent_bytes: int):
        self.send_response(200)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload[:sent_bytes])
        self.wfile.flush()

    def do_GET(self):
        if self.path == "/img.png":
            return self._send(200, PNG, raw=True)
        if self.path == "/truncated-then-ok.png":
            self.server.download_attempts = getattr(self.server, "download_attempts", 0) + 1
            if self.server.download_attempts <= 2:
                return self._send_truncated(PNG, 10)
            return self._send(200, PNG, raw=True)
        if self.path == "/always-truncated.png":
            return self._send_truncated(PNG, 10)
        self._send(404, {})

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        server = self.server
        server.requests.append(payload)
        model = payload["model"]
        if model == "truncated":
            return self._send_truncated(b'{"choices": [{"message": {"content": "hello"}}]}', 12)
        if model in ("bad", "max-broken"):
            return self._send(500, {"error": "boom"})
        if model == "flaky":
            server.flaky = getattr(server, "flaky", 0) + 1
            if server.flaky == 1:
                return self._send(429, {"error": {"message": "Arena 冷却中 (请等待 0.1s 后重试)"}})
        if model == "denied":
            return self._send(400, {"error": "bad request"})
        if model == "single-ref":
            content = payload["messages"][0]["content"]
            if isinstance(content, list) and sum(p.get("type") == "image_url" for p in content) > 1:
                return self._send(400, {"error": "Only one reference image is supported"})
        if model == "empty":
            return self._send(200, {"choices": [{"message": {"content": ""}}]})
        if model == "fence":
            text = '好的：\n```json\n{"ok": 1}\n```'
        elif model == "repair":
            text = '{"ok": 0}' if len(server.requests) == 1 else '{"ok": 2}'
        elif model in ("img", "max", "single-ref"):
            url = f"http://127.0.0.1:{server.server_address[1]}/img.png"
            return self._send(
                200,
                {
                    "choices": [
                        {
                            "message": {
                                "content": f"![Generated Image]({url})",
                                "images": [{"image_url": {"url": url}}],
                            }
                        }
                    ]
                },
            )
        else:
            text = '{"ok": 3}'
        self._send(200, {"model": model, "choices": [{"message": {"content": text}}]})


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeProxy)
        self.server.requests = []
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.client = L.Client(
            f"http://127.0.0.1:{self.server.server_address[1]}/v1", timeout=5, retries=0
        )

    def test_fallback_to_next_model_and_fenced_json(self):
        reply = self.client.chat(
            [{"role": "user", "content": "hi"}], models=("bad", "empty", "fence")
        )
        self.assertEqual(reply.model, "fence")
        self.assertEqual(len(reply.attempts), 2)
        self.assertEqual(L.extract_json(reply.text), {"ok": 1})

    def test_retryable_errors_wait_then_retry_same_model(self):
        client = L.Client(self.client.base_url, timeout=5, retries=2)
        reply = client.chat([{"role": "user", "content": "x"}], models=("flaky",))
        self.assertEqual(reply.model, "flaky")
        self.assertEqual(len(reply.attempts), 1)
        self.assertIn("429", reply.attempts[0])

    def test_non_retryable_errors_move_to_next_model_at_once(self):
        client = L.Client(self.client.base_url, timeout=5, retries=3)
        reply = client.chat([{"role": "user", "content": "x"}], models=("denied", "plain"))
        self.assertEqual(reply.model, "plain")
        self.assertEqual(sum(1 for r in self.server.requests if r["model"] == "denied"), 1)

    def test_circuit_breaker_skips_a_model_that_just_gave_up(self):
        client = L.Client(self.client.base_url, timeout=5, retries=0, cooldown=60)
        client.chat([{"role": "user", "content": "x"}], models=("bad", "plain"))
        reply = client.chat([{"role": "user", "content": "x"}], models=("bad", "plain"))
        self.assertEqual(reply.model, "plain")
        self.assertEqual(sum(1 for r in self.server.requests if r["model"] == "bad"), 1)
        self.assertIn("暂时跳过", reply.attempts[0])
        with self.assertRaises(L.LLMError):  # everything down: still tried rather than refused
            client.chat([{"role": "user", "content": "x"}], models=("bad",))
        self.assertEqual(sum(1 for r in self.server.requests if r["model"] == "bad"), 2)

    def test_pace_spaces_requests_across_threads(self):
        import time
        from concurrent.futures import ThreadPoolExecutor

        client = L.Client(self.client.base_url, timeout=5, retries=0, pace=0.3)
        started = time.monotonic()
        with ThreadPoolExecutor(3) as pool:
            list(
                pool.map(
                    lambda _: client.chat([{"role": "user", "content": "x"}], models=("plain",)),
                    range(3),
                )
            )
        self.assertGreaterEqual(time.monotonic() - started, 0.6)

    def test_retry_wait_reads_announced_cooldown(self):
        self.assertAlmostEqual(L.retry_wait("处于 429 冷却中 (请等待 30s 后重试)", 0), 30.5)
        self.assertAlmostEqual(L.retry_wait("error (cooldown: 12.0s)", 3), 12.5)
        self.assertEqual(L.retry_wait("recaptcha validation failed", 1), 6.0)
        self.assertEqual(L.retry_wait("x", 10), 90.0)

    def test_chat_json_repairs_once(self):
        data, _ = self.client.chat_json(
            [{"role": "user", "content": "x"}],
            models=("repair",),
            validate=lambda d: [] if d.get("ok") else ["ok 必须非零"],
        )
        self.assertEqual(data, {"ok": 2})
        second = self.server.requests[1]["messages"]
        self.assertEqual(second[-1]["role"], "user")
        self.assertIn("ok 必须非零", second[-1]["content"])
        self.assertTrue(self.server.requests[0]["response_format"]["type"] == "json_object")

    def test_chat_json_gives_up_with_problems(self):
        with self.assertRaises(L.LLMError) as ctx:
            self.client.chat_json(
                [{"role": "user", "content": "x"}],
                models=("plain",),
                validate=lambda d: ["永远不对"],
                repairs=1,
            )
        self.assertIn("永远不对", str(ctx.exception))

    def test_generate_image_downloads_and_multi_ref_falls_back(self):
        data, reply = self.client.generate_image("apple", models=("img",))
        self.assertEqual(data, PNG)
        self.assertEqual(reply.model, "img")
        data, reply = self.client.generate_image(
            "two", refs=[PNG, PNG], models=("max-broken", "img"), retries=0
        )
        self.assertEqual(data, PNG)
        sent = self.server.requests[-1]["messages"][0]["content"]
        self.assertEqual(
            sum(1 for part in sent if part.get("type") == "image_url"), 2
        )  # user-selected models receive every reference
        data, _ = self.client.generate_image("two", refs=[PNG, PNG], models=("max",))
        sent = self.server.requests[-1]["messages"][0]["content"]
        self.assertEqual(sum(1 for part in sent if part.get("type") == "image_url"), 2)

    def test_image_prompts_get_punctuation_nonce(self):
        self.client.generate_image("repeat", models=("img",))
        self.client.generate_image("repeat", models=("img",))
        prompts = [r["messages"][0]["content"] for r in self.server.requests[-2:]]
        self.assertNotEqual(prompts[0], prompts[1])
        self.assertTrue(all(p.startswith("repeat") for p in prompts))
        self.client.generate_image("repeat", refs=[PNG], models=("max",))
        content = self.server.requests[-1]["messages"][0]["content"]
        self.assertTrue(content[0]["text"].startswith("repeat"))
        self.assertNotEqual(content[0]["text"], "repeat")

    def test_cloud_panel_falls_back_to_a_lineup_reference(self):
        from mio_server.pipeline import cloud as render
        from mio_server.pipeline import script
        from tests.story_fixture import make_story

        story = script.normalize_story(make_story())
        two_shot = next(p for p in story["panels"] if p["id"] == "p04")
        saved = (L.IMAGE_MULTI, L.IMAGE_SINGLE)
        L.IMAGE_MULTI, L.IMAGE_SINGLE = ("single-ref",), ("img",)
        try:
            data, meta = render.CloudRenderer(self.client).panel(
                story, two_shot, {"lin": PNG, "zhou": PNG}
            )
        finally:
            L.IMAGE_MULTI, L.IMAGE_SINGLE = saved
        self.assertEqual(
            (meta["mode"], meta["model"], meta["refs"]), ("lineup", "single-ref", ["lin", "zhou"])
        )
        sent = self.server.requests[-1]["messages"][0]["content"]
        self.assertEqual(sum(1 for part in sent if part.get("type") == "image_url"), 1)
        self.assertIn("first figure from the left", sent[0]["text"])
        self.assertTrue(any("single-ref" in f for f in meta["fallbacks"]))

    def test_no_image_is_an_error(self):
        with self.assertRaises(L.LLMError):
            self.client.generate_image("apple", models=("plain",), retries=0)

    def test_download_retries_on_incomplete_read_and_succeeds(self):
        url = f"http://127.0.0.1:{self.server.server_address[1]}/truncated-then-ok.png"
        with patch.object(L.time, "sleep") as sleep:
            data = self.client.download(url)
        self.assertEqual(data, PNG)
        self.assertEqual(self.server.download_attempts, 3)
        self.assertEqual(sleep.call_count, 2)

    def test_download_exhausted_incomplete_read_raises_sent_llm_error(self):
        url = f"http://127.0.0.1:{self.server.server_address[1]}/always-truncated.png"
        with patch.object(L.time, "sleep"):
            with self.assertRaises(L.LLMError) as ctx:
                self.client.download(url)
        self.assertTrue(ctx.exception.sent)
        self.assertIn("下载图片失败", str(ctx.exception))

    def test_post_incomplete_read_raises_retryable_sent_llm_error(self):
        with self.assertRaises(L.LLMError) as ctx:
            self.client.chat(
                [{"role": "user", "content": "hi"}],
                models=("truncated",),
                need_image=True,
                retries=0,
            )
        self.assertTrue(ctx.exception.retryable)
        self.assertTrue(ctx.exception.sent)
        self.assertIn("连接失败", str(ctx.exception))

        with patch.object(L.time, "sleep"):
            with self.assertRaises(L.LLMError):
                self.client.chat(
                    [{"role": "user", "content": "hi"}],
                    models=("truncated",),
                    retries=1,
                )
        self.assertEqual(sum(1 for r in self.server.requests if r["model"] == "truncated"), 3)


class PaceTests(unittest.TestCase):
    def test_early_wakeup_does_not_release_a_request_before_its_deadline(self):
        for first_sleep_elapsed in (0.0, 0.25):
            with self.subTest(first_sleep_elapsed=first_sleep_elapsed):
                client = L.Client(pace=0.5)
                clock = [10.0]
                sleeps = []

                def sleep(delay):
                    sleeps.append(delay)
                    self.assertLessEqual(len(sleeps), 2)
                    clock[0] += first_sleep_elapsed if len(sleeps) == 1 else delay

                with (
                    patch.object(L.time, "monotonic", side_effect=lambda: clock[0]),
                    patch.object(L.time, "sleep", side_effect=sleep),
                ):
                    client._wait_turn()
                    first_request = clock[0]
                    client._wait_turn()
                self.assertGreaterEqual(clock[0] - first_request, client.pace)
                self.assertEqual(sleeps, [0.5, 0.5 - first_sleep_elapsed])


class HelperTests(unittest.TestCase):
    def test_extract_json_variants(self):
        self.assertEqual(L.extract_json('{"a": 1}'), {"a": 1})
        self.assertEqual(L.extract_json('结果如下 {"a": [1, 2]} 以上'), {"a": [1, 2]})
        self.assertEqual(L.extract_json("```\n[1, 2]\n```"), [1, 2])
        with self.assertRaises(L.LLMError):
            L.extract_json("没有 JSON")

    def test_image_urls_from_markdown_and_images_field(self):
        msg = {
            "content": "![a](http://x/1.png) and ![b](http://x/2.png)",
            "images": [{"image_url": {"url": "http://x/1.png"}}],
        }
        self.assertEqual(L.image_urls(msg), ["http://x/1.png", "http://x/2.png"])

    def test_image_part_downscales_to_jpeg(self):
        from PIL import Image

        buf = io.BytesIO()
        Image.new("RGB", (2000, 1000), "red").save(buf, "PNG")
        part = L.image_part(buf.getvalue(), max_side=500)
        url = part["image_url"]["url"]
        self.assertTrue(url.startswith("data:image/jpeg;base64,"))
        im = Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1])))
        self.assertEqual(im.size, (500, 250))


if __name__ == "__main__":
    unittest.main()
