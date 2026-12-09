"""The supported query-token handshake must not retain credentials in server logs."""

import asyncio
import logging
from types import SimpleNamespace

import uvicorn
from uvicorn.logging import AccessFormatter

from mio_server.log_privacy import QueryCredentialFilter

from .api_harness import ApiCase


class WebSocketLogPrivacyTests(ApiCase):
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
