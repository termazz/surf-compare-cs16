import contextlib
import io
import json
import os
import struct
import tempfile
import unittest

import helpers
import align
import build_map
import bspmesh
import demo
import tas
from test_align import run as zone_run

TAS_DIR = os.environ.get("SC_TAS", "")             # a folder of TAS run logs (the test on real ones skips without)


def tas_run(speed=420.0, x0=-500.0, tail_ms=800):
    """a TAS-like run on the test_align zone map: from x0 through the start (x = -16) to past the finish (4984)"""
    frames, official, start = zone_run(speed, x0, tail_ms)
    return frames, official, start


class Reader(unittest.TestCase):
    def test_round_trip_uses_pre_move_origin_and_demo_angle_order(self):
        fr = [demo.Frame(8 - (i % 3 == 2), (float(i), 2.0 * i, 64.0), (5.0, 90.0 + i, 0.0), i % 2, 32 * (i % 2))
              for i in range(10)]
        back = tas.read(helpers.make_tas_log(fr))
        self.assertEqual([f.origin for f in back], [f.origin for f in fr])
        self.assertEqual([f.angles for f in back], [f.angles for f in fr])
        self.assertEqual([(f.msec, f.buttons, f.onground) for f in back], [(f.msec, f.buttons, f.onground) for f in fr])

    def test_bad_files(self):
        with self.assertRaises(ValueError):
            tas.read(b"")
        with self.assertRaises(ValueError):
            tas.read(b"x" * 107)
        bad = bytearray(helpers.make_tas_log([demo.Frame(8, (0.0, 0.0, 0.0), (0.0, 0.0, 0.0), 0, 0)]))
        struct.pack_into("<i", bad, 4, 9999)                       # msec
        with self.assertRaises(ValueError):
            tas.read(bytes(bad))

    def test_config(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(tas.config(os.path.join(d, "none.json")), {})
            p = os.path.join(d, "tas.json")
            helpers.spit(p, json.dumps({"surf_a": {"file": "x.bin", "time_ms": 1234.5}}).encode())
            self.assertEqual(tas.config(p)["surf_a"]["time_ms"], 1234.5)
            for bad in ([], {"surf_a": {"time_ms": 1}}, {"surf_a": {"file": "x", "time_ms": "1"}}):
                helpers.spit(p, json.dumps(bad).encode())
                with self.assertRaises(ValueError):
                    tas.config(p)


class Timing(unittest.TestCase):
    def map_report(self):
        runs = [zone_run(330, -600, 1890), zone_run(360, -900, 2090), zone_run(345, -450, 2040, y=40),
                zone_run(320, -700, 1960, y=-30)]
        _, rep = align.align([(f, T) for f, T, _ in runs])
        self.assertEqual(rep["method"], "aligned")
        return rep

    def test_tas_timed_on_the_maps_planes(self):
        rep = self.map_report()
        frames, official, start = tas_run()
        t0, measured, how = align.time_run(frames, rep)
        self.assertEqual(how, "aligned")
        self.assertLessEqual(abs(t0 - start), 25)
        self.assertLessEqual(abs(measured - official), 25)

    def test_far_crossings_of_the_plane_dont_count(self):
        rep = self.map_report()
        frames, official, start = tas_run()
        # the same run shifted 2000 u sideways: crosses the same infinite planes, but far from where the runs did
        moved = [demo.Frame(f.msec, (f.origin[0], f.origin[1] + 2000, f.origin[2]), f.angles, 0, 0) for f in frames]
        self.assertIsNone(align.time_run(moved, rep))

    def test_no_timer_no_time(self):
        frames, _, _ = tas_run()
        self.assertIsNone(align.time_run(frames, {"method": "post-roll"}))

    def test_add_tas_writes_track_and_flags_a_mismatch(self):
        rep = self.map_report()
        frames, official, start = tas_run()
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "runs"))
            log = os.path.join(d, "t.bin")
            helpers.spit(log, helpers.make_tas_log(frames))
            with contextlib.redirect_stdout(io.StringIO()):
                entry, fr = build_map.add_tas(d, {"file": log, "time_ms": official, "note": "n"}, rep)
                self.assertEqual((entry["demo"], entry["tas"], entry["mismatch"]), ("tas", True, False))
                self.assertEqual(entry["note"], "n")
                self.assertEqual(os.path.getsize(os.path.join(d, "runs", "tas.bin")), 48 * entry["frames"])
                wrong, _ = build_map.add_tas(d, {"file": log, "time_ms": official + 300}, rep)
                self.assertTrue(wrong["mismatch"])                     # tas.json's time doesn't fit the file
                self.assertIsNone(build_map.add_tas(d, {"file": os.path.join(d, "missing.bin"), "time_ms": 1}, rep))

    def test_real_tas_runs_if_present(self):
        """two TAS runs with known times, timed on the Surf Gateway runs' fitted start/finish"""
        cases = {"surf_ancientmemories": ("ancient/best_server22207.bin", 22207,
                                         {296086: 22530, 294931: 22550, 36169: 22740, 36166: 22930, 36168: 23010}),
                 "surf_lowestbidder": ("lowestbidder/best_entry25794.9.bin", 25794.9,
                                      {22712: 26910, 131022: 26940, 131011: 27570, 131012: 27650, 131027: 27670})}
        for m, (f, official, runs) in cases.items():
            d = os.path.join(helpers.REAL, "cache", m)
            p = os.path.join(TAS_DIR, f)
            if not os.path.exists(p) or not all(os.path.exists(os.path.join(d, "demos", f"{k}.dem")) for k in runs):
                self.skipTest(f"no TAS file or cached demos for {m}")
            dem = [(demo.read(helpers.slurp(os.path.join(d, "demos", f"{k}.dem")))[1], T) for k, T in runs.items()]
            _, rep = align.align(dem, bspmesh.buttons(os.path.join(d, m + ".bsp")))
            t0, measured, how = align.time_run(tas.read(helpers.slurp(p)), rep)
            self.assertLessEqual(abs(measured - official), 15, (m, measured))


if __name__ == "__main__":
    unittest.main()
