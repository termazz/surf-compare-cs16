"""pipeline/zone_check.py: estimated timer zones timed against the runs' tracks, on synthetic straight-line runs."""
import io
import json
import os
import shutil
import struct
import tempfile
import unittest
from contextlib import redirect_stdout

import helpers  # noqa: F401  (puts pipeline/ on the path)
import zone_check

SPEED = 1000.0                # u/s along +x; the timer starts at x = 0, so x = t (ms)


def track(time_ms, shift=0.0, ducked=False, step=7.6, t_from=-500.0, t_to=None):
    """a run along +x at SPEED: x = t + shift (shift > 0: ahead of its clock), y 0, z 100"""
    t_to = time_ms + 1500 if t_to is None else t_to
    out, t = b"", t_from
    while t <= t_to:
        out += struct.pack("<12f", t, t * SPEED / 1000 + shift, 0, 100, 0, 0, SPEED, 0, 512 if ducked else 0, 0, 0, 0)
        t += step
    return out


class Parts(unittest.TestCase):
    def tr(self, **kw):
        p = os.path.join(self.d, "t.bin")
        with open(p, "wb") as fh:
            fh.write(track(**kw))
        return zone_check.read_track(p)

    def setUp(self):
        self.d = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.d)

    def test_end_touch_interpolated_with_the_hull(self):
        tr = self.tr(time_ms=3000)
        # the box starts at x 3016: the hull (16 u) touches it at x 3000 = 3000 ms
        e = zone_check.check_run(tr, 3000, [3016, -100, 0, 3500, 100, 200], None)
        self.assertAlmostEqual(e["end"], 0.0, delta=0.1)
        e = zone_check.check_run(tr, 3000, [3066, -100, 0, 3500, 100, 200], None)
        self.assertAlmostEqual(e["end"], 50.0, delta=0.1)

    def test_end_missed(self):
        tr = self.tr(time_ms=3000)
        self.assertIsNone(zone_check.check_run(tr, 3000, [3016, 500, 0, 3500, 600, 200], None)["end"])

    def test_end_before_the_timer_start_is_not_counted(self):
        tr = self.tr(time_ms=3000)        # the box sits where the run is at -200 ms (and nowhere after)
        self.assertIsNone(zone_check.check_run(tr, 3000, [-300, -100, 0, -100, 100, 200], None)["end"])

    def test_start_leave(self):
        tr = self.tr(time_ms=3000)        # start box ends at x -16: the hull leaves it at x 0 = 0 ms
        e = zone_check.check_run(tr, 3000, [3016, -100, 0, 3500, 100, 200], [-400, -100, 0, -16, 100, 200])
        self.assertAlmostEqual(e["start"], 0.0, delta=0.1)
        self.assertAlmostEqual(e["end"], 0.0, delta=0.1)
        e = zone_check.check_run(tr, 3000, None, [-400, -100, 0, 14, 100, 200])
        self.assertAlmostEqual(e["start"], 30.0, delta=0.1)
        self.assertNotIn("end", e)

    def test_ducked_hull(self):
        tr = self.tr(time_ms=3000, ducked=True)       # z 100, box top 70: the standing hull (36) reaches, ducked (18) not
        self.assertIsNone(zone_check.check_run(tr, 3000, [3016, -100, 0, 3500, 100, 70], None)["end"])
        tr = self.tr(time_ms=3000)
        self.assertIsNotNone(zone_check.check_run(tr, 3000, [3016, -100, 0, 3500, 100, 70], None)["end"])

    def test_verdict(self):
        self.assertEqual(zone_check.verdict([0, 3, -10])[0], "ok")
        v, why = zone_check.verdict([-60, -55, -50])
        self.assertEqual(v, "bias")
        self.assertIn("-55 ms", why)
        self.assertEqual(zone_check.verdict([0, 100])[0], "bad")
        self.assertIn("never", zone_check.verdict([0, None])[1])


