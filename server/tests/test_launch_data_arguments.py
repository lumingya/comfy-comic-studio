"""The updater and server must agree on the launch workspace argument contract."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from mio_server import __main__ as entry
from mio_server.update.recovery import host


class LaunchDataArgumentsTests(unittest.TestCase):
    def test_full_data_option_selects_same_workspace(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            requested = root / "requested-workspace"
            fallback = root / "environment-workspace"
            for arguments in (["--data", str(requested)], [f"--data={requested}"]):
                with self.subTest(arguments=arguments):
                    with (
                        mock.patch.dict(os.environ, {"MIO_V3_DATA": str(fallback)}),
                        mock.patch.object(entry, "check", return_value=0) as check,
                    ):
                        self.assertEqual(entry.main(["--check", *arguments]), 0)
                        check.assert_called_once_with(str(requested))
                        self.assertEqual(
                            Path(check.call_args.args[0]).resolve(),
                            host.launch_data(arguments, root),
                        )
            self.assertEqual(list(root.iterdir()), [])

    def test_abbreviated_data_option_is_rejected_before_workspace_initialization(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            requested = root / "requested-workspace"
            fallback = root / "environment-workspace"
            for arguments in (["--dat", str(requested)], [f"--dat={requested}"]):
                with self.subTest(arguments=arguments):
                    with (
                        mock.patch.dict(os.environ, {"MIO_V3_DATA": str(fallback)}),
                        mock.patch.object(entry, "check", return_value=0) as check,
                    ):
                        self.assertEqual(host.launch_data(arguments, root), fallback)
                        with self.assertRaises(SystemExit) as rejected:
                            entry.main(["--check", *arguments])
                        self.assertEqual(rejected.exception.code, 2)
                        check.assert_not_called()
            self.assertEqual(list(root.iterdir()), [])
