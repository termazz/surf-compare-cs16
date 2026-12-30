import math
import os
import struct
import tempfile
import unittest

import helpers
import bspmesh
import contact
import demo
import track

try:
    import numpy  # noqa: F401
    HAVE_NP = True
except ImportError:
    HAVE_NP = False


def frames_from(fn, n=120, msec=(8, 8, 7), onground=0, buttons=0):
    """frames whose origin at time t (s) is fn(t); time = summed msec before the frame (track.py's convention)"""
    out, t = [], 0
    for i in range(n):
        ms = msec[i % len(msec)]
        out.append(demo.Frame(ms, fn(t / 1000.0), (0.0, 0.0, 0.0), onground, buttons))
        t += ms
    return out


class Flags(unittest.TestCase):
    def test_free_fall_is_air(self):
        fr = frames_from(lambda t: (500 * t, 0.0, 1000 + 300 * t - 400 * t * t))         # z'' = -800
        fl = contact.flags(fr)
        self.assertFalse(any(v & contact.CONTACT for v in fl))
        res = contact.vertical_residual(fr)
        self.assertLess(max(abs(r) for r in res[1:-1]), 1.0)

    def test_sliding_on_a_ramp_is_contact(self):
        # a frictionless 45 deg ramp: the fall along it is 800 sin^2(45) = 400 u/s^2 downward, not 800
        fr = frames_from(lambda t: (500 * t, 100 * t - 200 * t * t, 1000 - 100 * t - 200 * t * t))
        fl = contact.flags(fr)
        self.assertTrue(all(v & contact.CONTACT for v in fl[1:-1]))
        self.assertAlmostEqual(contact.vertical_residual(fr)[50], 400, delta=1)

    def test_ground_and_keys(self):
        fr = frames_from(lambda t: (250 * t, 0.0, 36.0), onground=1,
                         buttons=contact.IN_MOVELEFT | contact.IN_FORWARD | contact.IN_DUCK)
        v = contact.flags(fr)[5]
        # level on the ground: no fall, so contact too (the touched face then says floor vs ramp)
        self.assertEqual(v, contact.GROUND | contact.CONTACT | contact.LEFT | contact.FORWARD | contact.DUCK)
        fr = frames_from(lambda t: (0.0, 0.0, 0.0), buttons=contact.IN_MOVERIGHT | contact.IN_BACK | contact.IN_JUMP)
        self.assertEqual(contact.flags(fr)[5] & ~contact.CONTACT, contact.RIGHT | contact.BACK | contact.JUMP)

    def test_ducked_hull_follows_the_engine_rules(self):
        D = contact.IN_DUCK
        def run(keys, ground):
            fr = [demo.Frame(8, (0.0, 0.0, 0.0), (0.0, 0.0, 0.0), g, D if k else 0) for k, g in zip(keys, ground)]
            return contact.ducked(fr)
        # in the air: short from the frame after the press (origin i = before move i), standing again after release
        self.assertEqual(run([0, 1, 1, 0, 0], [0] * 5), [False, False, True, True, False])
        # on the ground: only after 400 ms held (50 frames of 8 ms), not on a tap (the duck-tap)
        d = run([1] * 60, [1] * 60)
        self.assertFalse(any(d[:50]))
        self.assertTrue(all(d[51:]))
        self.assertEqual(run([1, 0, 0], [1] * 3), [False, False, False])
        # held on the ground, then leaving it: short at once
        self.assertEqual(run([1, 1, 1, 1], [1, 1, 0, 0]), [False, False, False, True])
        # the flag bit
        fr = [demo.Frame(8, (0.0, 0.0, 1000 - i), (0.0, 0.0, 0.0), 0, D) for i in range(5)]
        self.assertTrue(contact.flags(fr)[3] & contact.DUCKED)
        self.assertFalse(contact.flags(fr)[0] & contact.DUCKED)

    @unittest.skipUnless(os.path.isdir(os.path.join(helpers.REAL, "cache")), "no real cache")
    def test_real_demos_ducked_hull(self):
        """surfers duck in the air: the rules agree with the key there; the view height the demo stores copies the key"""
        import glob
        n = diff = 0
        for path in glob.glob(os.path.join(helpers.REAL, "cache", "*", "demos", "*.dem"))[:6]:
            _, fr = demo.read(helpers.slurp(path))
            d = contact.ducked(fr)
            key = [False] + [bool(f.buttons & contact.IN_DUCK) for f in fr[:-1]]
            n += len(fr); diff += sum(a != b for a, b in zip(d, key))
            self.assertTrue(all((f.viewz < 14.5) == bool(f.buttons & contact.IN_DUCK) for f in fr))
        self.assertLess(diff / n, 0.01)

    def test_teleport_is_not_contact(self):
        fr = frames_from(lambda t: (500 * t + (3000 if t > 0.4 else 0), 0.0, 1000 - 400 * t * t))
        fl = contact.flags(fr)
        self.assertFalse(any(v & contact.CONTACT for v in fl))