class Maps(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.d)

    def make(self, m, est, end_box, start_box=None, runs=((101, 3000, 0), (102, 3100, 0), (103, 3200, 0)), tas=False):
        d = os.path.join(self.d, m)
        os.makedirs(os.path.join(d, "runs"))
        os.makedirs(os.path.join(d, "tas"))
        info = {"runs": [{"demo": 999, "time_ms": 1000, "tas": True}] if tas else []}
        for demo, t, shift in runs:
            info["runs"].append({"demo": demo, "time_ms": t})
            with open(os.path.join(d, "runs", f"{demo}.bin"), "wb") as fh:
                fh.write(track(t, shift=shift))
        with open(os.path.join(d, "runs.json"), "w") as fh:
            json.dump(info, fh)
        meta = {"env": {"SURF_ZONE": ",".join(str(v) for v in end_box)}, "sg": {"estimated": est}}
        if start_box:
            meta["start_zone"] = start_box
        with open(os.path.join(d, "tas", "pack.json"), "w") as fh:
            json.dump(meta, fh)

    def test_runs_at_different_speeds_disagree(self):
        # each run reaches x = t at its own time t, so a box at 3016 is right only for the 3000 ms run
        self.make("surf_a", ["end"], [3016, -100, 0, 9000, 100, 200])
        r = zone_check.check_map(self.d, "surf_a")
        self.assertEqual([x["end"] for x in r["runs"]], [0.0, -100.0, -200.0])
        self.assertEqual(r["verdict"], "bad")

    def test_ok_and_bias(self):
        # each run's track is shifted so that it reaches x 3000 at its own time: all finish at the same place
        runs = ((101, 3000, 0), (102, 3100, -100), (103, 3200, -200))
        self.make("surf_ok", ["end"], [3016, -100, 0, 9000, 100, 200], runs=runs, tas=True)
        self.make("surf_bias", ["end"], [2956, -100, 0, 9000, 100, 200], runs=runs)
        self.make("surf_known", [], [3016, -100, 0, 9000, 100, 200], runs=runs)
        ok = zone_check.check_map(self.d, "surf_ok")
        self.assertEqual(ok["verdict"], "ok")
        self.assertEqual(len(ok["runs"]), 3)                   # the TAS run is not one of them
        b = zone_check.check_map(self.d, "surf_bias")
        self.assertEqual(b["verdict"], "bias")
        self.assertAlmostEqual(b["runs"][0]["end"], -60.0, delta=0.2)
        self.assertIsNone(zone_check.check_map(self.d, "surf_known"))
        self.assertIsNone(zone_check.check_map(self.d, "surf_none"))

    def test_start_and_end(self):
        runs = ((101, 3000, 0), (102, 3100, -100))
        self.make("surf_p", ["start", "end"], [3016, -100, 0, 9000, 100, 200],
                  start_box=[-400, -100, 0, 34, 100, 200], runs=runs)
        r = zone_check.check_map(self.d, "surf_p")
        self.assertEqual(r["start"]["verdict"], "bad")         # run 1 leaves at 50 ms, run 2 at 150
        self.assertEqual(r["end"]["verdict"], "ok")

    def test_main_report(self):
        runs = ((101, 3000, 0), (102, 3100, -100))
        self.make("surf_ok", ["end"], [3016, -100, 0, 9000, 100, 200], runs=runs)
        self.make("surf_bad", ["end"], [3016, 500, 0, 9000, 600, 200], runs=runs)
        out = io.StringIO()
        with redirect_stdout(out):
            zone_check.main(["--data", self.d])
        with open(os.path.join(self.d, "zone_check.json")) as fh:
            rep = json.load(fh)
        self.assertEqual(rep["count"], {"ok": 1, "bias": 0, "bad": 1})
        self.assertIn("surf_bad: bad", out.getvalue())
        self.assertIn("never cross", out.getvalue())


class PlaneBoxes(unittest.TestCase):
    """tas_sg's plane boxes, timed by zone_check: a run whose origin crosses the plane at its timer's moment is timed
    at that moment, whichever way it goes"""

    def test_both_ways(self):
        import tas_sg
        for s in (1, -1):
            tr = [(t, s * t, 0.0, 100.0, False) for t in range(-500, 4000, 7)]    # x = s * t: crosses 0 at 0, 3000 at 3000
            st = tas_sg.plane_box({"axis": 0, "sign": s, "c": 0, "point": [0, 0, 100]}, True)
            en = tas_sg.plane_box({"axis": 0, "sign": s, "c": s * 3000, "point": [s * 3000, 0, 100]}, False)
            e = zone_check.check_run(tr, 3000, en, st)
            self.assertAlmostEqual(e["start"], 0.0, delta=0.1)
            self.assertAlmostEqual(e["end"], 0.0, delta=0.1)


if __name__ == "__main__":
    unittest.main()
