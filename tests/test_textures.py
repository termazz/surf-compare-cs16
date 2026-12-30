"""pipeline/textures.py: the map's own textures for the viewer"""
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zlib

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "pipeline"))
import textures  # noqa: E402

REAL = os.environ.get("SC_REAL")
TOBA = os.path.join(REAL or "", "cache", "surf_toba", "surf_toba.bsp")


class Textures(unittest.TestCase):
    def test_png_is_a_valid_palette_image(self):
        w, h = 4, 2
        data = textures.png(w, h, bytes(range(8)), bytes(768), alpha=True)
        self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(struct.unpack(">II", data[16:24]), (w, h))
        self.assertIn(b"tRNS", data)                          # '{' textures: index 255 see-through
        i = data.index(b"IDAT")
        n = struct.unpack(">I", data[i - 4:i])[0]
        self.assertEqual(len(zlib.decompress(data[i + 4:i + 4 + n])), h * (w + 1))

    def test_lookup_tolerates_float32_on_a_cell_border(self):
        # demise's model vertices sit on .25: the stored double and the mesh's float32 copy round apart
        tri = (-505.25, 8300.25, 4610.0, -449.0, 8527.75, 4637.5, -868.25, 8434.5, 4483.5)
        d = {textures._key(tri): "hit"}
        self.assertEqual(textures._lookup(d, tri), "hit")
        nudged = tuple(c + (0.004 if i % 2 else -0.004) for i, c in enumerate(tri))
        self.assertEqual(textures._lookup(d, nudged), "hit")
        border = tuple(c + 0.24 for c in tri)                  # still within the half-cell, near its far border
        self.assertEqual(textures._lookup({textures._key(border): 1}, tuple(c + 0.26 - 0.005 for c in tri)), 1)
        self.assertIsNone(textures._lookup(d, tuple(c + 3 for c in tri)))

    @unittest.skipUnless(REAL and os.path.exists(TOBA), "needs SC_REAL with the toba cache")
    def test_real_map_every_face_finds_its_texture(self):
        # toba: all its textures are in the map file, so every mesh triangle gets one
        with tempfile.TemporaryDirectory() as d:
            shutil.copy(os.path.join(REAL, "data", "surf_toba", "mesh.bin"), d)
            got, n, size, missing = textures.write(TOBA, d)
            self.assertEqual(got, n)
            self.assertGreater(size, 0)
            with open(os.path.join(d, "tex.bin"), "rb") as fh:
                self.assertEqual(len(fh.read()), 4 + n * 26)


if __name__ == "__main__":
    unittest.main()
