"""Offline contract and security tests for reference transport and delivery."""

from __future__ import annotations

import asyncio
import socket
import sys
import tempfile
import types
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock, patch

import aiohttp
from PIL import Image as PILImage

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core.client import Client, ClientError  # noqa: E402
from core.delivery import Delivery, DeliveryError  # noqa: E402
from core.media import Media, MediaError, PublicResolver, normalize_image  # noqa: E402


def picture(color="red", fmt="PNG"):
    output = BytesIO()
    PILImage.new("RGB", (3, 4), color).save(output, fmt)
    return output.getvalue()


class Plain:
    def __init__(self, text):
        self.text = text


class Image:
    def __init__(self, file="", url=""):
        self.file, self.url = file, url

    @staticmethod
    def fromFileSystem(path):
        return Image(path)


class File:
    def __init__(self, name, file="", url=""):
        self.name, self.file_, self.url = name, file, url


class Reply:
    def __init__(self, chain):
        self.chain = chain


class Node:
    def __init__(self, content, **kwargs):
        self.content = content
        self.__dict__.update(kwargs)


class Nodes:
    def __init__(self, nodes):
        self.nodes = nodes


class MessageChain:
    def __init__(self, chain):
        self.chain = chain


class Content:
    def __init__(self, chunks):
        self.chunks = chunks

    async def iter_chunked(self, size):
        for chunk in self.chunks:
            yield chunk


class Response:
    def __init__(self, data=b"{}", status=200, chunks=None):
        self.status = status
        self.content = Content(chunks if chunks is not None else [data])
        self.content_length = len(data)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False


