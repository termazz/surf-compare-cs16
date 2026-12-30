"""pipeline/tas_sg.py: a TAS editor pack from Surf Gateway data alone (spawn, timer, speed cap, teleports, starter),
on synthetic maps; with SC_SIM_ENVS (a folder of make_env.py's files) and SC_SG_DATA (those maps built by build_map:
<map>/runs.json and runs/), what it reads from the data is checked against those settings."""
import json
import os
import shutil
import struct
import tempfile
import unittest
from unittest import mock

import helpers
from helpers import Face, make_bsp, quad
import tas_sg

F = "<4i3f3ff3f3fi3f3fid"
ENVS, SG_DATA = os.environ.get("SC_SIM_ENVS"), os.environ.get("SC_SG_DATA")

ENTS = """{
"classname" "worldspawn"
}
{
"classname" "info_player_deathmatch"
"origin" "-500 0 100"
}
{
"classname" "info_player_start"
"origin" "10 20 100"
"angles" "0 270 0"
}
{
"classname" "info_player_start"
"origin" "90 20 100"
}
{
"classname" "info_teleport_destination"
"targetname" "stage2"
"origin" "1000 0 500"
}
{
"classname" "info_teleport_destination"
"targetname" "fast"
"origin" "3000 0 500"
}
{
"classname" "trigger_teleport"
"target" "fast"
"targetname" "keep1"
"model" "*1"
}
{
"classname" "trigger_teleport"
"target" "stage2"
"model" "*2"
}
"""


def bsp_file(tmp, ents=ENTS):
    p = os.path.join(tmp, "t.bsp")
    helpers.spit(p, make_bsp([Face(quad(-4000, -4000, 8000, 4000, 0), (0, 0, 1))], ents))
    return p


def track(points):
    """[(t ms, x, y, z, speed)] -> track records (12 floats)"""
    return [(t, x, y, z, 0.0, 0.0, sp, 0.0, 0.0, 0.0, 0.0, 0.0) for t, x, y, z, sp in points]