@unittest.skipUnless(HAVE_NP, "numpy not installed")
class Faces(unittest.TestCase):
    def setUp(self):
        # a 45 deg ramp face: rising along +y from (y=0, z=0) to (y=500, z=500), x -1000..1000, facing (0,-k,k)
        k = math.sqrt(0.5)
        self.k = k
        poly = [(-1000, 0, 0), (1000, 0, 0), (1000, 500, 500), (-1000, 500, 500)]
        faces = [helpers.Face(poly, (0, -k, k), 0, "ramp", 0, 1)]
        self.tmp = tempfile.mkdtemp()
        self.bsp = os.path.join(self.tmp, "r.bsp")
        helpers.spit(self.bsp, helpers.make_bsp(faces))
        self.s = contact.Surfaces(bspmesh._bsp_tris(self.bsp))

    def at(self, d, along=(0.0, 250.0, 250.0)):
        return (along[0], along[1] - self.k * d, along[2] + self.k * d)       # d u off the face, on its front

    def test_resting_hull_gets_the_face_normal(self):
        for d in (23.5, 30.0, 36.5):                  # clip-hull rest distance on a slope ~23.5; plain box 36.8
            n = self.s.normal_at(self.at(d))
            self.assertIsNotNone(n, d)
            self.assertAlmostEqual(n[1], -self.k, places=3)
            self.assertAlmostEqual(n[2], self.k, places=3)

    def test_far_from_the_face_or_past_its_edge_is_none(self):
        self.assertIsNone(self.s.normal_at(self.at(80.0)))
        self.assertIsNone(self.s.normal_at(self.at(40.0)))           # 3 u clear of even the plain box
        self.assertIsNone(self.s.normal_at(self.at(25.0, along=(1300.0, 250.0, 250.0))))   # 300 u past the edge

    def test_track_flags_face_and_writes_normals(self):
        # sliding along +x on the ramp, 25 u off it, falling along the slope
        def fn(t):
            s = -200 * t * t                           # along the slope's down direction (y, z both drop)
            return (-500 + 600 * t, 250 + s * self.k - self.k * 25, 250 + s * self.k + self.k * 25)
        fr = frames_from(fn, n=150)
        data, _ = track.build(fr, 1000, 0, self.s)
        recs = [struct.unpack_from("<12f", data, 48 * i) for i in range(len(data) // 48)]
        mid = recs[60]
        self.assertTrue(int(mid[8]) & contact.FACE)
        self.assertAlmostEqual(mid[10], -self.k, places=3)
        data2, _ = track.build(fr, 1000, 0, None)       # no surfaces: contact flagged, no face
        mid2 = struct.unpack_from("<12f", data2, 48 * 60)
        self.assertTrue(int(mid2[8]) & contact.CONTACT)
        self.assertFalse(int(mid2[8]) & contact.FACE)
        self.assertEqual(mid2[9:12], (0.0, 0.0, 0.0))


class Real(unittest.TestCase):
    TAS = os.path.join(os.environ.get("SC_TAS", ""), "ancient", "best_server22207.bin")     # SC_TAS: a folder of TAS run logs

    def test_contact_matches_the_tas_logs_exact_velocities(self):
        """position-only contact vs the game's own velocities in a TAS log (in the air: exactly -800 u/s^2)"""
        if not os.path.exists(self.TAS):
            self.skipTest("no TAS file")
        d = helpers.slurp(self.TAS)
        R = struct.Struct("<4i3f3ff3f3fi3f3fid")
        recs = [R.unpack_from(d, o) for o in range(0, len(d), R.size)]
        truth = [r[17] == 0 and (r[23] - r[16]) / (r[1] / 1000.0) + 800 > contact.CONTACT_RESID for r in recs]
        import tas
        fl = contact.flags(tas.read(d))
        est = [bool(v & contact.CONTACT) for v in fl]
        air = [r[17] == 0 for r in recs]                     # the velocity truth is defined off the ground
        pairs = [(a, b) for a, b, ok in zip(truth, est, air) if ok]
        agree = sum(1 for a, b in pairs if a == b) / len(pairs)
        self.assertGreater(agree, 0.99, agree)
        self.assertGreater(sum(truth), 500)

    @unittest.skipUnless(HAVE_NP, "numpy not installed")
    def test_real_demo_ramp_faces_found(self):
        m = "surf_ancientmemories"
        bsp = os.path.join(helpers.REAL, "cache", m, m + ".bsp")
        dem = os.path.join(helpers.REAL, "cache", m, "demos", "296086.dem")
        if not (os.path.exists(bsp) and os.path.exists(dem)):
            self.skipTest("no cached ancientmemories")
        s = contact.Surfaces(bspmesh._bsp_tris(bsp))
        _, fr = demo.read(helpers.slurp(dem))
        fl = contact.flags(fr)
        ns = [s.normal_at(f.origin, bool(v & contact.DUCKED)) if v & contact.CONTACT else None for f, v in zip(fr, fl)]
        air = [not f.onground for f in fr]                 # off the ground: the surf ramps (on it: floors too)
        c = sum(1 for v, a in zip(fl, air) if v & contact.CONTACT and a)
        found = [n for n, a in zip(ns, air) if n and a]
        self.assertGreater(len(found) / c, 0.95)
        steep = sum(1 for n in found if 0.3 < abs(n[2]) < 0.8)       # surf ramps: steeper than standable (0.7)
        self.assertGreater(steep / len(found), 0.8)


if __name__ == "__main__":
    unittest.main()
