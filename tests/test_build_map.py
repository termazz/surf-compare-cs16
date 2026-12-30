import contextlib
import io
import json
import os
import tempfile
import unittest
from unittest import mock

import helpers
from helpers import Face, demo_frame, make_bsp, make_demo, quad
import build_map
import demo
import demo_head


def write(p, data):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as fh:
        fh.write(data if isinstance(data, bytes) else data.encode())


def run_demo(mapname, n=500, y=0.0, speed=1000.0):
    return make_demo([demo_frame(o, msec=ms) for o, ms in helpers.line_frames(n, start=(0.0, y, 64.0), vel=(speed, 0, 0))],
                     mapname)


class EndToEnd(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.cache, self.out = os.path.join(self.tmp, "cache"), os.path.join(self.tmp, "data")
        m = os.path.join(self.cache, "surf_t")
        rows = [{"name": "one", "time": "00:01.50", "demo": 11}, {"name": "nodemo", "time": "00:01.60", "demo": None},
                {"name": "two", "time": "00:01.70", "demo": 12}, {"name": "wrongmap", "time": "00:01.80", "demo": 13},
                {"name": "broken", "time": "00:01.90", "demo": 14}, {"name": "three", "time": "00:02.00", "demo": 15}]
        write(os.path.join(m, "records.html"), helpers.records_html(rows))
        bsp = make_bsp([Face(quad(-100, -500, 6000, 500, 0), (0, 0, 1))])
        write(os.path.join(m, "map.zip"), helpers.make_zip({"maps/surf_t.bsp": bsp}))
        write(os.path.join(m, "demos", "11.dem"), run_demo("surf_t"))
        write(os.path.join(m, "demos", "12.dem"), run_demo("surf_t", y=50.0, speed=900.0))
        write(os.path.join(m, "demos", "13.dem"), run_demo("surf_other"))
        write(os.path.join(m, "demos", "14.dem"), b"HLDEMO\0\0garbage")
        write(os.path.join(m, "demos", "15.dem"), run_demo("SURF_T", speed=800.0))

    def build(self, top=10):
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("no network in tests")), \
                contextlib.redirect_stdout(io.StringIO()) as log:
            built = build_map.build("surf_t", top, self.cache, self.out)
        return built, log.getvalue()

    def test_outputs(self):
        built, log = self.build()
        self.assertEqual([r["demo"] for r in built], [11, 12, 15])     # wrong map and broken demo skipped
        self.assertIn("demo is of surf_other, skipped", log)
        self.assertIn("demo 14 failed", log)
        d = os.path.join(self.out, "surf_t")
        for f in ("mesh.bin", "edges.bin", "runs.json"):
            self.assertTrue(os.path.exists(os.path.join(d, f)), f)
        info = json.loads(helpers.slurp(os.path.join(d, "runs.json")).decode("utf-8"))
        self.assertEqual(info["map"], "surf_t")
        self.assertEqual(info["fields"], ["t", "x", "y", "z", "yaw", "pitch", "speed", "vz", "flags", "nx", "ny", "nz"])
        self.assertEqual(len(info["runs"]), 3)
        self.assertIn("align", info)                                  # how the timer starts were found
        self.assertTrue(all(r["t0_method"] in ("aligned", "button", "post-roll") for r in info["runs"]))
        for r in info["runs"]:
            p = os.path.join(d, "runs", f"{r['demo']}.bin")
            self.assertEqual(os.path.getsize(p), 48 * r["frames"])
        idx = json.loads(helpers.slurp(os.path.join(self.out, "index.json")).decode("utf-8"))
        self.assertEqual(idx["maps"], [{"map": "surf_t", "runs": 3, "tas": False, "wr_ms": 1500, "wr_player": "one"}])
        self.assertFalse(os.path.exists(os.path.join(d, "demohead.dem")))    # client-recorded demos: no template
        self.assertIn("no demo template", log)

    def test_demo_shorter_than_its_run_is_skipped(self):
        write(os.path.join(self.cache, "surf_t", "demos", "12.dem"), run_demo("surf_t", n=100))    # 0.77 s of a 1.70 s run
        built, log = self.build()
        self.assertEqual([r["demo"] for r in built], [11, 15])
        self.assertIn("demo 12 holds 0.77 of 1.70 s, skipped", log)

    def test_demo_template_from_the_best_server_written_demo(self):
        g = [(o, (0.0, 0.0, 0.0), ms) for o, ms in helpers.line_frames(500, start=(0.0, 0.0, 64.0), vel=(1000.0, 0, 0))]
        sgd = helpers.make_sg_demo(g, "surf_t")
        write(os.path.join(self.cache, "surf_t", "demos", "11.dem"), sgd)
        built, log = self.build()
        self.assertEqual([r["demo"] for r in built], [11, 12, 15])
        h = helpers.slurp(os.path.join(self.out, "surf_t", "demohead.dem"))
        self.assertEqual(h, demo_head.head(sgd))

    def test_tas_without_a_timer_is_skipped_not_guessed(self):
        # these synthetic runs don't align (no shared start/finish), so a TAS can't be timed alike: skipped, said so
        frames = [demo.Frame(ms, o, (0.0, 0.0, 0.0), 1, 0) for o, ms in helpers.line_frames(300, (0.0, 0.0, 64.0),
                                                                                           (1000, 0, 0))]
        write(os.path.join(self.tmp, "t.bin"), helpers.make_tas_log(frames))
        cfg = os.path.join(self.tmp, "tas.json")
        write(cfg, json.dumps({"surf_t": {"file": os.path.join(self.tmp, "t.bin"), "time_ms": 1400}}))
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("no network in tests")), \
                contextlib.redirect_stdout(io.StringIO()) as log:
            built = build_map.build("surf_t", 10, self.cache, self.out, tas_config=cfg)
        self.assertNotIn("tas", [r["demo"] for r in built])
        self.assertIn("TAS: skipped", log.getvalue())

    def test_tas_with_its_own_timer_start_is_used(self):
        # tas.json's t0_ms (the TAS tool's own timer start): used as given, even where the runs give no timer
        frames = [demo.Frame(ms, o, (0.0, 0.0, 0.0), 1, 0) for o, ms in helpers.line_frames(300, (0.0, 0.0, 64.0),
                                                                                           (1000, 0, 0))]
        write(os.path.join(self.tmp, "t.bin"), helpers.make_tas_log(frames))
        cfg = os.path.join(self.tmp, "tas.json")
        write(cfg, json.dumps({"surf_t": {"file": os.path.join(self.tmp, "t.bin"), "time_ms": 1400, "t0_ms": 300}}))
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("no network in tests")),                 contextlib.redirect_stdout(io.StringIO()):
            built = build_map.build("surf_t", 10, self.cache, self.out, tas_config=cfg)
        t = next(r for r in built if r["demo"] == "tas")
        self.assertEqual((t["t0_method"], t["time_ms"], t["mismatch"]), ("given", 1400, False))
        write(cfg, json.dumps({"surf_t": {"file": os.path.join(self.tmp, "t.bin"), "time_ms": 1400, "t0_ms": "x"}}))
        with self.assertRaises(ValueError):
            build_map.build("surf_t", 10, self.cache, self.out, tas_config=cfg)

    def test_no_records_leaves_no_folder(self):
        write(os.path.join(self.cache, "surf_empty", "records.html"), helpers.records_html([]))
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("no network in tests")), \
                self.assertRaises(SystemExit):
            build_map.build("surf_empty", 5, self.cache, self.out)
        self.assertFalse(os.path.exists(os.path.join(self.out, "surf_empty")))

    def test_top_limits_demos(self):
        built, _ = self.build(top=2)
        self.assertEqual([r["demo"] for r in built], [11, 12])

    def test_rebuild_drops_tracks_no_longer_listed(self):
        # a TAS taken out of tas.json, a run that left the top N: their old track files must not stay online
        self.build()
        runs = os.path.join(self.out, "surf_t", "runs")
        write(os.path.join(runs, "tas.bin"), b"old tas")
        self.build(top=2)
        self.assertEqual(sorted(os.listdir(runs)), ["11.bin", "12.bin"])

    def test_index_keeps_other_maps(self):
        write(os.path.join(self.out, "index.json"), json.dumps({"maps": [{"map": "surf_a", "runs": 1, "wr_ms": 1,
                                                                            "wr_player": "x"}]}))
        self.build()
        idx = json.loads(helpers.slurp(os.path.join(self.out, "index.json")).decode("utf-8"))
        self.assertEqual([m["map"] for m in idx["maps"]], ["surf_a", "surf_t"])


if __name__ == "__main__":
    unittest.main()