class Parts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)

    def test_spawn_is_the_first_player_start_one_up(self):
        origin, angles = tas_sg.spawn_of(bsp_file(self.tmp))
        self.assertEqual(origin, (10.0, 20.0, 101.0))
        self.assertEqual(angles, (0.0, 270.0, 0.0))
        only_dm = ENTS.replace("info_player_start", "info_x")
        self.assertEqual(tas_sg.spawn_of(bsp_file(self.tmp, only_dm))[0], (-500.0, 0.0, 101.0))
        with self.assertRaises(ValueError):
            tas_sg.spawn_of(bsp_file(self.tmp, only_dm.replace("info_player_deathmatch", "info_y")))

    def test_spawn_log_is_the_games_frame_zero(self):
        r = struct.unpack(F, tas_sg.spawn_log((1.0, 2.0, 3.0), (5.0, 90.0, 0.0)))
        self.assertEqual(r[1], 7)
        self.assertEqual((r[7], r[8]), (90.0, 5.0))                    # records: yaw, pitch
        self.assertEqual(r[11:14], (1.0, 2.0, 3.0))
        self.assertEqual(r[25], tas_sg.REM0)

    def test_timer_kinds(self):
        b1, b2 = [0, 0, 0, 10, 10, 10], [100, 100, 100, 110, 110, 110]
        t = tas_sg.timer_of({"timer": {"kind": "zones", "start": b1, "end": b2}})
        self.assertEqual((t["start"], t["end"], t["estimated"]), (("zone", b1), ("zone", b2), []))
        t = tas_sg.timer_of({"timer": {"kind": "known", "start": {"button": b1}, "stop": {"zone": b2}}})
        self.assertEqual((t["start"], t["end"]), (("button", b1), ("zone", b2)))
        t = tas_sg.timer_of({"timer": {"kind": "known", "start": {"trigger": b1}, "stop": {"button": b2}}})
        self.assertEqual((t["start"], t["end"]), (("zone", b1), ("button", b2)))
        t = tas_sg.timer_of({"timer": {"kind": "button", "start_box": b1, "finish_box": b2}})
        self.assertEqual((t["start"], t["end"]), (("button", b1), ("button", b2)))
        t = tas_sg.timer_of({"timer": {"kind": "planes", "start": {"axis": 0, "sign": 1, "c": 100, "point": [100, 5, 6]},
                                       "finish": {"axis": 2, "sign": -1, "c": -50, "point": [7, 8, -50]}}})
        self.assertEqual(t["estimated"], ["start", "end"])
        s, e = t["start"][1], t["end"][1]
        self.assertEqual((s[0], s[3]), (84 - tas_sg.PLANE_DEPTH, 84))     # before a +x start plane, a hull (16) short
        self.assertEqual((e[2], e[5]), (-86 - tas_sg.PLANE_DEPTH, -86))   # past a -z finish plane, a hull (36) below
        self.assertEqual((s[1], s[4]), (5 - tas_sg.PLANE_HALF, 5 + tas_sg.PLANE_HALF))
        for bad in ({"method": None, "why": "no start plane"}, None, {"timer": {"kind": "planes"}}):
            with self.assertRaises((ValueError, KeyError)):
                tas_sg.timer_of(bad)

    def test_end_from_the_runs_when_the_viewer_found_no_timer(self):
        d = os.path.join(self.tmp, "m")
        os.makedirs(os.path.join(d, "runs"))
        runs = [{"demo": "tas", "tas": True, "time_ms": 5}, {"demo": 1, "time_ms": 1000}, {"demo": 2, "time_ms": 900},
                {"demo": 3}]
        helpers.spit(os.path.join(d, "runs.json"), json.dumps({"align": {"why": "no finish plane"}, "runs": runs}).encode())
        for demo, x in ((1, 100.0), (2, 140.0)):
            recs = track([(t, x + t, 0, 50, 0) for t in range(0, 1200, 100)])
            helpers.spit(os.path.join(d, "runs", f"{demo}.bin"), b"".join(struct.pack("<12f", *r) for r in recs))
        t = tas_sg.end_from_runs(os.path.join(d, "runs.json"))
        self.assertEqual(t["start"], None)
        self.assertEqual(t["estimated"], ["end"])
        # along +x: the near face where the hull touches at the median finish (1100, 1040: 1070), less END_SLACK, 256 deep
        self.assertEqual(t["end"], ("zone", [1085.0, -64.0, -14.0, 1085.0 + tas_sg.PLANE_DEPTH, 64.0, 114.0]))
        helpers.spit(os.path.join(d, "runs.json"), json.dumps({"runs": [runs[0]]}).encode())
        self.assertIsNone(tas_sg.end_from_runs(os.path.join(d, "runs.json")))

    def test_end_from_the_runs_falling_through_the_finish(self):
        d = os.path.join(self.tmp, "f")
        os.makedirs(os.path.join(d, "runs"))
        helpers.spit(os.path.join(d, "runs.json"), json.dumps({"runs": [{"demo": 1, "time_ms": 1000}]}).encode())
        recs = track([(t, 10, 20, 500 - t, 0) for t in range(0, 1200, 100)])     # straight down, at z -500 at 1000
        helpers.spit(os.path.join(d, "runs", "1.bin"), b"".join(struct.pack("<12f", *r) for r in recs))
        box = tas_sg.end_from_runs(os.path.join(d, "runs.json"))["end"][1]
        self.assertEqual((box[2], box[5]), (-535.0 - tas_sg.PLANE_DEPTH, -535.0))  # the hull's feet touch its top
        self.assertEqual((box[0], box[3]), (10 - 64.0, 10 + 64.0))

    def test_zone_env(self):
        self.assertEqual(tas_sg.zone_env(("zone", [1, 2, 3, 4, 5, 6])), {"SURF_ZONE": "1,2,3,4,5,6", "SURF_ZONE_REACH": ""})
        e = tas_sg.zone_env(("button", [0, 0, 0, 10, 10, 10]))
        self.assertEqual(e["SURF_ZONE_REACH"], "0,0,0,10,10,10,64")
        self.assertEqual(e["SURF_ZONE"], "-64,-64,-64,74,74,74")

    def test_maxvel_from_the_wr(self):
        slow = track([(i * 8, i * 8 * 1.9, 0, 0, 1900) for i in range(50)])          # 1900 u/s in x
        self.assertEqual(tas_sg.maxvel_of(slow), (2000, 1900))
        mid = track([(i * 8, i * 8 * 2.8, -i * 8 * 1.0, 0, 3000) for i in range(50)])
        self.assertEqual(tas_sg.maxvel_of(mid)[0], 3500)
        fast = track([(i * 8, 0, i * 8 * 4.6, 0, 4600) for i in range(50)])
        self.assertEqual(tas_sg.maxvel_of(fast)[0], 8000)
        jump = track([(0, 0, 0, 0, 0), (8, 5000, 0, 0, 0), (16, 5010, 0, 0, 0)])   # a teleport is no speed
        self.assertEqual(tas_sg.maxvel_of(jump, breaks=[1])[0], 2000)

    def test_teleports_from_the_wr(self):
        bsp = bsp_file(self.tmp)
        recs = track([(-100, 0, 0, 36, 0), (0, 10, 0, 36, 300), (100, 900, 0, 36, 1200),
                      (108, 1000, 0, 537, 30), (200, 1100, 0, 537, 900),             # stage2: stopped
                      (208, 3000, 0, 537, 880), (300, 3200, 0, 537, 900),            # fast: speed kept
                      (308, 1000, 0, 537, 30), (400, 1000, 0, 537, 0)])              # stage2 again: listed once
        run = {"time_ms": 350, "breaks": [3, 5, 7]}
        t = tas_sg.teleports_of(bsp, run, recs)
        self.assertEqual(t, {"stage": [[1000.0, 0.0, 500.0]], "keepv": ["keep1"], "unmatched": 0})
        t = tas_sg.teleports_of(bsp, {"time_ms": 150, "breaks": [3, 5]}, recs)       # past the finish: not counted
        self.assertEqual(t["keepv"], [])
        far = track([(0, 0, 0, 0, 0), (10, 5000, 5000, 0, 0), (20, 0, 0, 0, 0)])
        self.assertEqual(tas_sg.teleports_of(bsp, {"time_ms": 100, "breaks": [1]}, far)["unmatched"], 1)

    def test_starter_waits_then_strafes(self):
        s = tas_sg.starter("surf_x", 123)
        self.assertIn("map surf_x;", s)
        self.assertIn("sv_maxvelocity 2000", s)
        self.assertIn("sv_maxvelocity 8000", tas_sg.starter("surf_x", 123, maxvel=8000))      # the speed the sim plays it at
        self.assertTrue(s.rstrip().endswith("s03-j-----|------|------|0.007605|123|-|600"))   # autojump
        self.assertIn("|-|-|92\n", s)
        self.assertNotIn("bxt_ch_set_pos", s)

    def test_starter_from_the_wrs_start_along_its_line(self):
        s = tas_sg.starter("surf_x", 0, n=100, pos=(1, 2.25, 3), steps=[10, 20.5, 30])
        self.assertIn("|-|-|20|bxt_give weapon_usp;bxt_ch_set_health 100000;bxt_ch_set_pos 1.000 2.250 3.000\n", s)
        lines = [l for l in s.splitlines() if l.startswith("s03")]
        per = int(tas_sg.STEP_MS / 1000 / 0.007605)                     # 32 frames a direction
        self.assertEqual([l.split("|")[4] for l in lines], ["10", "20.5", "30"])
        self.assertEqual([int(l.split("|")[6]) for l in lines], [per, per, 100 - 2 * per])

    def test_wr_start_and_steps(self):
        self.assertIsNone(tas_sg.wr_start([]))
        # standing 0.5 s at (100, 0), then along +x for 1 s, then along +y
        recs = [(t, 100.0, 0.0, 50.0, 90.0, 5.0) + (0,) * 6 for t in range(-500, 0, 10)]
        recs += [(t, 100.0 + t, 0.0, 50.0, 0, 0) + (0,) * 6 for t in range(0, 1000, 10)]
        recs += [(t, 1100.0, t - 1000.0, 50.0, 0, 0) + (0,) * 6 for t in range(1000, 3000, 10)]
        o, a = tas_sg.wr_start(recs)
        self.assertEqual((o, a), ((100.0, 0.0, 51.0), (5.0, 90.0, 0.0)))
        st = tas_sg.wr_steps(recs, frames=300)
        self.assertEqual(st[:3], [0.0, 0.0, 0.0])
        self.assertIn(90.0, st)
        self.assertGreaterEqual(len(st) * int(tas_sg.STEP_MS / 1000 / 0.007605), 300)
        self.assertEqual(tas_sg.wr_steps(recs[:50]), [])                  # never moves

    def test_datum_below_the_map(self):
        self.assertLessEqual(tas_sg.datum_of(bsp_file(self.tmp)), -64)


