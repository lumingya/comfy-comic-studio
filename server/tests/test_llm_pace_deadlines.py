"""Pacing contention must not retain expired or canceled HTTP workers."""

import threading
import time
import unittest
from unittest.mock import Mock, patch

from mio_server import http_operation as HTTP
from mio_server.llm import Client
from mio_server.pipeline import cloud_request as CR
from mio_server.pipeline.providers import ImageChannel, build
from mio_server.settings import AppSettings, LLMSettings, llm_factory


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
        client._pacing.last_request = time.monotonic()
        lock = client._pacing.lock = ObservedLock()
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
        client._pacing.last_request = time.monotonic()
        with self.assertRaises(HTTP.HttpStopped):
            with HTTP.operation(0.05):
                client._wait_turn()
        acquired = client._pacing.lock.acquire(blocking=False)
        if acquired:
            client._pacing.lock.release()
        self.assertTrue(acquired, "Expired pacing wait retained its lock")


class SharedPaceTests(unittest.TestCase):
    def assert_spaced(self, clients, expected):
        clock = [100.0]
        admitted = []

        def wait(delay):
            clock[0] += delay

        with (
            patch("mio_server.llm.time.monotonic", side_effect=lambda: clock[0]),
            patch.object(HTTP, "wait", side_effect=wait),
        ):
            for client in clients:
                client._wait_turn()
                admitted.append(clock[0])
        self.assertEqual(admitted, expected)

    def test_bound_requests_and_original_share_admission_time(self):
        client = Client(pace=2)
        request = CR.freeze_request(client, {"prompt": "fixture"}, models=("first",))
        first, second = CR.bind_request(client, request), CR.bind_request(client, request)
        self.assert_spaced([first, second, client], [100, 102, 104])
        self.assertEqual(client._pacing.last_request, 104)

    def test_factory_clients_and_channel_copies_share_workspace_pace(self):
        store = Mock()
        store.get_doc.return_value = AppSettings(
            llm=LLMSettings(pace=2, api_key="fixture-old", image_models=["old"])
        )
        factory = llm_factory(store)
        first = factory()
        channel = ImageChannel(
            id="fixture",
            kind="chat_image",
            base_url="https://fixture.invalid/v1",
            api_key="fixture-channel",
            model="channel-model",
        )
        backend = build(channel, factory)
        request = CR.freeze_request(backend, {"prompt": "fixture"})
        bound = CR.bind_request(backend, request)
        store.get_doc.return_value = AppSettings(
            llm=LLMSettings(pace=3, api_key="fixture-new", image_models=["new"])
        )
        second = factory()
        self.assertIsNot(first, second)
        self.assertEqual((first.api_key, second.api_key), ("fixture-old", "fixture-new"))
        self.assertEqual((first.image_models, second.image_models), (("old",), ("new",)))
        self.assertEqual(
            (bound.api_key, bound.image_models), ("fixture-channel", ("channel-model",))
        )
        self.assertEqual(first.base_url, second.base_url)
        self.assertNotEqual(bound.base_url, first.base_url)
        # Current configuration controls the next interval, including after a hot update.
        self.assert_spaced([first, bound, second], [100, 102, 105])
