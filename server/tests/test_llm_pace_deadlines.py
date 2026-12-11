"""Pacing contention must not retain expired or canceled HTTP workers."""

import threading
import time
import unittest
from unittest.mock import patch

from mio_server import http_operation as HTTP
from mio_server.llm import Client


class ObservedLock:
    def __init__(self):
        self.lock = threading.Lock()
        self.attempted = threading.Event()

    def acquire(self, *args, **kwargs):
        self.attempted.set()
        return self.lock.acquire(*args, **kwargs)

    def release(self):
        self.lock.release()

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *args):
        self.release()


class PaceDeadlineTests(unittest.TestCase):
    def check_contention(self, *, cancel):
        client = Client(pace=60)
        client._last_request = time.monotonic()
        lock = client._pace_lock = ObservedLock()
        lock.lock.acquire()
        canceled, done = threading.Event(), threading.Event()
        outcome = []

        def invoke():
            try:
                with HTTP.operation(5 if cancel else 0.05, cancel=canceled):
                    client._wait_turn()
            except BaseException as exc:
                outcome.append(exc)
            finally:
                done.set()

        worker = threading.Thread(target=invoke)
        with patch.object(client._opener, "open") as open_http:
            worker.start()
            try:
                attempted = lock.attempted.wait(1)
                if cancel:
                    canceled.set()
                stopped_while_contended = done.wait(0.5)
            finally:
                # Always unblock and join a failing implementation before assertions.
                lock.release()
                worker.join(1)
            self.assertFalse(worker.is_alive())
            self.assertTrue(attempted)
            self.assertTrue(stopped_while_contended, "Worker waited for the pacing lock owner")
            self.assertEqual(len(outcome), 1)
            self.assertIsInstance(outcome[0], HTTP.HttpStopped)
            self.assertEqual(outcome[0].cancelled, cancel)
            open_http.assert_not_called()
        self.assertTrue(lock.lock.acquire(blocking=False), "Pacing lock was not released")
        lock.release()

    def test_deadline_exits_before_contended_pacing_lock_is_released(self):
        self.check_contention(cancel=False)

    def test_cancel_exits_before_contended_pacing_lock_is_released(self):
        self.check_contention(cancel=True)

    def test_deadline_releases_owned_pacing_lock(self):
        client = Client(pace=60)
        client._last_request = time.monotonic()
        with self.assertRaises(HTTP.HttpStopped):
            with HTTP.operation(0.05):
                client._wait_turn()
        acquired = client._pace_lock.acquire(blocking=False)
        if acquired:
            client._pace_lock.release()
        self.assertTrue(acquired, "Expired pacing wait retained its lock")
