"""A busy transport must not postpone the caller's timeout/cancellation checks."""

import json
import socket
import unittest
from unittest.mock import patch

from mio_server.comfy.client import ComfyClient, ComfyError
from mio_server.comfy.ws import OP_CONT, OP_PING, OP_TEXT, WebSocket, encode_frame


class DripSocket:
    def __init__(self, chunks, clock, on_read=lambda: None):
        self.chunks = iter(chunks)
        self.clock = clock
        self.on_read = on_read
        self.timeout = 5.0
        self.reads = []

    def recv(self, _size):
        self.reads.append((self.clock[0], self.timeout))
        self.clock[0] += 1
        self.on_read()
        return next(self.chunks, b"")

    def sendall(self, _data):
        pass

    def gettimeout(self):
        return self.timeout

    def settimeout(self, value):
        self.timeout = value

    def fileno(self):
        return 1


class WebSocketDeadlineTests(unittest.TestCase):
    def test_connection_consumes_the_handshake_budget_before_send(self):
        clock = [0.0]
        sock = DripSocket([], clock)
        sock.closed = False
        sock.close = lambda: setattr(sock, "closed", True)

        def connect(*_args, **_kwargs):
            clock[0] = 4.0
            return sock

        with (
            patch("time.monotonic", side_effect=lambda: clock[0]),
            patch("socket.create_connection", side_effect=connect),
            patch.object(sock, "sendall") as send,
        ):
            with self.assertRaises(TimeoutError):
                WebSocket("ws://127.0.0.1/ws", timeout=3)
        send.assert_not_called()
        self.assertTrue(sock.closed)

    def test_drip_handshake_has_one_deadline_and_closes_on_timeout(self):
        clock = [0.0]
        sock = DripSocket([b"X"] * 20, clock)
        sock.closed = False
        sock.close = lambda: setattr(sock, "closed", True)
        with (
            patch("time.monotonic", side_effect=lambda: clock[0]),
            patch("socket.create_connection", return_value=sock),
        ):
            with self.assertRaises(TimeoutError):
                WebSocket("ws://127.0.0.1/ws", timeout=3)
        self.assertLessEqual(len(sock.reads), 3)
        self.assertTrue(sock.closed)

    def test_already_cancelled_run_never_connects_or_submits(self):
        client = ComfyClient()
        with (
            patch("mio_server.comfy.client.WebSocket") as connect,
            patch.object(client, "queue_prompt") as submit,
        ):
            with self.assertRaises(ComfyError) as caught:
                client.run({}, cancelled=lambda: True)
        self.assertEqual(caught.exception.kind, "canceled")
        connect.assert_not_called()
        submit.assert_not_called()

    def websocket(self, chunks, clock, on_read=lambda: None):
        ws = WebSocket.__new__(WebSocket)
        ws.sock = DripSocket(chunks, clock, on_read)
        ws._buf, ws._message_op, ws._parts = bytearray(), None, []
        return ws

    def test_control_frames_and_drip_bytes_yield_at_read_deadline(self):
        for chunks in (
            [encode_frame(OP_PING, b"", mask=False)] * 20
            + [encode_frame(OP_TEXT, b"done", mask=False)],
            [bytes([value]) for value in encode_frame(OP_TEXT, b"x" * 20, mask=False)],
            [encode_frame(OP_TEXT, b"first", mask=False, fin=False)]
            + [encode_frame(OP_CONT, b"next", mask=False, fin=False)] * 20,
        ):
            with self.subTest(chunks=chunks):
                clock = [0.0]
                ws = self.websocket(chunks, clock)
                with patch("time.monotonic", side_effect=lambda: clock[0]):
                    with self.assertRaises(TimeoutError):
                        ws.recv()
                self.assertLessEqual(clock[0], 5)
                self.assertTrue(all(start + budget <= 5 for start, budget in ws.sock.reads))
                self.assertEqual(ws.sock.gettimeout(), 5)

    def test_cancel_during_continuous_control_frames_is_observed(self):
        clock, canceled = [0.0], [False]
        success = json.dumps({"type": "execution_success", "data": {"prompt_id": "p"}}).encode()
        ws = self.websocket(
            [encode_frame(OP_PING, b"", mask=False)] * 20
            + [encode_frame(OP_TEXT, success, mask=False)],
            clock,
            lambda: canceled.__setitem__(0, True),
        )
        client = ComfyClient()
        client._cancelled = lambda: canceled[0]
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            with self.assertRaises(ComfyError) as caught:
                client._follow(ws, "p", 0, 100, {}, [], lambda _event: None)
        self.assertEqual(caught.exception.kind, "canceled")
        self.assertLessEqual(clock[0], 5)

    def test_late_complete_message_does_not_bypass_overall_timeout(self):
        clock = [0.0]
        success = json.dumps({"type": "execution_success", "data": {"prompt_id": "p"}})

        class LateMessage:
            def settimeout(self, _timeout):
                pass

            def recv(self):
                clock[0] = 6
                return success

        client = ComfyClient()
        client._cancelled = lambda: False
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            with self.assertRaises(TimeoutError):
                client._follow(LateMessage(), "p", 0, 5, {}, [], lambda _event: None)

    def test_cancel_as_completion_arrives_is_not_accepted_as_success(self):
        canceled = [False]
        for kind, data in (("execution_success", {}), ("executing", {"node": None})):
            with self.subTest(kind=kind):

                class LateMessage:
                    def settimeout(self, _timeout):
                        pass

                    def recv(self):
                        canceled[0] = True
                        return json.dumps({"type": kind, "data": {"prompt_id": "p", **data}})

                canceled[0] = False
                client = ComfyClient()
                client._cancelled = lambda: canceled[0]
                with self.assertRaises(ComfyError) as caught:
                    client._follow(LateMessage(), "p", 0, float("inf"), {}, [], lambda _event: None)
                self.assertEqual(caught.exception.kind, "canceled")

    def test_nonblocking_receive_reads_both_buffered_and_socket_ready_frames(self):
        for buffered in (True, False):
            with self.subTest(buffered=buffered):
                receiving, sending = socket.socketpair()
                self.addCleanup(receiving.close)
                self.addCleanup(sending.close)
                ws = WebSocket.__new__(WebSocket)
                ws.sock = receiving
                ws._buf, ws._message_op, ws._parts = bytearray(), None, []
                frame = encode_frame(OP_TEXT, b"ready", mask=False)
                if buffered:
                    ws._buf.extend(frame)
                else:
                    sending.sendall(frame)
                ws.settimeout(0)
                self.assertEqual(ws.recv(), "ready")
                self.assertEqual(ws.sock.gettimeout(), 0)

    def test_partial_frame_is_preserved_after_deadline(self):
        clock = [0.0]
        frame = encode_frame(OP_TEXT, b"abcdef", mask=False)
        ws = self.websocket([bytes([value]) for value in frame], clock)
        with patch("time.monotonic", side_effect=lambda: clock[0]):
            with self.assertRaises(socket.timeout):
                ws.recv()
            self.assertTrue(ws._buf)
            self.assertEqual(ws.recv(), "abcdef")
