"""Titles in downloads stay legible without truncating format identifiers."""

import unittest

from mio_server.export_names import download_filename


class ExportNamesTests(unittest.TestCase):
    def test_short_titles_keep_punctuation_and_only_replace_filename_delimiters(self):
        self.assertEqual(
            download_filename(" 《雨后》 · 夜车，风铃 📮 / 春天？ . ", ".pdf"),
            "《雨后》 · 夜车，风铃 📮 _ 春天？.pdf",
        )
        self.assertEqual(download_filename("aux.txt", ".zip"), "_aux.txt.zip")
        self.assertEqual(download_filename("... ", ".html"), "album.html")

    def test_different_volumes_retain_the_full_template_id_and_compound_extension(self):
        series = "沿河的老邮局与离家最远的那条街" * 7
        for suffix in (".pdf", ".mio.zip", ".mio-kit.zip", "_" + "x" * 64 + ".html"):
            with self.subTest(suffix=suffix):
                names = [download_filename(series + volume, suffix) for volume in ("上卷", "下卷")]
                self.assertNotEqual(*names)
                for name, volume in zip(names, ("上卷", "下卷"), strict=True):
                    self.assertLessEqual(len(name.encode()), 220)
                    self.assertLess(len(("02 · HTML 回导 · " + name).encode()), 255)
                    self.assertTrue(name.startswith("沿河的老邮局"))
                    self.assertTrue(name.endswith(volume + suffix))
                    self.assertIn("…", name)

    def test_both_cut_points_avoid_partial_accents_and_emoji(self):
        for group in ("e\u0301", "👩🏽", "👩‍👩‍👧‍👦", "🇨🇳", "✈️", "1️⃣"):
            with self.subTest(group=group):
                name = download_filename("信" + group * 100 + "终", ".zip")
                self.assertEqual(name.replace(group, ""), "信…终.zip")
