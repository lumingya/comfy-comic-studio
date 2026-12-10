"""Offline initial launcher bootstrap must exclude every other installer."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import unittest
import venv

from mio_server.update.recovery import host

from . import test_review_update_recovery as recovery_fixture


class InitialBootstrapLeaseTests(unittest.TestCase):
    setUp = recovery_fixture.UpdateRecoveryTests.setUp
    program = recovery_fixture.UpdateRecoveryTests.program

    def test_failed_bootstrap_host_returns_nonzero(self):
        (self.root / "server/bootstrap.py").write_text("raise SystemExit(7)\n", encoding="utf-8")
        result = subprocess.run(
            [sys.executable, str(self.root / "mio_update_bootstrap.py"), "bootstrap"],
            cwd=self.root,
            capture_output=True,
            timeout=20,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_failed_initial_bootstrap_never_starts_server(self):
        venv.EnvBuilder(with_pip=False).create(self.root / ".venv")
        (self.root / "server/bootstrap.py").write_text("raise SystemExit(7)\n", encoding="utf-8")
        (self.root / "server/mio_server/update/manifest.py").write_text(
            "def verify_manifest(*args):\n    raise AssertionError('no pending update')\n",
            encoding="utf-8",
        )
        marker = self.root / "server-started"
        (self.root / "server/mio_server/__main__.py").write_text(
            f"from pathlib import Path\nPath({str(marker)!r}).touch()\n",
            encoding="utf-8",
        )
        command = (
            [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", ".\\start.bat"]
            if os.name == "nt"
            else ["sh", "./start.sh"]
        )
        result = subprocess.run(
            command,
            cwd=self.root,
            env={**os.environ, "PYTHONUTF8": "1", "MIO_NO_PAUSE": "1"},
            capture_output=True,
            timeout=30,
        )
        self.assertFalse(marker.exists(), result.stdout + result.stderr)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_launcher_initial_bootstrap_holds_installation_lease(self):
        venv.EnvBuilder(with_pip=False).create(self.root / ".venv")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(20)
            port = listener.getsockname()[1]
            (self.root / "server/bootstrap.py").write_text(
                "import os, socket\n"
                "from pathlib import Path\n"
                f"with socket.create_connection(('127.0.0.1', {port}), timeout=20) as s:\n"
                "    s.sendall(b'bootstrap-ready')\n"
                "    assert s.recv(1) == b'R'\n"
                "assert os.environ.get('MIO_SKIP_WEB_BUILD') != '1'\n"
                "Path('.venv/initial-bootstrap-finished').touch()\n",
                encoding="utf-8",
            )
            command = (
                [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", ".\\start.bat"]
                if os.name == "nt"
                else ["sh", "./start.sh"]
            )
            process = subprocess.Popen(
                [*command, "--check", "--data", str(self.data)],
                cwd=self.root,
                env={**os.environ, "PYTHONUTF8": "1", "MIO_NO_PAUSE": "1"},
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
            try:
                connection, _ = listener.accept()
                with connection:
                    connection.settimeout(20)
                    self.assertEqual(connection.recv(64), b"bootstrap-ready")
                    try:
                        # Actual OS lease contention, while the child is explicitly parked.
                        with self.assertRaises(host.BusyError):
                            with host.installation_lease(self.root):
                                pass
                    finally:
                        connection.sendall(b"R")
                output, _ = process.communicate(timeout=30)
                self.assertEqual(process.returncode, 0, output.decode("utf-8", errors="replace"))
                self.assertTrue((self.root / ".venv/initial-bootstrap-finished").exists())
                with host.installation_lease(self.root):
                    pass
            finally:
                if process.poll() is None:
                    process.kill()
                process.communicate(timeout=30)
