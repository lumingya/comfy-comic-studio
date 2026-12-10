"""The supported query-token handshake must not retain credentials in server logs."""

import asyncio
import copy
import io
import json
import logging
import secrets
import socket
import threading
import time
from types import SimpleNamespace

import uvicorn
from fastapi.testclient import TestClient
from uvicorn.logging import AccessFormatter
from uvicorn.middleware.message_logger import MessageLoggerMiddleware
from websockets.legacy.client import connect

from mio_server.log_privacy import QueryCredentialFilter

from .api_harness import ApiCase


class WebSocketLogPrivacyTests(ApiCase):
    def test_mapping_log_arguments_redact_query_without_mutating_input(self):
        secret = secrets.token_urlsafe(24)
        for raw in ("access_token=" + secret + "&limit=2",):
            for query in (raw, raw.encode()):
                with self.subTest(binary=isinstance(query, bytes)):
                    arguments = {"query_string": query, "count": 2}
                    original = copy.deepcopy(arguments)
                    record = logging.LogRecord(
                        "uvicorn.asgi",
                        5,
                        __file__,
                        1,
                        "%(query_string)s %(count)d",
                        (arguments,),
                        None,
                    )
                    QueryCredentialFilter().filter(record)
                    self.assertEqual(arguments, original)
                    self.assertFalse(
                        secret in record.getMessage(), "Mapping query credential leaked"
                    )
                    self.assertIn("limit=2", record.getMessage())
                    self.assertEqual(record.args["count"], 2)

    def test_trace_middleware_keeps_query_authentication_without_logging_token(self):
        issued = self.ok(
            self.client.post("/api/tokens", json={"name": "fixture", "scopes": ["read"]}), 201
        )
        secret = issued["token"]
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        logger = logging.getLogger("uvicorn.asgi")
        previous_level, previous_propagate = logger.level, logger.propagate
        logger.addHandler(handler)
        logger.setLevel(5)
        logger.propagate = False
        try:
            client = TestClient(
                MessageLoggerMiddleware(self.client.app), base_url="http://127.0.0.1"
            )
            for query_prefix in (
                "access_token=",
                "%61ccess_token=",
                "job_id=fixture&access_token=",
            ):
                with self.subTest(query_prefix=query_prefix):
                    stream.seek(0)
                    stream.truncate(0)
                    with client.websocket_connect(
                        "ws://127.0.0.1/api/v2/ws/jobs?" + query_prefix + secret
                    ) as ws:
                        self.assertEqual(ws.receive_json()["type"], "hello")
                    output = stream.getvalue()
                    self.assertIn("Started scope=", output)
                    self.assertIn("/api/v2/ws/jobs", output)
                    self.assertFalse(secret in output, "TRACE scope leaked query credential")
        finally:
            logger.removeHandler(handler)
            logger.setLevel(previous_level)
            logger.propagate = previous_propagate

    def test_trace_scope_filter_redacts_copy_without_mutating_application_scope(self):
        secret = secrets.token_urlsafe(24)
        for query_prefix in ("access_token=", "%61ccess_token=", "job_id=fixture&access_token="):
            with self.subTest(query_prefix=query_prefix):
                scope = {
                    "type": "websocket",
                    "path": "/api/v2/ws/jobs",
                    "raw_path": b"/api/v2/ws/jobs",
                    "query_string": (query_prefix + secret + "&limit=2").encode(),
                    "headers": [(b"host", b"127.0.0.1")],
                    "client": ("127.0.0.1", 1),
                }
                original = copy.deepcopy(scope)
                record = logging.LogRecord(
                    "uvicorn.asgi",
                    5,
                    __file__,
                    1,
                    "%s [%d] Started scope=%s",
                    ("127.0.0.1:1 - ASGI", 1, scope),
                    None,
                )
                QueryCredentialFilter().filter(record)
                self.assertTrue(scope == original, "Logging mutated application scope")
                self.assertTrue(secret.encode() in scope["query_string"])
                output = record.getMessage()
                self.assertFalse(secret in output, "TRACE scope leaked query credential")
                self.assertIn("<redacted>", output)
                self.assertIn("limit=2", output)

    def test_real_debug_handshake_keeps_bearer_usable_without_logging_it(self):
        issued = self.ok(
            self.client.post("/api/tokens", json={"name": "fixture", "scopes": ["read"]}), 201
        )
        secret = issued["token"]
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        logger = logging.getLogger("uvicorn.error")
        levels = {
            name: logging.getLogger(name).level
            for name in ("uvicorn.error", "uvicorn.access", "uvicorn.asgi")
        }
        logger.addHandler(handler)
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(
            uvicorn.Config(self.client.app, log_config=None, log_level="debug", lifespan="off")
        )
        thread = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 5
            while not server.started and thread.is_alive() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(server.started)

            async def handshake():
                async with connect(
                    f"ws://127.0.0.1:{port}/api/v2/ws/jobs",
                    extra_headers={"Authorization": "Bearer " + secret},
                ) as ws:
                    return json.loads(await ws.recv())["type"]

            self.assertEqual(asyncio.run(handshake()), "hello")
            output = stream.getvalue()
            self.assertIn("authorization: Bearer <redacted>", output)
            self.assertNotIn(secret, output)
        finally:
            server.should_exit = True
            thread.join(5)
            sock.close()
            logger.removeHandler(handler)
            for name, level in levels.items():
                logging.getLogger(name).setLevel(level)
        self.assertFalse(thread.is_alive())

    def test_debug_handshake_redacts_bearer_headers_with_split_log_arguments(self):
        secret = "synthetic-header-credential-fixture"
        for message, arguments in (
            ("< %s: %s", ("authorization", "Bearer " + secret)),
            ("< Authorization: Bearer %s", (secret,)),
            ("< AUTHORIZATION: bearer " + secret, ()),
        ):
            with self.subTest(message=message):
                record = logging.LogRecord(
                    "uvicorn.error", logging.DEBUG, __file__, 1, message, arguments, None
                )
                QueryCredentialFilter().filter(record)
                self.assertNotIn(secret, record.getMessage())
                self.assertIn("<redacted>", record.getMessage())

    def test_http_access_formatter_preserves_structured_arguments(self):
        secret = "synthetic-http-credential-fixture"
        record = logging.LogRecord(
            "uvicorn.access",
            logging.INFO,
            __file__,
            1,
            '%s - "%s %s HTTP/%s" %d',
            ("127.0.0.1:1", "GET", f"/api/v2/jobs?access_token={secret}&limit=2", "1.1", 200),
            None,
        )
        QueryCredentialFilter().filter(record)
        output = AccessFormatter("%(request_line)s %(status_code)s", use_colors=False).format(
            record
        )
        self.assertNotIn(secret, output)
        self.assertIn("access_token=<redacted>&limit=2", output)
        self.assertIn("200 OK", output)

    def test_default_uvicorn_accept_and_reject_logs_redact_query_credentials(self):
        async def app(scope, receive, send):
            pass

        config = uvicorn.Config(app, log_config=None)
        config.load()
        protocol = config.ws_protocol_class
        method = getattr(protocol, "asgi_send", None) or protocol.send
        secret = "synthetic-query-credential-fixture"
        for kind in ("websocket.accept", "websocket.http.response.start"):
            for parameter in ("access_token", "%61ccess_token"):
                with self.subTest(kind=kind, parameter=parameter):
                    writable = asyncio.Event()
                    writable.set()
                    scope = {
                        "path": "/api/v2/ws/jobs",
                        "raw_path": b"/api/v2/ws/jobs",
                        "query_string": f"job_id=fixture&{parameter}={secret}".encode(),
                        "client": ("127.0.0.1", 1),
                    }
                    state = SimpleNamespace(
                        logger=logging.getLogger("uvicorn.error"),
                        scope=scope,
                        handshake_started_event=asyncio.Event(),
                        closed_event=asyncio.Event(),
                        initial_response=None,
                        accepted_subprotocol=None,
                        extra_headers=[],
                        handshake_complete=False,
                        disconnected=False,
                        writable=writable,
                        default_headers=[],
                        response=SimpleNamespace(headers={"Date": "offline"}),
                        transport=SimpleNamespace(is_closing=lambda: True),
                    )
                    message = {"type": kind, "status": 403, "headers": []}
                    with self.assertLogs("uvicorn.error", level="INFO") as captured:
                        asyncio.run(method(state, message))
                    output = " ".join(captured.output)
                    self.assertIn("/api/v2/ws/jobs", output)
                    self.assertIn("job_id=fixture", output)
                    self.assertNotIn(secret, output)
                    self.assertIn(secret.encode(), scope["query_string"])

    def test_query_token_authentication_remains_usable(self):
        issued = self.ok(
            self.client.post("/api/tokens", json={"name": "fixture", "scopes": ["read"]}), 201
        )
        with self.client.websocket_connect(
            "ws://127.0.0.1/api/v2/ws/jobs?access_token=" + issued["token"]
        ) as ws:
            self.assertEqual(ws.receive_json()["type"], "hello")
