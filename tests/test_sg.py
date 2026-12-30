import os
import tempfile
import unittest
from unittest import mock

import helpers  # noqa: F401  (sets sys.path)
import sg


class FakeResp:
    def __init__(self, data):
        self.data = data

    def read(self, n=-1):
        return self.data if n < 0 else self.data[:n]

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class TimeParse(unittest.TestCase):
    def test_formats(self):
        self.assertEqual(sg._ms("00:27.02"), 27020)
        self.assertEqual(sg._ms("01:02.50"), 62500)
        self.assertEqual(sg._ms("1:02:03.45"), 3723450)
        self.assertEqual(sg._ms("59.99"), 59990)

    def test_bad(self):
        with self.assertRaises(ValueError):
            sg._ms("--")


class Records(unittest.TestCase):
    ROWS = [
        {"rank": '<span class="text-rank-gold">🥇</span>', "name": "player1", "steam": "STEAM_0%3A1%3A12345678",
         "time": "00:27.02", "date": "2026-11-06", "ver": "10210", "fps": "131", "demo": 295675},
        {"name": "A &amp; B", "time": "00:28.39", "demo": 126148},
        {"name": "nodemo", "time": "00:32.01", "demo": None},
        {"name": "slow", "time": "01:05.10", "fps": "99.5", "demo": 7},
    ]

    def test_parse(self):
        runs = sg.parse_records(helpers.records_html(self.ROWS))
        self.assertEqual([r["rank"] for r in runs], [1, 2, 3, 4])
        self.assertEqual(runs[0]["player"], "player1")
        self.assertEqual(runs[0]["steam"], "STEAM_0:1:12345678")
        self.assertEqual(runs[0]["time_ms"], 27020)
        self.assertEqual(runs[0]["date"], "2026-11-06")
        self.assertEqual(runs[0]["demo"], 295675)
        self.assertEqual(runs[1]["player"], "A & B")             # entities unescaped
        self.assertIsNone(runs[2]["demo"])                        # a run without a demo
        self.assertEqual(runs[3]["time_ms"], 65100)
        self.assertEqual(runs[3]["fps"], "99.5")

    def test_page_offset(self):
        runs = sg.parse_records(helpers.records_html(self.ROWS[:2]), page_no=3)
        self.assertEqual([r["rank"] for r in runs], [31, 32])

    def test_ignores_broken_rows(self):
        html = helpers.records_html(self.ROWS[:1]).replace("00:27.02", "DNF")
        self.assertEqual(sg.parse_records(html), [])
        self.assertEqual(sg.parse_records("<html>no table</html>"), [])

    def test_real_page_if_cached(self):
        p = os.path.join(helpers.REAL, "cache", "surf_nfsdrag", "records.html")
        if not os.path.exists(p):
            self.skipTest("no cached nfsdrag records page")
        with open(p, encoding="utf-8") as fh:
            runs = sg.parse_records(fh.read())
        self.assertEqual(len(runs), 15)
        self.assertEqual((runs[0]["player"], runs[0]["time_ms"], runs[0]["demo"]), ("player1", 27020, 295675))
        self.assertIsNone(runs[6]["demo"])


