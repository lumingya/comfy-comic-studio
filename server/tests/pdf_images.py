"""Decode the actual lossless RGB page streams used by the export tests."""

import io
import re
import struct
import zlib

from PIL import Image


def _chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def _png_pixels(size, data):
    """Let a PNG reader independently decode the PDF's row filters and deflate stream."""
    png = (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", struct.pack(">IIBBBBB", *size, 8, 2, 0, 0, 0))
        + _chunk(b"IDAT", data)
        + _chunk(b"IEND", b"")
    )
    with Image.open(io.BytesIO(png)) as image:
        return image.tobytes()


def pdf_rgb_pages(pdf):
    for match in re.finditer(rb"<< /Type /XObject /Subtype /Image ([^\n]+) >>\nstream\n", pdf):
        header = match[1]
        width = int(re.search(rb"/Width (\d+)", header)[1])
        height = int(re.search(rb"/Height (\d+)", header)[1])
        length = int(re.search(rb"/Length (\d+)", header)[1])
        data = pdf[match.end() : match.end() + length]
        assert b"/ColorSpace /DeviceRGB /BitsPerComponent 8" in header
        assert b"/Filter /FlateDecode" in header
        if b"/DecodeParms" in header:
            assert (
                f"/DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns {width} >>"
            ).encode() in header
            pixels = _png_pixels((width, height), data)
        else:
            pixels = zlib.decompress(data)
        assert len(pixels) == width * height * 3
        yield (width, height), pixels
