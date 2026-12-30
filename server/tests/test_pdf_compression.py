"""Portable RGB pages must survive compression, band boundaries and cancellation."""

import io
import random
import re
import unittest
import zlib

from PIL import Image

from mio_server.pipeline.file_export import write_pdf

from .pdf_images import pdf_rgb_pages


def painted_page():
    # Each column has its own colour ramp. Height crosses four band boundaries.
    width, height = 513, 257
    colours = random.Random(28).randbytes(width * 3)
    pixels = b"".join(bytes((v + y) % 256 for v in colours) for y in range(height))
    return Image.frombytes("RGB", (width, height), pixels)


class PdfCompressionTests(unittest.TestCase):
    def test_document_title_is_a_unicode_string_reachable_from_the_trailer(self):
        title = r"雨后 (第二卷) \ <03> 📮"
        output = io.BytesIO()
        write_pdf([painted_page(), painted_page()], output, title=title)
        pdf = output.getvalue()
        start = int(pdf.rsplit(b"startxref\n", 1)[1].splitlines()[0])
        references, trailer = pdf[start:].split(b"trailer\n")
        xref, header, *entries = references.splitlines()
        self.assertEqual(xref, b"xref")
        self.assertEqual(header, f"0 {len(entries)}".encode())
        self.assertIn(f"/Size {len(entries)} ".encode(), trailer)
        number = int(re.search(rb"/Info (\d+) 0 R", trailer)[1])
        offset = int(entries[number].split()[0])
        info = pdf[offset:start]
        self.assertTrue(info.startswith(f"{number} 0 obj\n".encode()))
        raw = bytes.fromhex(re.search(rb"/Title <([0-9a-fA-F]+)>", info)[1].decode())
        self.assertEqual(raw[:2], b"\xfe\xff")
        self.assertEqual(raw[2:].decode("utf-16-be"), title)

    def test_whitespace_title_does_not_create_metadata(self):
        output = io.BytesIO()
        write_pdf([painted_page()], output, title=" \t　")
        self.assertNotIn(b"/Info", output.getvalue().rsplit(b"trailer", 1)[1])

    def test_predictor_is_chosen_per_page_and_keeps_every_rgb_value(self):
        output = io.BytesIO()
        pages = [
            painted_page(),
            Image.new("RGB", (521, 259), "white"),
            Image.new("RGBA", (3, 1), (3, 4, 5, 37)),
            painted_page().convert("RGBA"),
        ]
        expected = [(im.size, im.convert("RGB").tobytes()) for im in pages]
        expected[2] = ((3, 1), bytes((218, 219, 219)) * 3)  # alpha 37 over white paper
        progress = []
        write_pdf(pages, output, progress=progress.append)
        pdf = output.getvalue()
        self.assertEqual(list(pdf_rgb_pages(pdf)), expected)
        self.assertEqual(progress, [1, 2, 3, 4])
        self.assertEqual(pdf.count(b"/Predictor 15"), 2)
        first_length = int(re.search(rb"/Length (\d+)", pdf)[1])
        self.assertLess(first_length, len(zlib.compress(expected[0][1])))

    def test_noisy_grayscale_art_stays_on_plain_deflate(self):
        output = io.BytesIO()
        page = Image.frombytes("L", (512, 256), random.Random(92).randbytes(512 * 256))
        expected = [(page.size, page.convert("RGB").tobytes())]
        write_pdf([page], output)
        self.assertNotIn(b"/DecodeParms", output.getvalue())
        self.assertEqual(list(pdf_rgb_pages(output.getvalue())), expected)

    def test_explicit_jpeg_remains_a_jpeg_stream(self):
        output = io.BytesIO()
        write_pdf([painted_page()], output, lossless=False)
        self.assertIn(b"/Filter /DCTDecode", output.getvalue())
        self.assertNotIn(b"/DecodeParms", output.getvalue())

    def test_cancel_in_a_predicted_band_releases_image_and_iterator(self):
        calls = []
        closed = []
        page = painted_page()

        def pages():
            try:
                yield page
                self.fail("cancellation should stop before fetching the next page")
            finally:
                closed.append(True)

        def stop():
            calls.append(1)
            if len(calls) == 4:
                raise RuntimeError("cancelled")

        with self.assertRaisesRegex(RuntimeError, "cancelled"):
            write_pdf(pages(), io.BytesIO(), checkpoint=stop)
        self.assertEqual(closed, [True])
        with self.assertRaises(ValueError):
            page.getpixel((0, 0))