@unittest.skipUnless(shutil.which("node"), "node")
class Build(unittest.TestCase):
    def _far_wr(self, tmp):
        bsp = bsp_file(tmp)
        d = os.path.join(tmp, "data", "surf_t")
        os.makedirs(os.path.join(d, "runs"))
        align = {"method": "zones", "timer": {"kind": "zones", "start": [300, -200, 0, 700, 200, 300],
                                              "end": [3500, -500, 0, 4000, 500, 1000]}}
        helpers.spit(os.path.join(d, "runs.json"), json.dumps({"align": align,
                                                               "runs": [{"demo": 7, "time_ms": 350}]}).encode())
        recs = track([(-100, 500, 0, 37, 0), (0, 520, 0, 37, 300), (300, 900, 0, 37, 1200)])
        helpers.spit(os.path.join(d, "runs", "7.bin"), b"".join(struct.pack("<12f", *r) for r in recs))
        return bsp, d

    def test_starts_where_the_wr_stands_after_the_wait(self):
        # the synthetic map has no collision for the sim (everything falls), so the wait is the sim's play faked:
        # standing at (505, 2, 36) after it, near the WR's start (500, 0, 38)
        real = tas_sg.play

        def fake(out, script, n):
            if script.endswith("idle.hltas"):
                return [(0,) * 18 + (505.0, 2.0, 36.0) + (0, 0, 0, 1, 0.8)] * n
            return real(out, script, n)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tas_sg, "play", fake):
            bsp, d = self._far_wr(tmp)
            meta = tas_sg.build("surf_t", bsp, os.path.join(d, "runs.json"), os.path.join(d, "tas"),
                                os.path.join(tmp, "work"))
            self.assertEqual(meta["sg"]["spawn"], [505.0, 2.0, 37.0])
            self.assertEqual(meta["sg"]["spawn_from"], "the WR's start")
            with open(os.path.join(d, "tas", "base.hltas"), encoding="utf-8") as fh:
                self.assertIn(";bxt_ch_set_pos 505.000 2.000 37.000\n", fh.read())

    def test_the_maps_spawn_when_nobody_stands_at_the_wrs_start(self):
        with tempfile.TemporaryDirectory() as tmp:
            bsp, d = self._far_wr(tmp)                       # the sim falls through the synthetic floor
            meta = tas_sg.build("surf_t", bsp, os.path.join(d, "runs.json"), os.path.join(d, "tas"),
                                os.path.join(tmp, "work"))
            self.assertEqual(meta["sg"]["spawn"], [10.0, 20.0, 101.0])
            self.assertEqual(meta["sg"]["spawn_from"], "the map's spawn")
            with open(os.path.join(d, "tas", "base.hltas"), encoding="utf-8") as fh:
                self.assertNotIn("bxt_ch_set_pos", fh.read())

    def test_pack_from_the_map_and_its_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            bsp = bsp_file(tmp)
            d = os.path.join(tmp, "data", "surf_t")
            os.makedirs(os.path.join(d, "runs"))
            align = {"method": "zones", "timer": {"kind": "zones", "start": [-200, -200, 0, 200, 200, 300],
                                                  "end": [3500, -500, 0, 4000, 500, 1000]}}
            runs = [{"demo": "tas", "tas": True}, {"demo": 7, "time_ms": 350, "breaks": [3, 5]}]
            helpers.spit(os.path.join(d, "runs.json"), json.dumps({"align": align, "runs": runs}).encode())
            recs = track([(-100, 0, 0, 36, 0), (0, 10, 0, 36, 300), (150, 10, 300, 36, 1200),
                          (158, 1000, 0, 537, 30), (200, 1050, 0, 537, 900), (208, 3000, 0, 537, 880),
                          (300, 3100, 0, 537, 900)])
            helpers.spit(os.path.join(d, "runs", "7.bin"), b"".join(struct.pack("<12f", *r) for r in recs))
            models = [(0, 0, 0, 10, 0, 0, 0, 10, 0)]
            meta = tas_sg.build("surf_t", bsp, os.path.join(d, "runs.json"), os.path.join(d, "tas"),
                                os.path.join(tmp, "work"), models)
            self.assertEqual(meta["start"], 2)
            self.assertEqual(meta["first"], 112)
            self.assertEqual(meta["start_zone"], [-200, -200, 0, 200, 200, 300])
            self.assertEqual(meta["start_shift"], 0)
            self.assertEqual(meta["stage_teleports"], [[1000.0, 0.0, 500.0]])
            self.assertEqual(meta["env"]["SURF_KEEPV_TELE"], "keep1")
            self.assertEqual(meta["env"]["SURF_ZONE"], "3500,-500,0,4000,500,1000")
            self.assertEqual(meta["env"]["SURF_MAXVEL"], "2000")
            self.assertEqual(meta["rules"], "models=/m/models.tris")
            self.assertEqual([s["name"] for s in meta["scripts"]], ["starter"])        # no banked best
            self.assertEqual(meta["sg"]["wr"], 7)
            self.assertEqual(meta["sg"]["yaw"], "the WR's heading")
            self.assertFalse(os.path.exists(os.path.join(d, "tas", "best.hltas")))
            with open(os.path.join(d, "tas", "base.hltas"), encoding="utf-8") as fh:
                first = [l for l in fh.read().splitlines() if l.startswith("s03")][0]
            self.assertAlmostEqual(float(first.split("|")[4]), 90, delta=3)  # the WR heads +y first (then teleports)
            bin_ = helpers.slurp(os.path.join(d, "tas", "pack.bin"))
            st = next(f for f in meta["files"] if f["name"] == "start.bin")
            log = bin_[st["offset"]:st["offset"] + st["size"]]
            self.assertEqual(len(log), 3 * 108)                             # frames 0..2, the sim's own
            for i in range(3):
                r = struct.unpack_from(F, log, i * 108)
                self.assertEqual((r[7], r[8]), (270.0, 0.0))                 # the spawn's view
            r0 = struct.unpack_from(F, log, 0)
            self.assertEqual(r0[11:14], (10.0, 20.0, 101.0))
            mt = next(f for f in meta["files"] if f["name"] == "models.tris")
            self.assertEqual(bin_[mt["offset"]:mt["offset"] + 4], struct.pack("<I", 1))
            recs = tas_sg.play(os.path.join(d, "tas"), os.path.join(d, "tas", "base.hltas"), 200)
            self.assertEqual(len(recs), 200)                                # the starter plays on the pack
            self.assertEqual(recs[1][18:21], struct.unpack_from(F, log, 108)[18:21])


