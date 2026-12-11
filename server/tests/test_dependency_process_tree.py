"""A killed dependency bootstrap must not leave installer-using descendants."""

from __future__ import annotations

import hashlib
import json
import os
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path

from mio_server.update.recovery import host

from . import test_launchers as launcher_tools
from . import test_review_update_recovery as fixture


class DependencyProcessTreeTests(unittest.TestCase):
    setUp = fixture.UpdateRecoveryTests.setUp
    program = fixture.UpdateRecoveryTests.program

    def test_guardian_rejects_direct_invocation_without_active_marker(self):
        bootstrap = self.root / "server/bootstrap.py"
        marker = self.root / "guardian-ran"
        bootstrap.write_text(
            f"from pathlib import Path\nPath({str(marker)!r}).touch()\n", encoding="utf-8"
        )
        with self.assertRaises(host.DependencyUncertainError):
            host._dependency_guardian(self.root, "no-active-attempt", "bootstrap")
        self.assertFalse(marker.exists())

    def test_guardian_rejects_active_attempt_without_inherited_leases(self):
        marker = self.root / "guardian-ran"
        (self.root / "server/bootstrap.py").write_text(
            f"from pathlib import Path\nPath({str(marker)!r}).touch()\n", encoding="utf-8"
        )
        with host.installation_lease(self.root), host._runtime_exclusive(self.root):
            record = self.root / ".mio-update/dependency-active.json"
            original = json.dumps({"schema": 1, "attempt": "live-attempt", "root": str(self.root)})
            record.write_text(original, encoding="utf-8")
            result = subprocess.run(
                [
                    sys.executable,
                    str(self.root / "mio_update_bootstrap.py"),
                    "__dependency_guardian",
                    "live-attempt",
                    "bootstrap",
                ],
                cwd=self.root,
                capture_output=True,
                input=b"",
                timeout=10,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(marker.exists(), "unleased guardian ran the installer")
            self.assertEqual(record.read_text(encoding="utf-8"), original)

    def test_guardian_requires_parent_secret_and_matching_operation(self):
        marker = self.root / "guardian-ran"
        (self.root / "server/bootstrap.py").write_text(
            f"from pathlib import Path\nPath({str(marker)!r}).touch()\n", encoding="utf-8"
        )
        secret = os.urandom(32)
        with host.installation_lease(self.root), host._runtime_exclusive(self.root):
            record = self.root / ".mio-update/dependency-active.json"
            original = json.dumps(
                {
                    "schema": 2,
                    "attempt": "live-attempt",
                    "root": str(self.root),
                    "kind": "bootstrap",
                    "authorization": hashlib.sha256(secret).hexdigest(),
                }
            )
            record.write_text(original, encoding="utf-8")
            for supplied, kind in (
                (b"", "bootstrap"),
                (b"wrong", "bootstrap"),
                (bytes(32), "bootstrap"),
                (secret + b"extra", "bootstrap"),
                (secret, "venv"),
            ):
                with self.subTest(size=len(supplied), kind=kind):
                    result = subprocess.run(
                        [
                            sys.executable,
                            str(self.root / "mio_update_bootstrap.py"),
                            "__dependency_guardian",
                            "live-attempt",
                            kind,
                        ],
                        cwd=self.root,
                        input=supplied,
                        capture_output=True,
                        timeout=10,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(marker.exists())
                    self.assertFalse((self.root / ".venv").exists())
                    self.assertEqual(record.read_text(encoding="utf-8"), original)

    def test_guardian_preserves_replaced_marker_after_installer_finishes(self):
        process = self.start_held_prepare()
        try:
            record = self.root / ".mio-update/dependency-active.json"
            original = json.loads(record.read_text(encoding="utf-8"))
            original["authorization"] = "0" * 64
            replacement = json.dumps(original)
            record.write_text(replacement, encoding="utf-8")
            (self.root / "held-release").touch()
            process.wait(timeout=10)
            self.assertNotEqual(process.returncode, 0)
            self.assertEqual(record.read_text(encoding="utf-8"), replacement)
        finally:
            self.clean_held_prepare(process)

    @unittest.skipUnless(os.name == "nt", "real Windows launcher venv bootstrap")
    def test_active_dependency_marker_prevents_initial_venv_creation(self):
        active = self.root / ".mio-update/dependency-active.json"
        active.parent.mkdir()
        original = json.dumps({"schema": 1, "attempt": "fixture-active", "root": str(self.root)})
        active.write_text(original, encoding="utf-8")
        marker = self.root / "bootstrap-started"
        (self.root / "server/bootstrap.py").write_text(
            f"from pathlib import Path\nPath({str(marker)!r}).touch()\n", encoding="utf-8"
        )
        code, output = launcher_tools.run_captured(
            [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", ".\\start.bat"],
            cwd=self.root,
            env={
                **os.environ,
                "PYTHONUTF8": "1",
                "MIO_NO_PAUSE": "1",
                "PIP_NO_INDEX": "1",
                "PYTHONDONTWRITEBYTECODE": "1",
            },
            timeout=90,
        )
        self.assertNotEqual(code, 0, output)
        self.assertFalse(marker.exists(), output)
        self.assertEqual(active.read_text(encoding="utf-8"), original)
        self.assertFalse((self.root / ".venv").exists(), output)

    def wait_for(self, path: Path) -> None:
        deadline = time.monotonic() + 20
        while not path.exists():
            if time.monotonic() >= deadline:
                self.fail(f"timed out waiting for fixture marker: {path.name}")
            time.sleep(0.02)

    @staticmethod
    def process_alive(pid: int) -> bool:
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes

            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel.OpenProcess.restype = wintypes.HANDLE
            kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel.CloseHandle.argtypes = [wintypes.HANDLE]
            handle = kernel.OpenProcess(0x100000, False, pid)
            if not handle:
                return False
            try:
                return kernel.WaitForSingleObject(handle, 0) == 258
            finally:
                kernel.CloseHandle(handle)
        if os.name == "posix":
            status = Path(f"/proc/{pid}/stat")
            if status.exists() and status.read_text(encoding="ascii").split()[2] == "Z":
                return False
        try:
            os.kill(pid, 0)
        except OSError:
            return False
        return True

    def stop_fixture_process(self, pid: int) -> None:
        if self.process_alive(pid):
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                # A released fixture may be in the Windows exit transition.
                pass
            deadline = time.monotonic() + 3
            while self.process_alive(pid) and time.monotonic() < deadline:
                time.sleep(0.02)
            if self.process_alive(pid):
                os.kill(pid, getattr(signal, "SIGKILL", signal.SIGTERM))
            self.assertFalse(self.process_alive(pid), "fixture process survived cleanup")

    def test_host_failure_terminates_bootstrap_descendants(self):
        intermediate = self.root / "intermediate.py"
        grandchild = self.root / "grandchild.py"
        intermediate.write_text(
            "import subprocess, sys, time\nfrom pathlib import Path\n"
            "root=Path(sys.argv[1])\n"
            "child=subprocess.Popen([sys.executable, str(root/'grandchild.py'), str(root)])\n"
            "(root/'intermediate.pid').write_text(str(__import__('os').getpid()))\n"
            "(root/'grandchild.pid').write_text(str(child.pid))\n"
            "while not (root/'grandchild-ready').exists(): time.sleep(.01)\n"
            "(root/'intermediate-ready').touch()\n"
            "while not (root/'release').exists(): time.sleep(.02)\n",
            encoding="utf-8",
        )
        grandchild.write_text(
            "import sys, time\nfrom pathlib import Path\n"
            "root=Path(sys.argv[1])\n(root/'grandchild-ready').touch()\n"
            "while not (root/'release').exists():\n"
            " (root/'alive').write_text('running')\n time.sleep(.02)\n",
            encoding="utf-8",
        )
        bootstrap_script = (
            "import subprocess, sys, time\nfrom pathlib import Path\n"
            "root=Path.cwd()\n(root/'bootstrap.pid').write_text(str(__import__('os').getpid()))\n"
            f"child=subprocess.Popen([sys.executable, {str(intermediate)!r}, str(root)])\n"
            "while not (root/'intermediate-ready').exists(): time.sleep(.01)\n"
            "(root/'bootstrap-ready').touch()\n"
            "while True: time.sleep(1)\n"
        )
        (self.root / "server/bootstrap.py").write_text(bootstrap_script, encoding="utf-8")
        runner = self.base / "run-prepare.py"
        runner.write_text(
            "import importlib.util, sys\nfrom pathlib import Path\n"
            "root=Path(sys.argv[1])\n"
            "spec=importlib.util.spec_from_file_location('mio_update_bootstrap', root/'mio_update_bootstrap.py')\n"
            "host=importlib.util.module_from_spec(spec); sys.modules[spec.name]=host; spec.loader.exec_module(host)\n"
            "host.prepare_dependencies(root)\n",
            encoding="utf-8",
        )
        process = subprocess.Popen(
            [sys.executable, str(runner), str(self.root)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
        )
        try:
            self.wait_for(self.root / "bootstrap-ready")
            bootstrap_pid = int((self.root / "bootstrap.pid").read_text(encoding="ascii"))
            intermediate_pid = int((self.root / "intermediate.pid").read_text(encoding="ascii"))
            grandchild_pid = int((self.root / "grandchild.pid").read_text(encoding="ascii"))
            self.wait_for(self.root / "alive")
            self.assertTrue(
                self.process_alive(grandchild_pid), "deep fixture process did not start"
            )
            self.stop_fixture_process(bootstrap_pid)
            process.wait(timeout=10)
            self.assertNotEqual(process.returncode, 0)
            # Check OS process state, not PID-file contents, to prove the tree was reaped.
            survivors = [
                pid for pid in (intermediate_pid, grandchild_pid) if self.process_alive(pid)
            ]
            self.assertEqual(survivors, [], "installer descendants survived host failure")
            with host.installation_lease(self.root):
                pass
            with host.runtime_lease(self.root):
                pass
        finally:
            (self.root / "release").touch()
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            for name in ("bootstrap.pid", "intermediate.pid", "grandchild.pid"):
                path = self.root / name
                if path.exists():
                    self.stop_fixture_process(int(path.read_text(encoding="ascii")))

    def test_normal_bootstrap_failure_can_be_retried(self):
        (self.root / "server/bootstrap.py").write_text("raise SystemExit(7)\n", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            host.prepare_dependencies(self.root)
        (self.root / "server/bootstrap.py").write_text(
            "from pathlib import Path\nPath('retry-ok').touch()\n", encoding="utf-8"
        )
        host.prepare_dependencies(self.root)
        self.assertTrue((self.root / "retry-ok").exists())
        with host.installation_lease(self.root):
            pass
        with host.runtime_lease(self.root):
            pass

    def start_held_prepare(self):
        # Observe inside the real interpreters: Windows venv redirector PIDs are
        # neither the guardian nor the Python host which owns the installation.
        copied_host = self.root / "mio_update_bootstrap.py"
        source = copied_host.read_text(encoding="utf-8")
        for function, marker in (
            ("_dependency_guardian", "guardian.pid"),
            ("_run_installation", "actual-host.pid"),
        ):
            lines = source.splitlines(keepends=True)
            targets = [i for i, line in enumerate(lines) if line.startswith(f"def {function}(")]
            self.assertEqual(len(targets), 1)
            lines.insert(
                targets[0] + 1,
                f"    (root / {marker!r}).write_text(str(os.getpid()), encoding='ascii')\n",
            )
            source = "".join(lines)
        copied_host.write_text(source, encoding="utf-8")
        (self.root / "server/bootstrap.py").write_text(
            "import os, time\nfrom pathlib import Path\n"
            "root=Path.cwd()\n"
            "(root/'held-bootstrap.pid').write_text(str(os.getpid()))\n"
            "(root/'held-ready').touch()\n"
            "while not (root/'held-release').exists(): time.sleep(.02)\n",
            encoding="utf-8",
        )
        process = subprocess.Popen(
            [sys.executable, str(self.root / "mio_update_bootstrap.py"), "bootstrap"],
            cwd=self.root,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.wait_for(self.root / "held-ready")
        return process

    def clean_held_prepare(self, process):
        (self.root / "held-release").touch()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        for name in ("held-bootstrap.pid", "guardian.pid", "actual-host.pid"):
            path = self.root / name
            if path.exists():
                self.stop_fixture_process(int(path.read_text(encoding="ascii")))

    def test_killed_guardian_retains_uncertain_marker_and_refuses_recovery(self):
        process = self.start_held_prepare()
        try:
            guardian = int((self.root / "guardian.pid").read_text(encoding="ascii"))
            self.assertTrue(self.process_alive(guardian))
            self.stop_fixture_process(guardian)
            process.wait(timeout=10)
            self.assertNotEqual(process.returncode, 0)
            record = self.root / ".mio-update/dependency-active.json"
            self.assertTrue(record.exists())
            for operation in (
                lambda: host.installation_lease(self.root).__enter__(),
                lambda: host.runtime_lease(self.root),
                lambda: host.recover(self.root),
            ):
                with self.assertRaises(host.DependencyUncertainError):
                    operation()
            self.assertTrue(record.exists(), "unknown dependency state must not be cleared")
        finally:
            self.clean_held_prepare(process)

    def test_killed_host_guardian_retains_leases_until_bootstrap_finishes(self):
        process = self.start_held_prepare()
        try:
            guardian = int((self.root / "guardian.pid").read_text(encoding="ascii"))
            actual_host = int((self.root / "actual-host.pid").read_text(encoding="ascii"))
            self.assertTrue(self.process_alive(actual_host))
            self.stop_fixture_process(actual_host)
            process.wait(timeout=5)
            self.assertTrue(self.process_alive(guardian))
            # Probe the OS leases directly: a marker-only refusal would not prove
            # the guardian retained the inherited handles after its parent exited.
            for path, readonly in (
                (self.root / ".mio-update/lock", False),
                (self.root / "start.sh", True),
            ):
                with self.subTest(lease=path.name), self.assertRaises(OSError):
                    with host._lease_stream(path, readonly=readonly, shared=True):
                        pass
            with self.assertRaises(host.RecoveryError):
                with host.installation_lease(self.root):
                    pass
            with self.assertRaises(host.RecoveryError):
                host.runtime_lease(self.root)
            (self.root / "held-release").touch()
            record = self.root / ".mio-update/dependency-active.json"
            deadline = time.monotonic() + 10
            while (record.exists() or self.process_alive(guardian)) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(record.exists())
            self.assertFalse(self.process_alive(guardian))
            with host.installation_lease(self.root):
                pass
            with host.runtime_lease(self.root):
                pass
        finally:
            self.clean_held_prepare(process)

    def test_normal_nonzero_bootstrap_terminates_writing_grandchild(self):
        deepest = self.root / "ordinary-deepest.py"
        deepest.write_text(
            "import os, time\nfrom pathlib import Path\nr=Path.cwd()\n"
            "(r/'ordinary-grandchild.pid').write_text(str(os.getpid()))\n"
            "while True:\n (r/'ordinary-write').write_text(str(time.monotonic()))\n time.sleep(.02)\n",
            encoding="utf-8",
        )
        intermediate = self.root / "ordinary-child.py"
        intermediate.write_text(
            "import os, subprocess, sys, time\nfrom pathlib import Path\nr=Path.cwd()\n"
            "(r/'ordinary-child.pid').write_text(str(os.getpid()))\n"
            f"subprocess.Popen([sys.executable, {str(deepest)!r}])\n"
            "while True: time.sleep(.02)\n",
            encoding="utf-8",
        )
        (self.root / "server/bootstrap.py").write_text(
            "import subprocess, sys, time\nfrom pathlib import Path\nr=Path.cwd()\n"
            f"subprocess.Popen([sys.executable, {str(intermediate)!r}])\n"
            "while not (r/'ordinary-write').exists(): time.sleep(.01)\n"
            "raise SystemExit(7)\n",
            encoding="utf-8",
        )
        try:
            with self.assertRaises(RuntimeError):
                host.prepare_dependencies(self.root)
            self.assertTrue((self.root / "ordinary-write").exists())
            for name in ("ordinary-child.pid", "ordinary-grandchild.pid"):
                pid = int((self.root / name).read_text(encoding="ascii"))
                self.assertFalse(self.process_alive(pid), f"{name} survived normal failure")
            self.assertFalse((self.root / ".mio-update/dependency-active.json").exists())
        finally:
            for name in ("ordinary-child.pid", "ordinary-grandchild.pid"):
                path = self.root / name
                if path.exists():
                    self.stop_fixture_process(int(path.read_text(encoding="ascii")))
