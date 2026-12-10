"""HTTPError cleanup must preserve process-control exceptions by identity."""

import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

from mio_server.llm import Client


class ControlledErrorBody:
    """Named filelike whose controlled failures never escape test cleanup."""

    name = "controlled-http-error-body"

    def __init__(self, *, read_error=None, close_error=None):
        self.read_error = read_error
        self.close_error = close_error
        self.read_calls = 0
        self.close_calls = 0
        self.closed = False

    def read(self, *args):
        self.read_calls += 1
        if self.read_error is not None:
            raise self.read_error
        return b'{"error":"fixture"}'

    def close(self):
        self.close_calls += 1
        self.closed = True
        if self.close_error is not None:
            raise self.close_error

    def disarm(self):
        self.read_error = self.close_error = None


class LlmControlExceptionTests(unittest.TestCase):
    def _exercise(self, *, download=False, read_error=None, close_error=None):
        body = ControlledErrorBody(read_error=read_error, close_error=close_error)
        error = urllib.error.HTTPError(
            "http://127.0.0.1/fixture", 500, "synthetic upstream failure", {}, body
        )
        client = Client("http://127.0.0.1", retries=0, pace=0)
        caught = None
        try:
            # Only the actual urllib opener is replaced; the HTTPError, body, adapter,
            # operation context, normalization and cleanup all execute normally.
            with patch.object(urllib.request.OpenerDirector, "open", side_effect=error) as opened:
                try:
                    if download:
                        client.download("http://127.0.0.1/fixture.png")
                    else:
                        client._post("/chat/completions", {}, 5)
                except BaseException as exc:
                    # Deliberately recover KeyboardInterrupt/SystemExit inside the test.
                    caught = exc
                production_close_calls = body.close_calls
                production_read_calls = body.read_calls
                open_calls = opened.call_count
        finally:
            # Destructor/finalizer cleanup must never emit a second control exception.
            body.disarm()
            error.close()
        self.assertGreaterEqual(production_close_calls, 1, "Error response close was not attempted")
        self.assertTrue(body.closed)
        if not download:
            self.assertEqual(production_read_calls, 1)
        expected = (
            read_error if isinstance(read_error, (KeyboardInterrupt, SystemExit)) else close_error
        )
        self.assertTrue(
            caught is expected, "Original process-control exception was swallowed/replaced"
        )
        self.assertEqual(open_calls, 1, "Process-control exception triggered a retry")

    def test_post_preserves_read_control_exception_and_closes_response(self):
        for kind in (KeyboardInterrupt, SystemExit):
            with self.subTest(control=kind.__name__):
                self._exercise(read_error=kind("synthetic control"))

    def test_post_preserves_close_control_exception(self):
        for kind in (KeyboardInterrupt, SystemExit):
            with self.subTest(control=kind.__name__):
                self._exercise(close_error=kind("synthetic control"))

    def test_post_read_control_is_not_overwritten_by_ordinary_close_failure(self):
        for kind in (KeyboardInterrupt, SystemExit):
            with self.subTest(control=kind.__name__):
                self._exercise(
                    read_error=kind("synthetic control"), close_error=OSError("synthetic close")
                )

    def test_download_preserves_close_control_exception_without_retry(self):
        for kind in (KeyboardInterrupt, SystemExit):
            with self.subTest(control=kind.__name__):
                self._exercise(download=True, close_error=kind("synthetic control"))