class Session:
    closed = False

    def __init__(self, response):
        self.response = response
        self.calls = []

    def request(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response

    def post(self, url, **kwargs):
        return self.request("POST", url, **kwargs)

    def get(self, url, **kwargs):
        return self.request("GET", url, **kwargs)


class Event:
    def __init__(self, messages=None, platform="aiocqhttp"):
        self.messages = messages or []
        self.platform = platform

    def get_platform_name(self):
        return self.platform

    def get_messages(self):
        return self.messages

    def get_sender_id(self):
        return "123456"

    def get_self_id(self):
        return "987654"


def component_modules():
    module = types.ModuleType("astrbot.api.message_components")
    for cls in (Plain, Image, File, Reply, Node, Nodes):
        setattr(module, cls.__name__, cls)
    event_module = types.ModuleType("astrbot.api.event")
    event_module.MessageChain = MessageChain
    path_module = types.ModuleType("astrbot.core.utils.astrbot_path")
    path_module.get_astrbot_data_path = lambda: tempfile.gettempdir()
    return {
        "astrbot.api.message_components": module,
        "astrbot.api.event": event_module,
        "astrbot.core.utils.astrbot_path": path_module,
    }


class ClientTests(unittest.IsolatedAsyncioTestCase):
    def test_only_configured_v2_origin_and_paths(self):
        client = Client({"base_url": "http://127.0.0.1:8788/api/v2/"})
        self.assertEqual(client._url("/assets"), "http://127.0.0.1:8788/api/v2/assets")
        for path in (
            "//evil/a",
            "/../a",
            "/%2e%2e/a",
            "/a%2fb",
            "/a?token=b",
            "/a\\b",
            "/%252e",
            "/%FF",
        ):
            with self.subTest(path=path), self.assertRaises(ClientError):
                client._url(path)
        for base in ("http://user:password@host", "http://host/?token=x", "file:///secret"):
            with self.subTest(base=base), self.assertRaises(ClientError):
                Client({"base_url": base})

    async def test_environment_token_and_no_redirects(self):
        with patch.dict("os.environ", {"DIARY_TEST_TOKEN": "mio_secret"}):
            client = Client({"token_env": "DIARY_TEST_TOKEN"})
        client.session = Session(Response(b'{"id":"ok"}'))
        self.assertEqual(await client.request("GET", "/series"), {"id": "ok"})
        _, _, options = client.session.calls[0]
        self.assertFalse(options["allow_redirects"])
        self.assertEqual(options["headers"]["Authorization"], "Bearer mio_secret")

    def test_missing_environment_token_falls_back_to_configuration(self):
        with patch.dict("os.environ", {}, clear=True):
            client = Client({"token_env": "DIARY_TEST_TOKEN", "token": "mio_configured"})
        self.assertEqual(client._token, "mio_configured")

    async def test_upload_uses_raw_bytes_not_multipart(self):
        client = Client({})
        client.session = Session(Response(chunks=[b'{"id":', b'"a1"}']))
        self.assertEqual(await client.upload_asset(b"PNG", "ref.png"), {"id": "a1"})
        options = client.session.calls[0][2]
        self.assertEqual(options["data"], b"PNG")
        self.assertEqual(options["params"], {"filename": "ref.png"})

    async def test_uncertain_mutations_are_not_retried_or_leaked(self):
        client = Client({"token": "mio_secret"})
        client.session = Session(aiohttp.ClientConnectionError("mio_secret http://private"))
        with self.assertRaises(ClientError) as raised:
            await client.request("POST", "/episodes/e/render", {"idempotency_key": "stable"})
        self.assertTrue(raised.exception.uncertain)
        self.assertNotIn("secret", str(raised.exception))
        self.assertEqual(len(client.session.calls), 1)

    async def test_http_error_does_not_echo_response(self):
        client = Client({})
        client.session = Session(Response(b'{"detail":"mio_secret"}', status=403))
        with self.assertRaises(ClientError) as raised:
            await client.request("GET", "/series")
        self.assertEqual(raised.exception.status, 403)
        self.assertFalse(raised.exception.uncertain)
        self.assertNotIn("secret", str(raised.exception))

    async def test_atomic_download_cleans_partial_and_keeps_existing(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "x.html"
            target.write_bytes(b"old")
            client = Client({})
            client.session = Session(Response(chunks=[b"first", b"second"]))
            with patch("core.client.MAX_FILE", 8), self.assertRaises(ClientError):
                await client.download("GET", "/export/jobs/j/file", target)
            self.assertEqual(target.read_bytes(), b"old")
            self.assertEqual(list(Path(temp).glob("*.part")), [])

    async def test_json_response_is_bounded(self):
        client = Client({})
        client.session = Session(Response(b"abcdef"))
        with patch("core.client.MAX_JSON", 3), self.assertRaises(ClientError):
            await client.request("GET", "/series")


class MediaTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name)
        self.client = types.SimpleNamespace(upload_asset=AsyncMock(return_value={"id": "asset1"}))
        self.media = Media(self.client, self.data)
        self.modules = patch.dict(sys.modules, component_modules())
        self.modules.start()
        self.addCleanup(self.modules.stop)

    def test_gif_first_frame_becomes_static_png(self):
        output = BytesIO()
        PILImage.new("RGB", (3, 4), "red").save(
            output, "GIF", save_all=True, append_images=[PILImage.new("RGB", (3, 4), "blue")]
        )
        with PILImage.open(BytesIO(normalize_image(output.getvalue()))) as result:
            self.assertEqual(result.format, "PNG")
            self.assertEqual(result.n_frames, 1)
            self.assertEqual(result.convert("RGB").getpixel((0, 0)), (255, 0, 0))

    def test_non_images_and_large_pixels_rejected(self):
        with self.assertRaises(MediaError):
            normalize_image(b"secret text")
        with patch("core.media.MAX_PIXELS", 2), self.assertRaises(MediaError):
            normalize_image(picture())

    async def test_current_reply_file_and_duplicate_order(self):
        red = self.data / "red.png"
        blue = self.data / "blue.png"
        red.write_bytes(picture())
        blue.write_bytes(picture("blue"))
        self.client.upload_asset.side_effect = [{"id": "red"}, {"id": "blue"}]
        event = Event([Image(str(red)), Reply([File("blue.gif", str(blue)), Image(str(red))])])
        result = await self.media.collect(
            event, {"message_image_sources": ["replied_message", "current_message"]}, {}, {}
        )
        self.assertEqual([r["asset_id"] for r in result], ["red", "blue"])
        self.assertEqual([r["label"] for r in result], ["当前消息图片", "引用消息图片"])
        self.assertEqual(self.client.upload_asset.await_count, 2)

    async def test_avatars_use_originating_bot_and_ascii_qq(self):
        self.media._fetch = AsyncMock(side_effect=[picture(), picture("blue"), picture("green")])
        self.client.upload_asset.side_effect = [{"id": "a"}, {"id": "b"}, {"id": "c"}]
        result = await self.media.collect(
            Event(),
            {"referer_qqs": ["345678"], "use_sender_avatar": True, "use_bot_avatar": True},
            {},
            {},
        )
        urls = [call.args[0] for call in self.media._fetch.await_args_list]
        self.assertEqual([u.split("nk=")[1] for u in urls], ["345678", "123456", "987654"])
        self.assertEqual(len(result), 3)
        for qq in ("１２３４５６", "123@evil", "-1234", "1\n"):
            with self.subTest(qq=qq), self.assertRaises(MediaError):
                await self.media.collect(Event(), {"referer_qqs": [qq]}, {}, {})

    async def test_non_qq_platform_skips_avatar_requests(self):
        self.media._fetch = AsyncMock()
        result = await self.media.collect(
            Event(platform="telegram"), {"use_bot_avatar": True}, {}, {}
        )
        self.assertEqual(result, [])
        self.media._fetch.assert_not_awaited()

    async def test_ai_urls_are_never_consumed(self):
        self.media._fetch = AsyncMock()
        self.assertEqual(await self.media.collect(Event(), {"url": "http://127.0.0.1"}, {}, {}), [])
        self.media._fetch.assert_not_awaited()

    async def test_private_and_credential_urls_rejected_before_network(self):
        for value in (
            "http://127.0.0.1/a",
            "http://[::1]/a",
            "http://user:pass@host/a",
            "file:///a",
            "http://host:123/a",
        ):
            with self.subTest(value=value), self.assertRaises(MediaError):
                await self.media._fetch(value)

    async def test_resolver_blocks_private_records_and_dns_rebinding(self):
        loop = asyncio.get_running_loop()
        private = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 80))]
        with (
            patch.object(loop, "getaddrinfo", AsyncMock(return_value=private)),
            self.assertRaises(OSError),
        ):
            await PublicResolver().resolve("public-looking.example", 80)
        public = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 80))]
        with patch.object(loop, "getaddrinfo", AsyncMock(return_value=public)):
            records = await PublicResolver().resolve("public-looking.example", 80)
        self.assertEqual(records[0]["host"], "8.8.8.8")

    async def test_redirects_and_proxy_environment_disabled(self):
        session = Session(Response(picture()))
        self.media.session = session
        self.assertTrue(await self.media._fetch("https://q.qlogo.cn/g?nk=123456"))
        options = session.calls[0][2]
        self.assertFalse(options["allow_redirects"])
        self.assertIsNone(options["proxy"])

    async def test_local_path_outside_data_root_rejected(self):
        with patch.dict(sys.modules, {"astrbot.core.utils.astrbot_path": None}):
            with self.assertRaises(MediaError):
                await self.media._component_bytes(Image("C:/Windows/secret.png"))

    async def test_history_dedup_reuses_asset_and_checks_scope(self):
        async def download(method, path, target):
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(picture())
            return target

        self.client.download = AsyncMock(side_effect=download)
        self.media._fetch = AsyncMock(return_value=picture())
        result = await self.media.collect(
            Event(),
            {"ref_history_ids": ["h_01"], "use_bot_avatar": True},
            {"h_01": {"asset_id": "existing"}},
            {},
        )
        self.assertEqual([r["asset_id"] for r in result], ["existing"])
        self.client.upload_asset.assert_not_awaited()
        with self.assertRaises(MediaError):
            await self.media.collect(Event(), {"ref_history_ids": ["h_other"]}, {}, {})


class DeliveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name)
        self.context = types.SimpleNamespace(send_message=AsyncMock(return_value=True))
        self.client = types.SimpleNamespace(request=AsyncMock(return_value={"id": "export_job"}))

        async def download(method, path, target, **kwargs):
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(picture())
            return target

        self.client.download = AsyncMock(side_effect=download)
        self.delivery = Delivery(self.context, self.client, self.data, {"forward_batch_size": 2})
        self.modules = patch.dict(sys.modules, component_modules())
        self.modules.start()
        self.addCleanup(self.modules.stop)

    async def test_html_uses_template_and_idempotency_key(self):
        await self.delivery.export_html("episode", "chosen-template", "durable-key")
        method, path, body = self.client.request.await_args.args
        self.assertEqual((method, path), ("POST", "/export/jobs/album"))
        self.assertEqual(body["template_id"], "chosen-template")
        self.assertEqual(body["idempotency_key"], "durable-key")
        self.assertFalse(body["lettered"])
        self.assertFalse(body["show_prompts"])

    async def test_html_is_sent_as_file_to_original_umo(self):
        path = await self.delivery.download_export("job")
        await self.delivery.send_html("bot:group:123", path)
        umo, chain = self.context.send_message.await_args.args
        self.assertEqual(umo, "bot:group:123")
        self.assertIsInstance(chain.chain[0], File)

    async def test_nodes_batched_with_actual_bot_identity_and_captions(self):
        panels = [
            {
                "mio_panel_id": f"p{i}",
                "title": "夜话",
                "dialogues": [{"speaker": "鹿", "text": "你好"}],
            }
            for i in range(5)
        ]
        self.assertEqual(
            await self.delivery.send_frames("umo", "e", panels, "aiocqhttp", "987654", "漫记"), 5
        )
        self.assertEqual(self.context.send_message.await_count, 3)
        first = self.context.send_message.await_args_list[0].args[1].chain[0]
        self.assertIsInstance(first, Nodes)
        self.assertEqual(first.nodes[1].uin, "987654")
        self.assertIn("鹿：你好", first.nodes[1].content[0].text)
        self.assertIn("/panels/p0/image", self.client.download.await_args_list[0].args[1])

    async def test_forward_rejected_falls_back_without_losing_panels(self):
        self.context.send_message.side_effect = [False, True, True]
        count = await self.delivery.send_frames(
            "umo", "e", [{"id": "a"}, {"id": "b"}], "aiocqhttp", "987654"
        )
        self.assertEqual(count, 2)
        self.assertEqual(self.context.send_message.await_count, 3)

    async def test_onebot_definite_action_failure_allows_plain_fallback(self):
        onebot = types.ModuleType("aiocqhttp.exceptions")
        onebot.ActionFailed = type("ActionFailed", (RuntimeError,), {})
        self.context.send_message.side_effect = [
            onebot.ActionFailed({"status": "failed", "retcode": 100, "message": "private"}),
            True,
            True,
        ]
        with patch("core.delivery.DEFINITE_REJECTIONS", (onebot.ActionFailed,)):
            sent = await self.delivery.send_frames(
                "umo", "e", [{"id": "a"}, {"id": "b"}], "aiocqhttp", "987654"
            )
        self.assertEqual(sent, 2)
        self.assertEqual(self.context.send_message.await_count, 3)
        first, *fallbacks = [
            call.args[1].chain for call in self.context.send_message.await_args_list
        ]
        self.assertIsInstance(first[0], Nodes)
        self.assertTrue(all(isinstance(chain[1], Image) for chain in fallbacks))

    async def test_onebot_network_error_and_unrelated_same_name_stay_uncertain(self):
        onebot = types.ModuleType("aiocqhttp.exceptions")
        onebot.ActionFailed = type("ActionFailed", (RuntimeError,), {})
        network_error = type("NetworkError", (OSError,), {})
        unrelated = type("ActionFailed", (RuntimeError,), {})
        with patch("core.delivery.DEFINITE_REJECTIONS", (onebot.ActionFailed,)):
            for exception in (network_error("private"), unrelated("private")):
                with self.subTest(exception=type(exception).__name__):
                    self.context.send_message.reset_mock()
                    self.context.send_message.side_effect = exception
                    with self.assertRaises(DeliveryError) as raised:
                        await self.delivery.send_frames(
                            "umo", "e", [{"id": "a"}], "aiocqhttp", "987654"
                        )
                    self.assertTrue(raised.exception.uncertain)
                    self.assertEqual(self.context.send_message.await_count, 1)
                    self.assertNotIn("private", str(raised.exception))

    async def test_forward_accepted_then_ack_timeout_never_resends(self):
        accepted = []

        async def lost_ack(umo, chain):
            accepted.append(chain)
            raise asyncio.TimeoutError("private adapter URL and credentials")

        self.context.send_message.side_effect = lost_ack
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames(
                "umo", "e", [{"id": "a"}, {"id": "b"}], "aiocqhttp", "987654"
            )
        self.assertTrue(raised.exception.uncertain)
        self.assertEqual(raised.exception.sent_frames, 0)
        self.assertEqual(len(accepted), 1)
        self.assertIsInstance(accepted[0].chain[0], Nodes)
        self.assertNotIn("private", str(raised.exception))
        self.assertEqual(self.context.send_message.await_count, 1)

    async def test_unknown_adapter_exception_and_missing_ack_stop_fallback(self):
        for result in (RuntimeError("private credentials"), None):
            with self.subTest(result=type(result).__name__):
                self.context.send_message.reset_mock()
                self.context.send_message.side_effect = (
                    result if isinstance(result, Exception) else None
                )
                self.context.send_message.return_value = result
                with self.assertRaises(DeliveryError) as raised:
                    await self.delivery.send_frames("umo", "e", [{"id": "a"}], "telegram")
                self.assertTrue(raised.exception.uncertain)
                self.assertEqual(self.context.send_message.await_count, 1)
                self.assertNotIn("credentials", str(raised.exception))

    async def test_later_batch_timeout_preserves_acknowledged_batches(self):
        self.context.send_message.side_effect = [True, asyncio.TimeoutError("ack lost"), True]
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames(
                "umo", "e", [{"id": f"p{i}"} for i in range(5)], "aiocqhttp", "987654"
            )
        self.assertTrue(raised.exception.uncertain)
        self.assertEqual(raised.exception.sent_frames, 2)
        self.assertEqual(raised.exception.delivered_panel_ids, ["p0", "p1"])
        self.assertEqual(raised.exception.rejected_panel_ids, [])
        self.assertEqual(self.context.send_message.await_count, 2)
        bundles = [call.args[1].chain[0] for call in self.context.send_message.await_args_list]
        paths = [
            component.file
            for bundle in bundles
            for node in bundle.nodes
            for component in node.content
            if isinstance(component, Image)
        ]
        self.assertEqual(len(paths), len(set(paths)))
        self.assertFalse(any("p4.png" in path for path in paths))

        # A manually authorised resume uses IDs, while retaining original numbering.
        self.context.send_message.reset_mock()
        self.client.download.reset_mock()
        self.context.send_message.side_effect = None
        self.assertEqual(
            await self.delivery.send_frames(
                "umo",
                "e",
                [{"id": f"p{i}"} for i in range(5)],
                "aiocqhttp",
                "987654",
                delivered_panel_ids=raised.exception.delivered_panel_ids,
            ),
            3,
        )
        self.assertEqual(self.context.send_message.await_count, 2)
        self.assertEqual(
            [call.args[1] for call in self.client.download.await_args_list],
            [f"/episodes/e/panels/p{i}/image" for i in (2, 3, 4)],
        )
        first = self.context.send_message.await_args_list[0].args[1].chain[0]
        self.assertTrue(first.nodes[1].content[0].text.startswith("第 3 幕"))

    async def test_noncontiguous_fallback_receipts_survive_later_timeout_and_resume(self):
        panels = [{"id": f"p{i}"} for i in range(5)]
        # p0 is explicitly refused, p1 accepted, then the next bundle loses its ack.
        self.context.send_message.side_effect = [
            False,
            False,
            True,
            asyncio.TimeoutError("ack lost"),
        ]
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames("umo", "e", panels, "aiocqhttp")
        error = raised.exception
        self.assertTrue(error.uncertain)
        self.assertEqual(error.sent_frames, 1)
        self.assertEqual(error.delivered_panel_ids, ["p1"])
        self.assertEqual(error.rejected_panel_ids, ["p0"])
        self.assertEqual(self.context.send_message.await_count, 4)

        self.context.send_message.reset_mock()
        self.client.download.reset_mock()
        self.context.send_message.side_effect = None
        sent = await self.delivery.send_frames(
            "umo", "e", panels, "aiocqhttp", delivered_panel_ids=error.delivered_panel_ids
        )
        self.assertEqual(sent, 4)
        self.assertEqual(self.context.send_message.await_count, 2)
        self.assertEqual(
            [call.args[1] for call in self.client.download.await_args_list],
            [f"/episodes/e/panels/p{i}/image" for i in (0, 2, 3, 4)],
        )

    async def test_definite_rejection_reports_exact_unaccepted_ids(self):
        self.context.send_message.side_effect = [False, False, True, True]
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames("umo", "e", [{"id": "a"}, {"id": "b"}], "aiocqhttp")
        self.assertFalse(raised.exception.uncertain)
        self.assertEqual(raised.exception.delivered_panel_ids, ["b"])
        self.assertEqual(raised.exception.rejected_panel_ids, ["a"])

    async def test_failure_notice_timeout_preserves_frame_receipts(self):
        self.context.send_message.side_effect = [False, False, True, asyncio.TimeoutError()]
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames("umo", "e", [{"id": "a"}, {"id": "b"}], "aiocqhttp")
        self.assertTrue(raised.exception.uncertain)
        self.assertEqual(raised.exception.delivered_panel_ids, ["b"])
        self.assertEqual(raised.exception.rejected_panel_ids, ["a"])

    async def test_receipts_checkpoint_before_next_platform_submission(self):
        checkpoints = []

        async def persist(delivered, rejected):
            checkpoints.append((delivered, rejected))

        async def send(umo, chain):
            count = self.context.send_message.await_count
            if count == 4:
                self.assertEqual(checkpoints, [([], ["p0"]), (["p1"], ["p0"])])
                raise asyncio.TimeoutError()
            return count == 3

        self.context.send_message.side_effect = send
        with self.assertRaises(DeliveryError):
            await self.delivery.send_frames(
                "umo", "e", [{"id": f"p{i}"} for i in range(4)], "aiocqhttp", on_progress=persist
            )
        self.assertEqual(checkpoints, [([], ["p0"]), (["p1"], ["p0"])])

    async def test_failed_receipt_checkpoint_stops_subsequent_batches(self):
        persist = AsyncMock(side_effect=OSError("storage unavailable"))
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames(
                "umo", "e", [{"id": f"p{i}"} for i in range(4)], "aiocqhttp", on_progress=persist
            )
        self.assertEqual(self.context.send_message.await_count, 1)
        persist.assert_awaited_once_with(["p0", "p1"], [])
        self.assertTrue(raised.exception.uncertain)
        self.assertEqual(raised.exception.sent_frames, 2)
        self.assertEqual(raised.exception.delivered_panel_ids, ["p0", "p1"])
        self.assertEqual(raised.exception.rejected_panel_ids, [])
        self.assertNotIn("storage unavailable", str(raised.exception))

    async def test_canceled_receipt_checkpoint_preserves_cancellation(self):
        persist = AsyncMock(side_effect=asyncio.CancelledError())
        with self.assertRaises(asyncio.CancelledError):
            await self.delivery.send_frames(
                "umo", "e", [{"id": f"p{i}"} for i in range(4)], "aiocqhttp", on_progress=persist
            )
        self.assertEqual(self.context.send_message.await_count, 1)

    async def test_resume_timeout_keeps_previous_and_new_receipts(self):
        self.context.send_message.side_effect = [True, asyncio.TimeoutError()]
        progress = AsyncMock()
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames(
                "umo",
                "e",
                [{"id": f"p{i}"} for i in range(5)],
                "aiocqhttp",
                delivered_panel_ids=["p1", "not-in-this-episode"],
                on_progress=progress,
            )
        self.assertTrue(raised.exception.uncertain)
        self.assertEqual(raised.exception.delivered_panel_ids, ["p1", "p0", "p2"])
        self.assertEqual(raised.exception.sent_frames, 2)
        progress.assert_awaited_once_with(["p1", "p0", "p2"], [])

    async def test_explicit_panel_number_survives_subset_delivery(self):
        await self.delivery.send_frames("umo", "e", [{"id": "a", "number": 9}], "telegram")
        caption = self.context.send_message.await_args.args[1].chain[1]
        self.assertTrue(caption.text.startswith("第 9 幕"))

    async def test_plain_fallback_ack_loss_stops_remaining_frames(self):
        self.context.send_message.side_effect = [False, True, asyncio.TimeoutError("ack lost")]
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_frames(
                "umo", "e", [{"id": "a"}, {"id": "b"}], "aiocqhttp", "987654"
            )
        self.assertTrue(raised.exception.uncertain)
        self.assertEqual(raised.exception.sent_frames, 1)
        self.assertEqual(self.context.send_message.await_count, 3)

    async def test_confirmed_later_batch_rejection_does_not_repeat_earlier_batch(self):
        self.context.send_message.side_effect = [True, False, True]
        sent = await self.delivery.send_frames(
            "umo", "e", [{"id": f"p{i}"} for i in range(3)], "aiocqhttp", "987654"
        )
        self.assertEqual(sent, 3)
        self.assertEqual(self.context.send_message.await_count, 3)
        first, second, fallback = [
            call.args[1].chain for call in self.context.send_message.await_args_list
        ]
        self.assertEqual(len(first[0].nodes), 3)
        self.assertEqual(len(second[0].nodes), 2)
        self.assertEqual(fallback[1].file, second[0].nodes[1].content[1].file)

    async def test_missing_forward_components_fall_back_before_submission(self):
        module = sys.modules["astrbot.api.message_components"]
        del module.Nodes
        sent = await self.delivery.send_frames("umo", "e", [{"id": "a"}], "aiocqhttp")
        self.assertEqual(sent, 1)
        self.assertEqual(self.context.send_message.await_count, 1)
        chain = self.context.send_message.await_args.args[1].chain
        self.assertTrue(any(isinstance(component, Image) for component in chain))
        self.assertFalse(any(isinstance(component, Nodes) for component in chain))

    async def test_missing_platform_uses_plain_batch(self):
        sent = await self.delivery.send_frames("umo", "e", [{"id": "a"}], "")
        self.assertEqual(sent, 1)
        self.assertEqual(self.context.send_message.await_count, 1)
        chain = self.context.send_message.await_args.args[1].chain
        self.assertTrue(any(isinstance(component, Image) for component in chain))
        self.assertFalse(any(isinstance(component, Nodes) for component in chain))

    async def test_html_ack_timeout_is_uncertain_without_another_send(self):
        path = await self.delivery.download_export("job")
        self.context.send_message.side_effect = asyncio.TimeoutError("ack lost")
        with self.assertRaises(DeliveryError) as raised:
            await self.delivery.send_html("umo", path)
        self.assertTrue(raised.exception.uncertain)
        self.assertEqual(self.context.send_message.await_count, 1)

    async def test_forward_never_displays_legacy_control_markers(self):
        marker = "[[MIO_DIARY]]隐藏正文[[/MIO_DIARY]]"
        await self.delivery.send_frames(
            "umo",
            "e",
            [
                {
                    "id": "a",
                    "title": "夜话" + marker,
                    "dialogues": [{"speaker": "小鹿", "text": "你好" + marker}],
                }
            ],
            "aiocqhttp",
            "987654",
            "成片" + marker,
        )
        bundle = self.context.send_message.await_args.args[1].chain[0]
        captions = "".join(
            component.text
            for node in bundle.nodes
            for component in node.content
            if isinstance(component, Plain)
        )
        self.assertNotIn("[[MIO_DIARY]]", captions)
        self.assertNotIn("隐藏正文", captions)
        self.assertIn("夜话", captions)

    async def test_non_forward_platform_uses_plain_images(self):
        await self.delivery.send_frames("umo", "e", [{"id": "a"}], "telegram")
        chain = self.context.send_message.await_args.args[1].chain
        self.assertFalse(any(isinstance(component, Nodes) for component in chain))
        self.assertTrue(any(isinstance(component, Image) for component in chain))

    async def test_failure_is_not_silently_marked_delivered(self):
        self.context.send_message.return_value = False
        with self.assertRaises(DeliveryError):
            await self.delivery.send_frames("umo", "e", [{"id": "a"}], "aiocqhttp")


if __name__ == "__main__":
    unittest.main()
