import os
import struct
import unittest

import helpers
from helpers import demo_frame, make_demo, other_frame
import demo


class Read(unittest.TestCase):
    def test_round_trip(self):
        frames = [demo_frame((1.5, -2.0, 3.25), msec=8, angles=(10.0, 90.0, 0.0), buttons=32, onground=1),
                  demo_frame((4.0, 5.0, 6.0), msec=7, angles=(-5.0, 180.0, 0.0), buttons=0)]
        name, out = demo.read(make_demo(frames, "surf_rt"))
        self.assertEqual(name, "surf_rt")
        self.assertEqual(len(out), 2)
        f = out[0]
        self.assertEqual(f.msec, 8)
        self.assertEqual(tuple(round(v, 4) for v in f.origin), (1.5, -2.0, 3.25))
        self.assertEqual(tuple(round(v, 4) for v in f.angles), (10.0, 90.0, 0.0))
        self.assertEqual((f.buttons, f.onground), (32, 1))
        self.assertEqual(out[1].msec, 7)

    def test_skips_zero_frametime_and_other_frame_types(self):
        frames = [demo_frame((0, 0, 0), frametime=0.0), other_frame(2), other_frame(3), other_frame(4),
                  demo_frame((1, 0, 0)), other_frame(6), other_frame(7), other_frame(8), other_frame(9),
                  demo_frame((2, 0, 0), ftype=0, msg=b"\x01\x02\x03")]
        _, out = demo.read(make_demo(frames))
        self.assertEqual([f.origin[0] for f in out], [1.0, 2.0])

    def test_rejects_garbage(self):
        with self.assertRaises(ValueError):
            demo.read(b"NOTADEMO" + b"\0" * 600)
        with self.assertRaises(ValueError):
            demo.read(b"HLDEMO")

    def test_rejects_unknown_frame_type(self):
        bad = make_demo([demo_frame((0, 0, 0)), struct.pack("<Bfi", 42, 0.0, 0)])
        with self.assertRaises(ValueError):
            demo.read(bad)

    def test_rejects_negative_message_length(self):
        fr = bytearray(demo_frame((0, 0, 0)))
        struct.pack_into("<i", fr, len(fr) - 4, -5)
        with self.assertRaises(ValueError):
            demo.read(make_demo([bytes(fr)]))

    def test_rejects_bad_directory(self):
        d = bytearray(make_demo([demo_frame((0, 0, 0))]))
        diroff = struct.unpack_from("<i", d, 540)[0]
        struct.pack_into("<i", d, diroff, 1000)
        with self.assertRaises(ValueError):
            demo.read(bytes(d))

    def test_negative_sound_or_buffer_length_does_not_hang(self):
        # -33 / -13 would put the reader back on the same frame forever
        snd = struct.pack("<Bfi", 8, 0.0, 0) + struct.pack("<ii", 0, -33) + b"\0" * 16
        buf = struct.pack("<Bfi", 9, 0.0, 0) + struct.pack("<i", -13)
        for fr in (snd, buf):
            with self.assertRaises(ValueError):
                demo.read(make_demo([demo_frame((0, 0, 0)), fr]))

    def test_rejects_offsets_outside_the_file(self):
        d = bytearray(make_demo([demo_frame((0, 0, 0))]))
        bad = bytearray(d)
        struct.pack_into("<i", bad, 540, len(d) + 100)                # the directory past the end
        with self.assertRaises(ValueError):
            demo.read(bytes(bad))
        diroff = struct.unpack_from("<i", d, 540)[0]
        struct.pack_into("<i", d, diroff + 4 + 84, -50)                # a segment before the header's end
        with self.assertRaises(ValueError):
            demo.read(bytes(d))

    def test_truncated_demo_does_not_hang(self):
        d = make_demo([demo_frame((0, 0, 0)), demo_frame((1, 0, 0))])
        for n in (600, len(d) - 30, len(d) - 200):
            with self.assertRaises(ValueError):
                demo.read(d[:n])

    def test_real_wr_demo_if_cached(self):
        p = os.path.join(helpers.REAL, "cache", "surf_nfsdrag", "demos", "295675.dem")
        if not os.path.exists(p):
            self.skipTest("no cached nfsdrag WR demo")
        name, out = demo.read(helpers.slurp(p))
        self.assertEqual(name, "surf_nfsdrag")
        self.assertEqual(len(out), 3859)                      # counted with another reader
        self.assertEqual(sum(f.msec for f in out), 29381)
        self.assertTrue(all(f.msec in (7, 8) for f in out))


if __name__ == "__main__":
    unittest.main()
