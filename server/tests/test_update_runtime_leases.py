"""Offline regression coverage for installation users and orphan bootstrap processes."""

import csv
import ctypes
import os
import signal
import subprocess
import sys
import time
import unittest
from contextlib import ExitStack
from unittest import mock

from mio_server import context
from mio_server.update import UpdateError, verify_manifest
from mio_server.update.recovery import host

from . import test_review_update_recovery as fixtures
from .test_update import TRUSTED


class RuntimeLeaseTests(unittest.TestCase):
    setUp = fixtures.UpdateRecoveryTests.setUp
    stage = fixtures.UpdateRecoveryTests.stage
    program = fixtures.UpdateRecoveryTests.program
    assert_version = fixtures.UpdateRecoveryTests.assert_version

    def apply(self):
        return host.apply_pending(self.root, self.data, lambda raw: verify_manifest(raw, TRUSTED))

    def check_active_context(self, memory):
        self.stage()
        with mock.patch.object(context, "INSTALL_ROOT", self.root):
            ctx = context.AppContext.create(
                self.base / "independent-workspace",
                autostart=False,
                seed_instance=False,
                memory=memory,
            )
        try:
            with self.assertRaises((host.BusyError, UpdateError)):
                self.apply()
            self.assert_version("4.0.0")
        finally:
            ctx.close()
        self.apply()
        self.assert_version("4.1.0")

    def test_active_disk_context_blocks_update(self):
        self.check_active_context(False)

    def test_active_memory_context_blocks_update(self):
        self.check_active_context(True)

    def test_readonly_installation_allows_multiple_disk_and_memory_contexts(self):
        """Runtime leases must not require creating files in the installation."""
        if os.name != "nt" and os.geteuid() == 0:
            self.skipTest("root bypasses POSIX directory write permissions")
        before = {path.relative_to(self.root) for path in self.root.rglob("*")}
        original_mode = self.root.stat().st_mode
        sid = None

        def acl(*arguments):
            result = subprocess.run(
                ["icacls", str(self.root), *arguments],
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(result.returncode, 0, repr(result.stdout + result.stderr))

        try:
            if os.name == "nt":
                result = subprocess.run(
                    ["whoami", "/user", "/fo", "csv", "/nh"],
                    capture_output=True,
                    check=True,
                    timeout=15,
                )
                # SID is ASCII even when the account name uses a local code page.
                sid = next(csv.reader([result.stdout.decode("ascii", "replace").strip()]))[1]
                self.assertRegex(sid, r"^S-1-\d+(?:-\d+)+$")
                acl("/deny", f"*{sid}:(WD,AD)")
            else:
                self.root.chmod(original_mode & ~0o222)

            # Prove the real permissions reject both file and directory creation.
            with self.assertRaises(PermissionError):
                (self.root / "forbidden-file").write_bytes(b"no")
            with self.assertRaises(PermissionError):
                (self.root / "forbidden-directory").mkdir()

            with ExitStack() as contexts, mock.patch.object(context, "INSTALL_ROOT", self.root):
                for index, memory in enumerate((False, False, True, True)):
                    ctx = context.AppContext.create(
                        self.base / f"readonly-workspace-{index}",
                        autostart=False,
                        seed_instance=False,
                        memory=memory,
                    )
                    contexts.callback(ctx.close)
                self.assertEqual(
                    {path.relative_to(self.root) for path in self.root.rglob("*")}, before
                )
            self.assertEqual({path.relative_to(self.root) for path in self.root.rglob("*")}, before)
        finally:
            if sid is not None:
                acl("/remove:d", f"*{sid}")
            elif os.name != "nt":
                self.root.chmod(original_mode)

    def wait_for(self, path, timeout=15):
        deadline = time.monotonic() + timeout
        while not path.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(path.exists(), str(path))

    def test_bootstrap_keeps_lease_after_updater_is_killed(self):
        ready = self.root / "bootstrap-ready"
        release = self.root / "bootstrap-release"
        done = self.root / "bootstrap-done"
        (self.root / "server/bootstrap.py").write_text(
            "import os,time\nfrom pathlib import Path\n"
            "root=Path.cwd()\n"
            "(root/'bootstrap-ready').write_text(str(os.getpid()))\n"
            "while not (root/'bootstrap-release').exists(): time.sleep(.02)\n"
            "(root/'bootstrap-done').touch()\n",
            encoding="utf-8",
        )
        self.child.write_text(
            "import sys\nfrom pathlib import Path\n"
            "root=Path(sys.argv[1])\nsys.path.insert(0,str(root))\n"
            "import mio_update_bootstrap as host\n"
            "with host.installation_lease(root): host.prepare_dependencies(root)\n",
            encoding="utf-8",
        )
        parent = subprocess.Popen([sys.executable, str(self.child), str(self.root)])
        bootstrap_pid = None
        try:
            self.wait_for(ready)
            bootstrap_pid = int(ready.read_text(encoding="utf-8"))
            parent.kill()
            parent.wait(timeout=10)
            with self.assertRaises(host.BusyError):
                with host.installation_lease(self.root):
                    pass
        finally:
            release.touch()
            if parent.poll() is None:
                parent.kill()
            parent.wait(timeout=10)
            if bootstrap_pid is not None:
                try:
                    self.wait_for(done)
                    if os.name == "nt":
                        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                        kernel.OpenProcess.restype = ctypes.c_void_p
                        kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint]
                        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
                        handle = kernel.OpenProcess(0x100000, False, bootstrap_pid)
                        if handle:
                            try:
                                self.assertEqual(kernel.WaitForSingleObject(handle, 10000), 0)
                            finally:
                                kernel.CloseHandle(handle)
                    else:
                        deadline = time.monotonic() + 10
                        while time.monotonic() < deadline:
                            try:
                                os.kill(bootstrap_pid, 0)
                            except ProcessLookupError:
                                break
                            time.sleep(0.02)
                        else:
                            self.fail("bootstrap did not exit")
                except AssertionError:
                    if os.name == "nt":
                        subprocess.run(
                            ["taskkill", "/PID", str(bootstrap_pid), "/T", "/F"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            check=False,
                        )
                    else:
                        os.kill(bootstrap_pid, signal.SIGKILL)
                    raise
        deadline = time.monotonic() + 10
        while True:
            try:
                with host.installation_lease(self.root):
                    break
            except host.BusyError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.02)
