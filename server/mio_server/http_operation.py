"""Bound connected HTTP exchanges without abandoning the calling worker.

The abort handle duplicates TCP before TLS/HTTP buffering takes ownership. Shutdown wakes
the original reader; the worker still owns all response cleanup and resource-pool release.
Synchronous DNS and a connection not yet established retain their transport timeout.
"""

from __future__ import annotations

import errno
import http.client
import logging
import math
import socket
import threading
import time
import urllib.request
from contextlib import contextmanager
from contextvars import ContextVar

log = logging.getLogger("mio.http")
_current = ContextVar("http_operation", default=None)


class HttpStopped(TimeoutError):
    def __init__(self, message, *, cancelled=False):
        super().__init__(message)
        self.cancelled = cancelled


class Operation:
    def __init__(self, timeout, cancel, parent):
        if timeout is not None and (not math.isfinite(timeout) or timeout <= 0):
            raise ValueError("HTTP timeout must be finite and positive")
        self.deadline = time.monotonic() + timeout if timeout is not None else math.inf
        if parent is not None:
            self.deadline = min(self.deadline, parent.deadline)
        self.cancel = cancel if cancel is not None else parent.cancel if parent else None
        self.lock = threading.Lock()
        self.done = threading.Event()
        self.reason = None
        self.cancelled = False
        self.handles = []
        self.watcher = None

    def check(self):
        with self.lock:
            if self.reason is None:
                if self.cancel is not None and (
                    self.cancel() if callable(self.cancel) else self.cancel.is_set()
                ):
                    self.cancelled = True
                    self.reason = "HTTP operation canceled"
                elif time.monotonic() >= self.deadline:
                    self.reason = "HTTP operation deadline exceeded"
            reason = self.reason
        if reason is not None:
            raise HttpStopped(reason, cancelled=self.cancelled)

    def watch(self, sock):
        handle = sock.dup()
        with self.lock:
            self.handles.append(handle)
            if self.reason is not None:
                self._abort(handle)
            if self.watcher is None:
                self.watcher = threading.Thread(target=self._supervise, name="mio-http-deadline")
                self.watcher.start()

    @staticmethod
    def _abort(handle):
        try:
            handle.shutdown(socket.SHUT_RDWR)
        except OSError as exc:
            # Peer/transport cleanup may already have disconnected it.
            if exc.errno not in (errno.ENOTCONN, errno.EBADF, errno.EINVAL):
                log.warning("HTTP abort failed (%s)", type(exc).__name__)

    def _supervise(self):
        while not self.done.wait(0.02):
            try:
                self.check()
            except HttpStopped:
                with self.lock:
                    for handle in self.handles:
                        self._abort(handle)
                return

    def close(self):
        self.done.set()
        if self.watcher is not None:
            self.watcher.join()
        with self.lock:
            for handle in self.handles:
                handle.close()
            self.handles.clear()


@contextmanager
def operation(timeout=None, *, cancel=None, inherit=True):
    budget = Operation(timeout, cancel, _current.get() if inherit else None)
    token = _current.set(budget)
    try:
        budget.check()
        try:
            yield budget
        except Exception:
            budget.check()
            raise
        budget.check()
    finally:
        budget.close()
        _current.reset(token)


def wait(seconds):
    budget = _current.get()
    if budget is None:
        time.sleep(seconds)
        return
    if budget.cancel is None:
        budget.check()
        time.sleep(min(seconds, max(0, budget.deadline - time.monotonic())))
        budget.check()
        return
    end = time.monotonic() + seconds
    while True:
        budget.check()
        delay = min(end, budget.deadline) - time.monotonic()
        if delay <= 0:
            budget.check()
            return
        time.sleep(min(delay, 0.02))


def check():
    budget = _current.get()
    if budget is not None:
        budget.check()


def _watch(sock):
    budget = _current.get()
    if budget is not None:
        budget.watch(sock)


class _Connection:
    def connect(self):
        create = self._create_connection

        def connected(*args, **kwargs):
            sock = create(*args, **kwargs)
            try:
                _watch(sock)
            except BaseException:
                sock.close()
                raise
            return sock

        self._create_connection = connected
        try:
            super().connect()
        finally:
            self._create_connection = create


class _HTTPConnection(_Connection, http.client.HTTPConnection):
    pass


class _HTTPSConnection(_Connection, http.client.HTTPSConnection):
    pass


class HTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_HTTPConnection, req)


class HTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_HTTPSConnection, req, context=self._context)


class _NetworkBackend:
    def __init__(self, backend):
        self.backend = backend

    def __getattr__(self, name):
        return getattr(self.backend, name)

    def _connected(self, stream):
        try:
            _watch(stream.get_extra_info("socket"))
        except BaseException:
            stream.close()
            raise
        return stream

    def connect_tcp(self, *args, **kwargs):
        return self._connected(self.backend.connect_tcp(*args, **kwargs))

    def connect_unix_socket(self, *args, **kwargs):
        return self._connected(self.backend.connect_unix_socket(*args, **kwargs))


def watch_httpx(client):
    """Decorate the pools HTTPX created, preserving environment proxy routing and TLS.

    HTTPX exposes custom transports but no network-backend argument. This small adapter
    uses the installed HTTPTransport pool seam; arbitrary injected transports are untouched.
    """
    import httpx

    transports = {id(value): value for value in [client._transport, *client._mounts.values()]}
    for transport in transports.values():
        if isinstance(transport, httpx.HTTPTransport):
            pool = transport._pool
            pool._network_backend = _NetworkBackend(pool._network_backend)
    return client
