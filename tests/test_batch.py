"""pipeline/batch.py: many maps unattended - resumes, notes failures and goes on, waits when Surf Gateway asks"""
import json
import os
import sys
import tempfile
import types
import unittest
import zipfile
from unittest import mock

import helpers

sys.path.insert(0, os.path.join(helpers.ROOT, "pipeline"))
import batch  # noqa: E402
import sg  # noqa: E402


def opts(d, **kw):
    a = types.SimpleNamespace(top=10, cache=os.path.join(d, "cache"), out=os.path.join(d, "data"), tas=None,
                              rebuild=False, retry_failed=False, slim=False)
    os.makedirs(a.cache, exist_ok=True)
    os.makedirs(a.out, exist_ok=True)
    a.__dict__.update(kw)
    return a


def built(a, m):
    os.makedirs(os.path.join(a.out, m), exist_ok=True)
    open(os.path.join(a.out, m, "runs.json"), "w").close()


class Batch(unittest.TestCase):
    def test_failures_noted_and_the_batch_goes_on_then_resumes(self):
        d = tempfile.mkdtemp()
        a = opts(d)
        calls = []

        def build(m):
            calls.append(m)
            if m == "surf_bad":
                raise ValueError("broken bsp")
            if m == "surf_none":
                raise SystemExit("surf_none: no records")
            built(a, m)
        st = batch.run(["surf_a", "surf_bad", "surf_none", "surf_b", "surf_a"], a, log=lambda *x: None, build=build)
        self.assertEqual(calls, ["surf_a", "surf_bad", "surf_none", "surf_b"])          # each once, in order
        self.assertEqual({m: v["status"] for m, v in st["maps"].items()},
                         {"surf_a": "done", "surf_bad": "failed", "surf_none": "failed", "surf_b": "done"})
        self.assertIn("broken bsp", st["maps"]["surf_bad"]["why"])
        self.assertEqual(st["maps"]["surf_none"]["why"], "surf_none: no records")
        saved = json.load(open(os.path.join(a.cache, "batch_state.json"), encoding="utf-8"))
        self.assertEqual(saved["maps"]["surf_b"]["status"], "done")
        calls.clear()                                       # a second run: nothing left
        batch.run(["surf_a", "surf_bad", "surf_none", "surf_b", "surf_c"], a, log=lambda *x: None, build=build)
        self.assertEqual(calls, ["surf_c"])
        calls.clear()
        batch.run(["surf_a", "surf_bad"], opts(d, retry_failed=True), log=lambda *x: None, build=build)
        self.assertEqual(calls, ["surf_bad"])
        calls.clear()
        os.remove(os.path.join(a.out, "surf_a", "runs.json"))   # its build got deleted: built again
        batch.run(["surf_a", "surf_b"], a, log=lambda *x: None, build=build)
        self.assertEqual(calls, ["surf_a"])
        calls.clear()
        batch.run(["surf_a", "surf_b"], opts(d, rebuild=True), log=lambda *x: None, build=build)
        self.assertEqual(calls, ["surf_a", "surf_b"])

    def test_tas_sg_packs_maps_without_their_own_and_a_failure_is_extra(self):
        d = tempfile.mkdtemp()
        a = opts(d, tas_sg=True)
        own = os.path.join(a.out, "surf_own", "tas")
        os.makedirs(own)
        with open(os.path.join(own, "pack.json"), "w") as fh:
            json.dump({"map": "surf_own"}, fh)                # a pack of its own (tas_pack.py): no "sg"
        calls = []

        def pack(m, data, cache, log=print):
            calls.append(m)
            if m == "surf_bad":
                raise ValueError("the timer's end is not known")
            return {"end": "zone", "start": "zone", "estimated": [], "stages": 2, "maxvel": 2000, "spawn": [0, 0, 0]}
        with mock.patch.object(batch.tas_sg, "build_map", pack):
            st = batch.run(["surf_a", "surf_own", "surf_bad"], a, log=lambda *x: None, build=lambda m: built(a, m))
        self.assertEqual(calls, ["surf_a", "surf_bad"])
        self.assertEqual(st["maps"]["surf_a"]["tas_sg"], {"end": "zone", "start": "zone", "estimated": [], "stages": 2,
                                                          "maxvel": 2000})
        self.assertEqual(st["maps"]["surf_bad"]["status"], "done")          # the viewer's map is still built
        self.assertIn("not known", st["maps"]["surf_bad"]["tas_sg"]["failed"])
        self.assertNotIn("tas_sg", st["maps"]["surf_own"])

    def test_slow_down_waits_and_retries_then_stops(self):
        d = tempfile.mkdtemp()
        a = opts(d)
        slept, tries = [], {"n": 0}

        def build(m):
            tries["n"] += 1
            if tries["n"] <= 2:
                raise sg.SlowDown("503")
            built(a, m)
        st = batch.run(["surf_a"], a, log=lambda *x: None, sleep=slept.append, build=build)
        self.assertEqual(slept, list(batch.WAITS_S[:2]))
        self.assertEqual(st["maps"]["surf_a"]["status"], "done")

        def always(m):
            raise sg.SlowDown("429")
        slept.clear()
        st = batch.run(["surf_b", "surf_c"], a, log=lambda *x: None, sleep=slept.append, build=always)
        self.assertEqual(slept, list(batch.WAITS_S))
        self.assertNotIn("surf_b", st["maps"])              # not failed: the next run tries it again
        self.assertNotIn("surf_c", st["maps"])              # and the batch stopped

    def test_bad_names_never_reach_the_build(self):
        d = tempfile.mkdtemp()
        st = batch.run(["../etc"], opts(d), log=lambda *x: None, build=lambda m: self.fail("built"))
        self.assertEqual(st["maps"]["../etc"]["status"], "failed")

    def test_slim_keeps_bsp_and_models_drops_zip_and_demos(self):
        d = tempfile.mkdtemp()
        m = os.path.join(d, "surf_a")
        os.makedirs(os.path.join(m, "demos"))
        open(os.path.join(m, "surf_a.bsp"), "wb").write(b"bsp")
        open(os.path.join(m, "records.html"), "w").write("r")
        open(os.path.join(m, "demos", "1.dem"), "wb").write(b"x" * 1000)
        with zipfile.ZipFile(os.path.join(m, "map.zip"), "w") as zf:
            zf.writestr("models/ramps/r1.mdl", b"IDST")
            zf.writestr("maps/surf_a.bsp", b"bsp")
            zf.writestr("../evil.mdl", b"no")
        freed = batch.slim(d, "surf_a")
        self.assertGreater(freed, 1000)
        self.assertFalse(os.path.exists(os.path.join(m, "map.zip")))
        self.assertFalse(os.path.exists(os.path.join(m, "demos")))
        self.assertTrue(os.path.exists(os.path.join(m, "surf_a.bsp")))
        self.assertTrue(os.path.exists(os.path.join(m, "records.html")))
        self.assertEqual(open(os.path.join(m, "models", "ramps", "r1.mdl"), "rb").read(), b"IDST")
        self.assertFalse(os.path.exists(os.path.join(d, "evil.mdl")))

    def test_game_folders_seed_maps_and_models(self):
        hl = tempfile.mkdtemp()
        for sub in ("cstrike_downloads/maps", "cstrike_downloads/models/r", "cstrike/maps"):
            os.makedirs(os.path.join(hl, *sub.split("/")))
        open(os.path.join(hl, "cstrike_downloads", "maps", "surf_x.bsp"), "wb").write(b"BSP")
        open(os.path.join(hl, "cstrike", "maps", "de_dust.bsp"), "wb").write(b"D")
        open(os.path.join(hl, "cstrike_downloads", "models", "r", "a.mdl"), "wb").write(b"IDST")
        cache = tempfile.mkdtemp()
        with mock.patch.object(sg, "HL_DIR", hl):
            self.assertEqual(sg.local_maps(), {"surf_x", "de_dust"})
            self.assertTrue(sg.seed_bsp("surf_x", cache))
            self.assertEqual(open(os.path.join(cache, "surf_x", "surf_x.bsp"), "rb").read(), b"BSP")
            self.assertFalse(sg.seed_bsp("surf_none", cache))
            self.assertIsNone(sg.local_file("maps/../../secret.bsp"))         # only game paths
            self.assertIsNone(sg.local_file("cfg/config.cfg"))
            self.assertEqual(sg.model("surf_x", "models/r/a.mdl", cache), b"IDST")   # no download

    def test_map_list_page_and_from_game(self):
        row = ('<tr><td><a href="/maps/{0}/records">{0}</a></td><td>p 00:10.00</td><td>N/A</td><td>N/A</td>'
               '<td>{1}</td></tr>')
        page = ("<table><tr><th>Map</th><th>WR</th><th>D</th><th>Q</th><th>Completions</th></tr>"
                + row.format("surf_x", 12) + row.format("surf_y", 0) + row.format("surf_z", 300)
                + "</table><span>660 total &mdash; Page 1 of 14</span>")
        rows, n = sg.parse_map_list(page)
        self.assertEqual(n, 14)
        self.assertEqual(rows, [{"map": "surf_x", "completions": 12}, {"map": "surf_y", "completions": 0},
                                {"map": "surf_z", "completions": 300}])
        with mock.patch.object(sg, "local_maps", return_value={"surf_x", "surf_y", "surf_z", "surf_mine"}), \
                mock.patch.object(sg, "map_list", return_value=rows):
            self.assertEqual(batch.from_game("c", log=lambda *x: None), ["surf_z", "surf_x"])   # finished ones, most first

    def test_list_file(self):
        p = os.path.join(tempfile.mkdtemp(), "maps.txt")
        open(p, "w", encoding="utf-8").write("# surf maps\nsurf_a\n\n  surf_b  # fast one\n")
        self.assertEqual(batch.read_list(p), ["surf_a", "surf_b"])


if __name__ == "__main__":
    unittest.main()