class Fetch(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        sg._last[0] = 0.0
        sg.GAP_FILE[0] = None

    def tearDown(self):
        sg.GAP_FILE[0] = None

    def test_gap_holds_across_processes(self):
        # another process's request 2 s ago, recorded in the cache folder: this one waits the rest of the gap
        sg._use_cache(self.tmp)
        helpers.spit(sg.GAP_FILE[0], b"1000.0")
        sleeps = []
        with mock.patch("urllib.request.urlopen", return_value=FakeResp(b"d")), \
                mock.patch("time.time", side_effect=lambda: 1002.0), \
                mock.patch("time.sleep", side_effect=lambda s: sleeps.append(s)):
            sg.MIN_GAP_S = 10.0
            sg.fetch("https://x/1", os.path.join(self.tmp, "1"))
        self.assertEqual(sleeps, [8.0])
        self.assertEqual(float(helpers.slurp(sg.GAP_FILE[0])), 1002.0)
        self.assertFalse(os.path.exists(sg.GAP_FILE[0] + ".lock"))      # the lock is released

    def test_slow_down_stops_the_build(self):
        import urllib.error
        err = urllib.error.HTTPError("https://x/f", 429, "Too Many Requests", {}, None)
        with mock.patch("urllib.request.urlopen", side_effect=err):
            with self.assertRaises(sg.SlowDown):
                sg.fetch("https://x/f", os.path.join(self.tmp, "f"))

    def test_map_names_and_demo_ids_are_checked(self):
        for bad in ("../x", "a/b", "", "surf x", "x" * 70):
            with self.assertRaises(ValueError):
                sg.records(bad, self.tmp)
        with self.assertRaises(ValueError):
            sg.demo("surf_x", "12/../../x", self.tmp)

    def test_cached_file_is_not_downloaded(self):
        dest = os.path.join(self.tmp, "a", "f.bin")
        os.makedirs(os.path.dirname(dest))
        helpers.spit(dest, b"old")
        with mock.patch("urllib.request.urlopen") as uo:
            self.assertEqual(sg.fetch("https://x/f", dest), dest)
            uo.assert_not_called()
        self.assertEqual(helpers.slurp(dest), b"old")

    def test_download_writes_atomically_with_user_agent(self):
        dest = os.path.join(self.tmp, "b", "f.bin")
        with mock.patch("urllib.request.urlopen", return_value=FakeResp(b"data")) as uo:
            sg.fetch("https://x/f", dest)
            req = uo.call_args[0][0]
            self.assertEqual(req.get_header("User-agent"), sg.UA)
        self.assertEqual(helpers.slurp(dest), b"data")
        self.assertFalse(os.path.exists(dest + ".part"))

    def test_requests_are_spaced(self):
        sleeps = []
        clock = [1000.0]
        with mock.patch("urllib.request.urlopen", return_value=FakeResp(b"d")), \
                mock.patch("time.time", side_effect=lambda: clock[0]), \
                mock.patch("time.sleep", side_effect=lambda s: sleeps.append(s)):
            sg.MIN_GAP_S = 10.0
            sg.fetch("https://x/1", os.path.join(self.tmp, "1"))
            clock[0] += 3.0
            sg.fetch("https://x/2", os.path.join(self.tmp, "2"))
        self.assertEqual(len(sleeps), 1)
        self.assertAlmostEqual(sleeps[0], 7.0)

    def test_size_cap(self):
        dest = os.path.join(self.tmp, "big")
        with mock.patch.object(sg, "MAX_BYTES", 10), \
                mock.patch("urllib.request.urlopen", return_value=FakeResp(b"x" * 11)):
            with self.assertRaises(ValueError):
                sg.fetch("https://x/big", dest)
        self.assertFalse(os.path.exists(dest))

    def test_failed_download_leaves_nothing(self):
        dest = os.path.join(self.tmp, "fail")
        with mock.patch("urllib.request.urlopen", side_effect=OSError("down")):
            with self.assertRaises(OSError):
                sg.fetch("https://x/f", dest)
        self.assertFalse(os.path.exists(dest))


class MapZip(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def put_zip(self, files, name="surf_x"):
        os.makedirs(os.path.join(self.tmp, name), exist_ok=True)
        with open(os.path.join(self.tmp, name, "map.zip"), "wb") as fh:
            fh.write(helpers.make_zip(files))

    def test_picks_the_maps_own_bsp(self):
        self.put_zip({"maps/other.bsp": b"OTHER", "maps/surf_x.bsp": b"MINE", "readme.txt": b"hi"})
        p = sg.bsp("surf_x", self.tmp)
        self.assertEqual(helpers.slurp(p), b"MINE")
        self.assertEqual(p, os.path.join(self.tmp, "surf_x", "surf_x.bsp"))

    def test_falls_back_to_any_bsp_and_ignores_paths(self):
        self.put_zip({"../../evil/SURF_Y_v2.bsp": b"V2"})
        p = sg.bsp("surf_x", self.tmp)
        self.assertEqual(helpers.slurp(p), b"V2")
        self.assertTrue(p.startswith(self.tmp))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "..", "evil")))

    def test_no_bsp(self):
        self.put_zip({"readme.txt": b"hi"})
        with self.assertRaises(ValueError):
            sg.bsp("surf_x", self.tmp)

    def test_oversized_bsp(self):
        self.put_zip({"maps/surf_x.bsp": b"x" * 100})
        with mock.patch.object(sg, "MAX_BYTES", 50):
            with self.assertRaises(ValueError):
                sg.bsp("surf_x", self.tmp)


if __name__ == "__main__":
    unittest.main()
