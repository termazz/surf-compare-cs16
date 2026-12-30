"""The real page in headless Chrome against a synthetic map: it must load, list the runs, compare at gates, and log no
JavaScript errors. Also checks serve.py doesn't hand out files outside web/ and data/. Skips without Chrome."""
import contextlib
import io
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import helpers
from helpers import Face, demo_frame, make_bsp, make_demo, quad
import build_map

CHROME = next((p for p in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                           r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                           "/usr/bin/google-chrome", "/usr/bin/chromium") if os.path.exists(p)), None)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Page(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cache, cls.data = os.path.join(cls.tmp, "cache"), os.path.join(cls.tmp, "data")
        m = os.path.join(cache, "surf_t")
        os.makedirs(os.path.join(m, "demos"))
        rows = [{"name": "alpha", "time": "00:02.00", "demo": 1}, {"name": "beta", "time": "00:02.20", "demo": 2}]
        helpers.spit(os.path.join(m, "records.html"), helpers.records_html(rows).encode())
        helpers.spit(os.path.join(m, "map.zip"),
                     helpers.make_zip({"maps/surf_t.bsp": make_bsp([Face(quad(-200, -300, 5000, 300, 0), (0, 0, 1))])}))
        for d, sp, y in ((1, 1000.0, 0.0), (2, 900.0, 40.0)):
            fr = [demo_frame(o, msec=ms) for o, ms in helpers.line_frames(600, start=(0.0, y, 36.0), vel=(sp, 0, 0))]
            helpers.spit(os.path.join(m, "demos", f"{d}.dem"), make_demo(fr, "surf_t"))
        with contextlib.redirect_stdout(io.StringIO()):
            build_map.build("surf_t", 5, cache, cls.data)
        # surf_t2: downloaded (cached) but not built - for "+ add map" to build offline
        m2 = os.path.join(cache, "surf_t2")
        os.makedirs(os.path.join(m2, "demos"))
        helpers.spit(os.path.join(m2, "records.html"), helpers.records_html(rows).encode())
        helpers.spit(os.path.join(m2, "map.zip"),
                     helpers.make_zip({"maps/surf_t2.bsp": make_bsp([Face(quad(-200, -300, 5000, 300, 0), (0, 0, 1))])}))
        for d, sp, y in ((1, 1000.0, 0.0), (2, 900.0, 40.0)):
            fr = [demo_frame(o, msec=ms) for o, ms in helpers.line_frames(600, start=(0.0, y, 36.0), vel=(sp, 0, 0))]
            helpers.spit(os.path.join(m2, "demos", f"{d}.dem"), make_demo(fr, "surf_t2"))
        cls.port = free_port()
        cls.srv = subprocess.Popen([sys.executable, "-I", os.path.join(helpers.ROOT, "serve.py"), "--port", str(cls.port),
                                    "--data", cls.data, "--tas", os.path.join(cls.tmp, "tas.json")],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{cls.port}/", timeout=1).read()
                break
            except OSError:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        cls.srv.terminate()
        cls.srv.wait(5)

    def get(self, path):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=5) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, b""

    def test_server_serves_the_page_and_data(self):
        st, body = self.get("/")
        self.assertEqual(st, 200)
        self.assertIn(b"core.js", body)
        self.assertEqual(self.get("/data/index.json")[0], 200)

    def api(self, method="GET", body=None, header=True):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api/build", method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"X-SC-Build": "1", "Content-Type": "application/json"} if header else {})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_build_api_guards(self):
        self.assertEqual(self.api(header=False)[0], 403)                 # another site's page can't send the header
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api/build",
                                     headers={"X-SC-Build": "1", "Host": f"evil.example:{self.port}"})
        with self.assertRaises(urllib.error.HTTPError) as cm:              # DNS rebinding: a foreign Host name
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(cm.exception.code, 403)
        self.assertEqual(self.api("POST", {"map": "surf_t2"}, header=False)[0], 403)
        code, st = self.api()
        self.assertEqual(code, 200)
        self.assertIn(st["state"], ("idle", "running", "done", "failed"))
        for bad in ({"map": "../etc"}, {"map": "surf t"}, {"map": ""}, {"map": "surf_t2", "top": 99},
                    {"map": "surf_t2", "top": "x"}, {"map": "surf_t2", "tas_file": "C:/no/such.bin", "tas_ms": 1000},
                    {"map": "surf_t2", "tas_file": __file__, "tas_ms": "fast"}):
            code, j = self.api("POST", bad)
            self.assertEqual(code, 400, bad)
            self.assertTrue(j["error"])

    def test_build_api_builds_a_map(self):
        code, j = self.api("POST", {"map": "surf_t2", "top": 2})
        self.assertEqual(code, 202, j)
        for _ in range(240):
            code, st = self.api()
            if st["state"] != "running":
                break
            time.sleep(0.5)
        self.assertEqual(st["state"], "done", "\n".join(st["log"]))
        self.assertIn("timer starts", "\n".join(st["log"]))
        idx = json.loads(self.get("/data/index.json")[1])
        self.assertIn("surf_t2", [m["map"] for m in idx["maps"]])
        self.assertEqual(self.get("/data/surf_t2/runs.json")[0], 200)

    def test_server_stays_inside_its_folders(self):
        secret = helpers.slurp(os.path.join(helpers.ROOT, "serve.py"))
        for p in ("/../serve.py", "/data/../serve.py", "/data/..%2f..%2fserve.py", "/%2e%2e/serve.py", "/..\\serve.py"):
            st, body = self.get(p)
            self.assertNotEqual(body, secret, p)
        # a sibling folder whose name starts like the data folder's (a prefix check would let it through)
        os.makedirs(os.path.join(self.tmp, "data_old"), exist_ok=True)
        helpers.spit(os.path.join(self.tmp, "data_old", "secret.txt"), b"old secret")
        for p in ("/data/..%5cdata_old/secret.txt", "/data/..\\data_old/secret.txt", "/data/../data_old/secret.txt"):
            self.assertNotEqual(self.get(p)[1], b"old secret", p)

    def dump(self, hash_):
        if not CHROME:
            self.skipTest("no Chrome / Edge")
        prof = tempfile.mkdtemp()
        r = subprocess.run([CHROME, "--headless=new", "--disable-gpu-sandbox", "--use-angle=swiftshader",
                            "--enable-unsafe-swiftshader", f"--user-data-dir={prof}", "--virtual-time-budget=10000", "--window-size=1400,900",
                            "--enable-logging=stderr", "--v=0", "--dump-dom",
                            f"http://127.0.0.1:{self.port}/#{hash_}"], capture_output=True, text=True, timeout=120,
                           encoding="utf-8", errors="replace")
        errors = [l for l in r.stderr.splitlines() if "CONSOLE" in l and ("Uncaught" in l or "Error" in l)
                  and "GL Driver" not in l]
        return r.stdout, errors

    def test_page_loads_and_lists_runs(self):
        dom, errors = self.dump("map=surf_t")
        self.assertEqual(errors, [])
        self.assertIn("alpha", dom)
        self.assertIn("beta", dom)
        self.assertIn("2.000", dom)
        status = re.search(r'id="status"[^>]*>([^<]*)<', dom).group(1)
        self.assertIn("surf_t", status)
        self.assertIn("timer starts", status)
        self.assertNotIn("error", status)

    def stats(self, dom):
        st = dom[dom.index('id="pStats"'):]
        return st[:st.index("</table>")]

    def section(self, stats, title):
        """the stats rows under one section title"""
        part = stats[stats.index(title):]
        nxt = part.find('class="sec"', 1)
        return part if nxt < 0 else part[:nxt]

    def test_shared_link_limits_and_credit(self):
        g = ";".join(f"{600 + 30 * k},0,36,1,0,0" for k in range(60))     # a link with 60 gates: 50 drawn
        dom, errors = self.dump(f"map=surf_t&gates={g}&t=Infinity")
        self.assertEqual(errors, [])
        place = dom[dom.index('id="place"'):]
        self.assertEqual(place[:place.index("</table>")].count('class="gx"'), 50)
        credit = dom[dom.index('id="credit"'):]
        self.assertIn('href="https://speedrun.eu/maps/surf_t/records"', credit[:400])
        self.assertIn('rel="noopener noreferrer"', credit[:400])

    def test_gates_list_and_segments(self):
        g = "2200,0,36,1,0,0;800,0,36,1,0,0"     # given out of route order: numbered along the route
        dom, errors = self.dump(f"map=surf_t&gates={g}")
        self.assertEqual(errors, [])
        place = dom[dom.index('id="place"'):]
        place = place[:place.index("</table>")]
        self.assertNotIn("missed", place)
        self.assertEqual(place.count('class="gx"'), 2)   # a remove button per gate
        self.assertIn("clear", place)
        # the time-gap-to run (alpha, the fastest) at each gate, numbered in route order
        self.assertLess(place.index("0.240"), place.index("1.640"))   # alpha at x=800 then x=2200 (its timer starts at x=560)
        stats = self.stats(dom)
        for t in ("whole run", "start → gate 1", "gate 1 → gate 2", "gate 2 → finish"):
            self.assertIn(t, stats)
        mid = self.section(stats, "gate 1 → gate 2")
        # alpha 1000 u/s, beta 900 u/s: 1400 u between the gates = 1.400 s / 1.556 s, beta +0.156
        self.assertIn("1.400", mid)
        self.assertIn("1.556", mid)
        self.assertIn("+0.156", mid)
        self.assertIn("1,400 u", mid)
        self.assertIn("0.240", self.section(stats, "start → gate 1"))     # alpha: timer start (x=560) to x=800
        # the splits grid (the stats panel's first view): a row per segment, a column per run, then the whole run
        sp = dom[dom.index('id="splits"'):]
        sp = sp[:sp.index("</table>")]
        self.assertIn('class="vsplits"', dom)
        rows = sp.split("<tr")[2:]                                          # after the header row
        self.assertEqual(len(rows), 5)                                      # 3 segments + whole run + sum of best
        self.assertIn("alpha", sp)
        self.assertIn("beta", sp)
        self.assertIn("1.400", rows[1])                                     # gate 1 -> 2: alpha's time (the reference)
        self.assertIn("+0.156", rows[1])                                    # beta's gap there
        self.assertIn("whole run", rows[3])
        self.assertIn("+0.200", rows[3])
        self.assertIn("sum of best", rows[4])

    def test_gate_with_its_own_size(self):
        # gate 1 is 500 u off the lines: the default 800 u gate misses them, its own 1200 u width reaches them
        dom, errors = self.dump("map=surf_t&gates=800,500,36,1,0,0,600,100;1500,500,36,1,0,0")
        self.assertEqual(errors, [])
        place = dom[dom.index('id="place"'):]
        place = place[:place.index("</table>")]
        rows = place.split('class="gnum')[1:]
        self.assertEqual(len(rows), 2)
        self.assertNotIn("missed", rows[0])
        self.assertIn("missed", rows[1])

    def test_gate_missed_by_a_run(self):
        dom, errors = self.dump("map=surf_t&gates=800,0,36,1,0,0;1500,5000,36,1,0,0")   # gate 2 far off the lines
        self.assertEqual(errors, [])
        stats = self.stats(dom)
        self.assertIn("missed a gate", self.section(stats, "gate 1 → gate 2"))
        self.assertIn("missed a gate", self.section(stats, "gate 2 → finish"))
        self.assertNotIn("missed a gate", self.section(stats, "start → gate 1"))

    def test_stats_whole_run_and_columns(self):
        dom, errors = self.dump("map=surf_t")
        self.assertEqual(errors, [])
        stats = self.stats(dom)
        self.assertIn("whole run", stats)
        self.assertIn("alpha", stats)
        self.assertIn("beta", stats)
        self.assertIn("2,000 u", stats)                  # alpha: 1000 u/s for its 2.000 s
        self.assertIn("+0.200", stats)                   # beta vs alpha over the whole run
        self.assertNotIn("gate 1", stats)
        for gone in ("jumps", "strafes", "on ramps", "in air", "on ground"):
            self.assertNotIn(gone, stats)

    def test_panels_and_compare_choice(self):
        dom, _ = self.dump("map=surf_t")
        controls = dom[dom.index('id="controls"'):dom.index('id="pSpeed"')]
        for pid in ("pSpeed", "pGap", "pStats", "live"):            # panel buttons in the playback bar
            self.assertIn(f'data-panel="{pid}"', controls)
        # the graphs start hidden (their buttons off), stats and "now" shown
        self.assertIn('class="panel hidden" id="pSpeed"', dom)
        self.assertIn('class="panel hidden" id="pGap"', dom)
        self.assertIn('class="panel" id="pStats"', dom)
        self.assertIn('class="ptog on" data-panel="pStats"', controls)
        self.assertIn('class="ptog" data-panel="pSpeed"', controls)
        cmp_ = dom[dom.index('id="cmp"'):]
        cmp_ = cmp_[:cmp_.index("</select>")]
        self.assertIn("fastest (alpha)", cmp_)
        self.assertIn("beta", cmp_)

    def test_settings_dialog_holds_the_switches(self):
        dom, errors = self.dump("map=surf_t")
        self.assertEqual(errors, [])
        side = dom[dom.index('id="side"'):dom.index('id="view"')]
        for gone in ('id="xray"', 'id="solid"', 'id="vis_walls"', 'id="gatesize"', "About the times", "data-panel", 'id="fit"'):
            self.assertNotIn(gone, side)                 # the sidebar keeps only the map, runs and gates
        self.assertIn('id="place"', side)
        self.assertIn('id="sidehide"', side)                  # the panel folds away
        self.assertIn('id="mapname">surf_t<', side)           # the picker shows the open map, no record counts
        self.assertIn('id="mappanel" class="hidden"', side)
        self.assertNotIn("WR ", side[:side.index('id="runs"')])
        self.assertIn('id="updbar" class="hidden"', dom)       # no update notice on a fresh page
        self.assertNotIn('id="fit"', dom)
        viewbtns = dom[dom.index('id="viewbtns"'):dom.index('id="live"')]
        for k in ("walls", "floors", "roofs"):                 # map visibility: at the top of the view
            self.assertIn(f'id="vis_{k}"', viewbtns)
        self.assertIn('id="setbtn"', dom)
        self.assertRegex(dom, r'<button id="addbtn" style="" ')             # the server can build: the button shows
        self.assertIn('id="addmap" class="modal hidden"', dom)
        dlg = dom[dom.index('id="settings"'):]
        self.assertTrue(dlg.startswith('id="settings" class="modal hidden"'), dlg[:60])    # closed until asked for
        for there in ('id="camfollow" checked', 'id="timermarks" checked', 'id="timerzones" checked', 'id="camlook" checked', 'id="flyspeed"', 'id="xray"', 'id="solid"', 'id="gatesize"',
                      "Controls", "edge dots", "Right click", "About the times", "own timer",
                      'id="timing">The timer starts are estimated'):     # filled in there (2 runs: estimated)
            self.assertIn(there, dlg)

    def test_default_camera_chases_the_fastest(self):
        dom, errors = self.dump("map=surf_t")
        self.assertEqual(errors, [])
        self.assertNotIn('id="frun" class="hidden"', dom)            # a run is followed: its picker shows
        self.assertIn("alpha", dom[dom.index('id="keys"'):])   # alpha is the fastest
        dom, errors = self.dump("map=surf_t&follow=free")  # a link's free camera: the map still opens chasing
        self.assertEqual(errors, [])
        self.assertNotIn('id="frun" class="hidden"', dom)

    def test_follow_cameras(self):
        dom, errors = self.dump("map=surf_t&follow=chase:1&t=1000")
        self.assertEqual(errors, [])
        mode = dom[dom.index('id="fmode"'):]
        mode = mode[:mode.index("</select>")]
        for v in ("chase", "eyes"):
            self.assertIn(f'value="{v}"', mode)
        who = dom[dom.index('id="frun"'):]
        who = who[:who.index("</select>")]
        for v in ("1", "2"):
            self.assertIn(f'value="{v}"', who)
        self.assertNotIn('id="frun" class="hidden"', dom)
        self.assertIn("alpha", dom[dom.index('id="keys"'):])
        live = dom[dom.index('id="live"'):]
        live = live[:live.index("</table>")]
        for v in ("1.000 s", "energy", "alpha", "beta", "1,000", "900", "1,028"):
            self.assertIn(v, live)
        for k in ("walls", "floors", "roofs"):
            self.assertIn(f'id="vis_{k}">{k}: solid<', dom)
        dom, errors = self.dump("map=surf_t&follow=eyes:2")
        self.assertEqual(errors, [])
        self.assertIn("beta", dom[dom.index('id="keys"'):])
        dom, errors = self.dump("map=surf_t&follow=chase:nobody")   # unknown run (another map's): chase the fastest
        self.assertEqual(errors, [])
        self.assertNotIn('id="frun" class="hidden"', dom)
        self.assertIn("alpha", dom[dom.index('id="keys"'):])


if __name__ == "__main__":
    unittest.main()
