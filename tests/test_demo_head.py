"""pipeline/demo_head.py (a map's demo template) and web/tas/demo.js (a demo of a sim run written from it), on synthetic
server-written demos; demo.js's output is read back with pipeline/demo.py, the reader the site already trusts."""
import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest

import helpers
from helpers import demo_frame, make_demo, make_sg_demo
import demo
import demo_head

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
F = "<4i3f3ff3f3fi3f3fid"


def groups(n):
    return [((100.0 + 10 * i, -50.0, 64.0), (5.0, 90.0 + i, 0.0), 8 if i % 3 else 7) for i in range(n)]


def directory(d):
    diroff = struct.unpack_from("<i", d, 540)[0]
    n = struct.unpack_from("<i", d, diroff)[0]
    return [struct.unpack_from("<i64siifiii", d, diroff + 4 + 92 * i) for i in range(n)]


def record(i, pos, yaw, pitch, ms, buttons=0, og=0, vel=(0.0, 0.0, 0.0)):
    v = [0] * 26
    v[0], v[1], v[2] = i, ms, buttons
    v[7], v[8] = yaw, pitch
    v[11:14] = pos
    v[18:21] = pos
    v[21:24] = vel
    v[17] = v[24] = og
    v[25] = 0.0
    return struct.pack(F, *v)


class Head(unittest.TestCase):
    def test_cut_to_loading_and_one_group(self):
        full = make_sg_demo(groups(200), "surf_t")
        h = demo_head.head(full)
        self.assertLess(len(h), len(full) / 10)
        name, frames = demo.read(h)
        self.assertEqual(name, "surf_t")
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0].origin, (100.0, -50.0, 64.0))
        (l_full, _), (l_head, p_head) = directory(full), directory(h)
        self.assertEqual(l_head[6], 544)
        self.assertEqual(full[l_full[6]:l_full[6] + l_full[7]], h[544:544 + l_head[7]])    # LOADING kept as it is
        self.assertEqual(p_head[5], 5)                                  # type 2, the group (9, 4, 1), the end marker
        self.assertEqual(p_head[6] + p_head[7], struct.unpack_from("<i", h, 540)[0])
        self.assertAlmostEqual(p_head[4], 0.007, places=6)

    def test_refuses_what_is_not_server_written(self):
        with self.assertRaises(ValueError):
            demo_head.head(make_demo([demo_frame((0, 0, 0))]))            # one segment: a client recording's layout
        with self.assertRaises(ValueError):
            demo_head.head(b"HLDEMO\0\0" + b"\0" * 600)
        d = bytearray(make_sg_demo(groups(3)))                          # a sound frame inside the first group
        p = directory(d)[1][6] + 9                                      # after the type-2 frame
        snd = struct.pack("<Bfi", 8, 0.0, 0) + struct.pack("<ii", 0, 3) + b"abc" + b"\0" * 16
        g9 = 9 + 4 + 8
        d = bytes(d[:p + g9]) + snd + bytes(d[p + g9:])
        with self.assertRaises(ValueError):
            demo_head.head(d)


NODE_WRITE = r"""
const fs = require('fs'), D = require(process.argv[1]);
const [tpl, recs, out, o] = process.argv.slice(2);
try {
  const dem = D.write(new Uint8Array(fs.readFileSync(tpl)), new Uint8Array(fs.readFileSync(recs)), JSON.parse(o));
  fs.writeFileSync(out, dem); console.log('ok');
} catch (e) { console.log(e instanceof D.DemoError ? 'DemoError: ' + e.message : 'other: ' + e.message); }
"""


