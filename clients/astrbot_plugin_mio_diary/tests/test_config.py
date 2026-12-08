"""Offline validation for operator-facing diary configuration."""

import importlib.util
import json
import unittest
from pathlib import Path

_ROOT = Path(__file__).parents[1]
_SPEC = importlib.util.spec_from_file_location("diary_config", _ROOT / "core" / "config.py")
config = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(config)


class ConfigTests(unittest.TestCase):
    def test_html_file_limit_default_matches_operator_schema(self):
        schema = json.loads((_ROOT / "_conf_schema.json").read_text(encoding="utf-8"))
        setting = schema["mio"]["items"]["max_file_mb"]
        self.assertEqual(setting["type"], "int")
        self.assertEqual(setting["default"], 45)
        self.assertEqual(config.configuration({})["mio"]["max_file_mb"], 45)

    def test_html_file_limit_is_clamped_to_supported_megabytes(self):
        for value, expected in ((0, 1), (1, 1), (45, 45), (64, 64), (100, 64)):
            with self.subTest(value=value):
                actual = config.configuration({"mio": {"max_file_mb": value}})
                self.assertEqual(actual["mio"]["max_file_mb"], expected)

    def test_html_file_limit_rejects_nonnumeric_and_boolean_values(self):
        for value in (True, False, "45", None, []):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, r"mio\.max_file_mb"):
                config.configuration({"mio": {"max_file_mb": value}})


if __name__ == "__main__":
    unittest.main()
