import unittest

from mio_server.longform.models import VariableOperation
from mio_server.longform.variables import _matches, transform
from mio_server.models import Series
from mio_server.pipeline import variables as V


class VariableTokenSpacesTests(unittest.TestCase):
    def test_rename_preserves_expansion_and_display(self):
        for suffix in (" ", "\t", "\n", "\u3000"):
            with self.subTest(suffix=repr(suffix)):
                series = Series(title="{weather" + suffix + "}", variables={"weather": "rain"})
                preview, updated, _ = transform(
                    series, [], VariableOperation(key="weather", action="rename", value="climate")
                )
                self.assertFalse(preview.conflicts)
                for render in (V.expand, V.display):
                    self.assertEqual(render(series.title, V.series_table(series)), "rain")
                    self.assertEqual(render(updated.title, V.series_table(updated)), "rain")
                self.assertEqual(updated.title, "{climate}")
                self.assertEqual(series.title, "{weather" + suffix + "}")

    def test_replace_and_search_preserve_escapes_and_prefixes(self):
        text = "{weather } {{weather }} {weathering} { weather} {weather|sun}"
        self.assertEqual(len(_matches(text, "weather")), 1)
        preview, updated, _ = transform(
            Series(title=text),
            [],
            VariableOperation(key="weather", action="replace", value="rain"),
        )
        self.assertFalse(preview.conflicts)
        self.assertEqual(updated.title, "rain {{weather }} {weathering} { weather} {weather|sun}")