@unittest.skipUnless(shutil.which("node"), "node")
class Write(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)

    def write(self, template, recs, **o):
        tp, rp, op = (os.path.join(self.tmp, n) for n in ("t.dem", "r.bin", "o.dem"))
        helpers_write(tp, template)
        helpers_write(rp, recs)
        r = subprocess.run(["node", "-e", NODE_WRITE, os.path.join(ROOT, "web", "tas", "demo.js"), tp, rp, op, json.dumps(o)],
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        msg = r.stdout.strip()
        return (helpers.slurp(op) if msg == "ok" else None), msg

    def recs(self, n=300):
        out = b""
        for i in range(n):
            ms = 8 if i % 3 else 7
            out += record(i, (1000.0 + 3 * i, 2000.0 - i, 500.0 - 0.5 * i), yaw=(10 + 1.5 * i) % 360, pitch=-20 + 0.1 * i,
                          ms=ms, buttons=(4 | 512) if i % 50 < 10 else 8, og=1 if i < 20 else 0, vel=(390.0, -130.0, -65.0))
        return out

    def test_the_run_read_back_frame_by_frame(self):
        recs = self.recs()
        dem, msg = self.write(make_sg_demo(groups(40), "surf_t"), recs, to=250)
        self.assertEqual(msg, "ok")
        name, frames = demo.read(dem)
        self.assertEqual(name, "surf_t")
        self.assertEqual(len(frames), 250)
        t = 0
        for i, f in enumerate(frames):
            r = struct.unpack_from(F, recs, i * 108)
            self.assertEqual(f.origin, r[18:21], i)
            self.assertEqual((f.msec, f.buttons, f.onground), (r[1], r[2], 1 if r[24] else 0), i)
            self.assertEqual(f.angles, (r[8], r[7], r[9]), i)         # pitch, yaw, roll (records: yaw, pitch)
            self.assertEqual(f.viewz, 12.0 if r[2] & 4 else 17.0, i)
            t += r[1]
        loading, play = directory(dem)
        self.assertEqual(play[5], 2 + 3 * 250)
        self.assertAlmostEqual(play[4], t / 1000, places=4)
        self.assertEqual(play[6] + play[7], struct.unpack_from("<i", dem, 540)[0])
        tl = directory(make_sg_demo(groups(40), "surf_t"))[0]
        self.assertEqual(loading[1:], tl[1:])

    def test_every_frame_of_a_group_carries_the_run(self):
        recs = self.recs(30)
        dem, _ = self.write(make_sg_demo(groups(5)), recs)
        p = directory(dem)[1][6] + 9
        for i in range(30):
            r = struct.unpack_from(F, recs, i * 108)
            t9, fr9 = struct.unpack_from("<fi", dem, p + 1)
            p += 9 + 4 + 8
            self.assertEqual(dem[p], 4)
            t4, fr4 = struct.unpack_from("<fi", dem, p + 1)
            org, ang = struct.unpack_from("<3f", dem, p + 9), struct.unpack_from("<3f", dem, p + 21)
            self.assertEqual((org, ang), (r[18:21], (r[8], r[7], r[9])))
            p += 9 + 32
            self.assertEqual(dem[p], 1)
            t1, fr1 = struct.unpack_from("<fi", dem, p + 1)
            self.assertEqual((fr9, fr4, fr1), (i, i, i))
            self.assertTrue(t9 == t4 == t1)
            seq = struct.unpack_from("<7i", dem, p + 9 + 436)
            self.assertEqual(seq, (18 + i, 18 + i, 0, 0, 18 + i, 0, 0))
            m = p + 9 + 436 + 28
            ml = struct.unpack_from("<i", dem, m)[0]
            self.assertEqual(dem[m + 4], 7)                           # svc_time: the frame's time
            self.assertEqual(struct.unpack_from("<f", dem, m + 5)[0], t1)
            self.assertEqual(dem[m + 9:m + 4 + ml], b"\x28\x01\x02")
            p = m + 4 + ml
        self.assertEqual(dem[p], 5)

    def test_head_and_full_template_write_the_same_demo(self):
        full = make_sg_demo(groups(60), "surf_t")
        a, _ = self.write(full, self.recs(100))
        b, _ = self.write(demo_head.head(full), self.recs(100))
        self.assertEqual(a, b)

    def test_refuses(self):
        recs = self.recs(10)
        for tpl in (make_demo([demo_frame((0, 0, 0))]), b"HLDEMO\0\0" + b"\0" * 600, b"garbage" * 100):
            dem, msg = self.write(tpl, recs)
            self.assertIsNone(dem)
            self.assertTrue(msg.startswith("DemoError"), msg)
        dem, msg = self.write(make_sg_demo(groups(3)), recs, to=0)
        self.assertTrue(msg.startswith("DemoError"), msg)


def helpers_write(p, data):
    with open(p, "wb") as fh:
        fh.write(data)


if __name__ == "__main__":
    unittest.main()