@unittest.skipUnless(ENVS and SG_DATA and os.path.isdir(ENVS or "") and os.path.isdir(SG_DATA or ""),
                     "SC_SIM_ENVS and SC_SG_DATA")
class AgainstSurfTas(unittest.TestCase):
    """the speed cap and teleports read from each map's WR match its make_env.py settings; its stage list is in
    the WR's order (the settings' may leave out a start or end teleport the WR passes)"""

    def test_maps(self):
        n = 0
        for f in sorted(os.listdir(ENVS)):
            m = f[:-5]
            runs = os.path.join(SG_DATA, m, "runs.json")
            if not f.endswith(".json") or not os.path.exists(runs):
                continue
            with open(os.path.join(ENVS, f), encoding="utf-8") as fh:
                cfg = json.load(fh)
            with self.subTest(map=m):
                run, recs = tas_sg._wr(runs)
                if not recs:
                    continue
                n += 1
                maxvel, _ = tas_sg.maxvel_of(recs, run.get("breaks") or ())
                self.assertEqual(str(maxvel), cfg["env"]["SURF_MAXVEL"])
                t = tas_sg.teleports_of(cfg["bsp"], run, recs)
                self.assertEqual(",".join(t["keepv"]), cfg["env"].get("SURF_KEEPV_TELE", ""))
                it = iter(t["stage"])
                for p in cfg.get("stage_teleports") or []:
                    self.assertTrue(any(sum((a - b) ** 2 for a, b in zip(p, q)) < 100 ** 2 for q in it), p)
        self.assertGreater(n, 0)


if __name__ == "__main__":
    unittest.main()
