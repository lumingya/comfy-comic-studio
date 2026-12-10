"""The real module entry point must exclude installation before mutable imports."""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import unittest
import venv

from mio_server.update import verify_manifest
from mio_server.update.recovery import host

from . import test_launchers as launcher_tools
from . import test_review_update_recovery as fixture
from .test_update import ROOT, TRUSTED


class StartupImportLeaseTests(unittest.TestCase):
    setUp = fixture.UpdateRecoveryTests.setUp
    program = fixture.UpdateRecoveryTests.program
    stage = fixture.UpdateRecoveryTests.stage

    @unittest.skipUnless(os.name == "nt", "real Windows batch exit propagation")
    def test_batch_preserves_application_exit_code_and_arguments(self):
        venv.EnvBuilder(with_pip=False).create(self.root / ".venv")
        shutil.copy2(
            ROOT / "server/mio_server/__main__.py",
            self.root / "server/mio_server/__main__.py",
        )
        (self.root / "server/uvicorn.py").write_text("", encoding="utf-8")
        (self.root / "server/mio_server/update/manifest.py").write_text(
            "def verify_manifest(*args):\n    raise AssertionError('no pending update')\n",
            encoding="utf-8",
        )
        instrumentation = self.base / "exit-instrumentation"
        instrumentation.mkdir()
        marker = self.base / "application-args.json"
        (instrumentation / "sitecustomize.py").write_text(
            "import importlib.abc, json, sys\nfrom pathlib import Path\n"
            "class Probe(importlib.abc.MetaPathFinder):\n"
            "    def find_spec(self, fullname, path=None, target=None):\n"
            "        if fullname == 'mio_server.api':\n"
            f"            Path({str(marker)!r}).write_text(json.dumps(sys.argv[1:]))\n"
            "            raise SystemExit(7)\n"
            "sys.meta_path.insert(0, Probe())\n",
            encoding="utf-8",
        )
        args = ["--data", str(self.base / "数据 & ! (x)"), "--port", "8791"]
        commands = {
            "host": [sys.executable, str(self.root / "mio_update_bootstrap.py"), "serve"],
            "module": [sys.executable, "-m", "mio_server"],
            "batch": [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", ".\\start.bat"],
        }
        for kind, command in commands.items():
            with self.subTest(entry=kind):
                marker.unlink(missing_ok=True)
                code, output = launcher_tools.run_captured(
                    [*command, *args],
                    cwd=self.root if kind == "batch" else self.root / "server",
                    env={
                        **os.environ,
                        "PYTHONPATH": str(instrumentation),
                        "PYTHONUTF8": "1",
                        "PYTHONDONTWRITEBYTECODE": "1",
                        "MIO_NO_PAUSE": "1",
                    },
                    timeout=30,
                )
                self.assertTrue(marker.exists(), output)
                self.assertEqual(
                    json.loads(marker.read_text(encoding="utf-8")),
                    (["--open"] if kind == "batch" else []) + args,
                )
                self.assertEqual(code, 7, output)

    def test_pending_install_is_rejected_during_entry_import(self):
        # Use the actual entry point, not the fixture's synthetic __main__.
        shutil.copytree(
            ROOT / "server/mio_server",
            self.root / "server/mio_server",
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns("__pycache__", "data"),
        )
        self.stage()
        revision = os.environ.get("MIO_STARTUP_TEST_REVISION")
        if revision:
            for name in ("server/mio_server/__main__.py", "mio_update_bootstrap.py"):
                (self.root / name).write_bytes(
                    subprocess.check_output(["git", "show", f"{revision}:{name}"], cwd=ROOT)
                )
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(20)
            port = listener.getsockname()[1]
            instrumentation = self.base / "instrumentation"
            instrumentation.mkdir()
            (instrumentation / "sitecustomize.py").write_text(
                "import importlib.abc, json, os, socket, sys\n"
                "class Pause(importlib.abc.MetaPathFinder):\n"
                "    def find_spec(self, fullname, path=None, target=None):\n"
                "        if fullname == 'mio_server.api':\n"
                f"            with socket.create_connection(('127.0.0.1', {port}), 20) as s:\n"
                "                host = sys.modules.get('mio_update_bootstrap')\n"
                "                serving = bool(host and getattr(host, 'serving', lambda p: False)"
                f"({str(self.root)!r}))\n"
                "                s.sendall(json.dumps({'pid': os.getpid(), 'serving': serving})"
                ".encode() + b'\\n')\n"
                "                assert s.recv(1) == b'R'\n"
                "            raise SystemExit(0)\n"
                "sys.meta_path.insert(0, Pause())\n",
                encoding="utf-8",
            )
            process = subprocess.Popen(
                [sys.executable, "-B", "-m", "mio_server"],
                cwd=self.root / "server",
                env={
                    **os.environ,
                    "PYTHONUTF8": "1",
                    "PYTHONPATH": str(instrumentation),
                    "PYTHONDONTWRITEBYTECODE": "1",
                },
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                **(
                    {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
                    if os.name == "nt"
                    else {"start_new_session": True}
                ),
            )
            try:
                connection, _ = listener.accept()
                with connection:
                    connection.settimeout(20)
                    with connection.makefile("rb") as reader:
                        intercepted = json.loads(reader.readline())
                    try:
                        with self.assertRaises(host.BusyError):
                            host.apply_pending(
                                self.root, self.data, lambda raw: verify_manifest(raw, TRUSTED)
                            )
                        self.assertNotEqual(intercepted["pid"], process.pid)
                        self.assertTrue(intercepted["serving"])
                    finally:
                        connection.sendall(b"R")
                output, _ = process.communicate(timeout=20)
                self.assertEqual(process.returncode, 0, output)
            finally:
                try:
                    process.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    launcher_tools.terminate_process_tree(process)
                    process.communicate(timeout=20)
