import json
import os
import unittest

import helpers
import align
import bspmesh
import demo

START_X, FINISH_X = 0.0, 5000.0          # trigger faces; the hull (16 u) touches them at origin x = -16 / 4984


def run(speed, x0, tail_ms, y=0.0, direction=(1.0, 0.0), stand_ms=0, msec_cycle=(8, 8, 7)):
    """frames for a run along `direction` from x0 at `speed`, standing `stand_ms` first, recording `tail_ms` after the
    finish touch -> (frames, official ms, true timer start ms)"""
    dx, dy = direction
    frames, t, pos, i = [], 0, [x0, y, 64.0], 0
    start = fin = None
    while True:
        ms = msec_cycle[i % len(msec_cycle)]
        frames.append(demo.Frame(ms, tuple(pos), (0.0, 0.0, 0.0), 0, 0))
        along = pos[0] * dx + pos[1] * dy
        if start is None and along >= START_X - 16:
            start = t
        if fin is None and along >= FINISH_X - 16:
            fin = t
        if fin is not None and t - fin >= tail_ms:
            break
        t += ms
        i += 1
        if t > stand_ms:
            pos = [pos[0] + dx * speed * ms / 1000.0, pos[1] + dy * speed * ms / 1000.0, pos[2]]
    official = int(round((fin - start) / 10.0) * 10)            # the records page shows centiseconds
    return frames, official, start


class Align(unittest.TestCase):
    # 25 ms: when all runs cross the start and the finish at similar speeds, both planes can shift together a few units
    # with the same fit (on real maps the speeds differ more: within 13 ms there)
    def check(self, runs, tol=25):
        res, rep = align.align([(f, T) for f, T, _ in runs])
        self.assertEqual(rep.get("method"), "aligned", rep)
        for (t0, how), (_, T, true) in zip(res, runs):
            self.assertEqual(how, "aligned")
            self.assertLessEqual(abs(t0 - true), tol, f"t0 {t0} vs true {true} ({rep})")
        return res, rep

    def test_aligns_runs_with_different_tails_and_lead_ins(self):
        runs = [run(330, -600, 1890), run(360, -900, 2090), run(345, -450, 2040, y=40),
                run(320, -700, 1960, y=-30), run(350, -520, 2010, y=10)]
        res, _ = self.check(runs)
        # and the tail estimate alone would be off by up to ~0.15 s on these
        worst = max(abs(align.Run(f, T).est - true) for f, T, true in runs)
        self.assertGreater(worst, 40)

    def test_axis_and_direction(self):
        # running towards -y: planes on the y axis, sign -1
        runs = [run(400, -600 - 40 * k, 1900 + 40 * k, direction=(0.0, 1.0)) for k in range(4)]
        runs = [([demo.Frame(f.msec, (f.origin[0], -f.origin[1], f.origin[2]), f.angles, 0, 0) for f in fr], T, t)
                for fr, T, t in runs]
        res, rep = self.check(runs)
        self.assertEqual(rep["start_plane"][:2], (1, -1))

    def test_fewer_than_three_runs_fall_back(self):
        res, rep = align.align([(f, T) for f, T, _ in [run(330, -600, 1900), run(360, -700, 2100)]])
        self.assertEqual([h for _, h in res], ["post-roll", "post-roll"])
        self.assertIn("fewer", rep["why"])

    def test_standing_start_falls_back(self):
        # button start: standing at the start line when the timer starts
        runs = [run(330, -16, 1900 + 50 * k, stand_ms=0) for k in range(4)]
        runs = [(f, T, t) for f, T, t in runs]
        for k, (f, T, t) in enumerate(runs):              # all start exactly on the line, then stand still
            runs[k] = ([demo.Frame(8, (-16.0, 0.0, 64.0), (0, 0, 0), 0, 0)] * 40 + f, T, t + 320)
        res, rep = align.align([(f, T) for f, T, _ in runs])
        self.assertTrue(all(h == "post-roll" for _, h in res), rep)

    def test_diagonal_route_has_no_axis_plane(self):
        d = (0.7071, 0.7071)
        runs = [run(400, -600 - 50 * k, 1950 + 30 * k, direction=d) for k in range(4)]
        runs = [([demo.Frame(f.msec, f.origin, f.angles, 0, 0) for f in fr], T, t) for fr, T, t in runs]
        res, rep = align.align([(f, T) for f, T, _ in runs])
        self.assertTrue(all(h == "post-roll" for _, h in res), rep)

    def test_inconsistent_times_fall_back(self):
        runs = [run(330, -600, 1900), run(360, -900, 2050), run(345, -450, 2000), run(320, -700, 1950)]
        runs[1] = (runs[1][0], runs[1][1] + 300, runs[1][2])         # an official time that doesn't fit its demo
        runs[2] = (runs[2][0], runs[2][1] - 250, runs[2][2])
        res, rep = align.align([(f, T) for f, T, _ in runs])
        self.assertTrue(all(h == "post-roll" for _, h in res), rep)

    # ---------------------------------------------------------------- button starts
    START_BTN = {"model": "*1", "name": "start", "box": [-40.0, -80.0, 40.0, -8.0, -48.0, 72.0]}
    STOP_BTN = {"model": "*2", "name": "stop", "box": [5100.0, -80.0, 40.0, 5132.0, -48.0, 72.0]}

    def button_run(self, k, presses, rule="last", tail=1950):
        """standing near the start button, then running +x past it; +use tapped at frame indices `presses` (all near the
        button); the official time from the press `rule` picks to the first stop press in reach. -> (frames, T, t0)"""
        frames, t, x, i = [], 0, -24.0, 0
        walk = 30 + 4 * k                                  # frames standing still, tapping, before walking off
        times, stop_t = [], None
        while True:
            ms = (8, 8, 7)[i % 3]
            near_stop = x >= 5060
            use = (i in presses) or (near_stop and i % 2 == 0)
            yaw = -90.0 if x < 200 else (0.0 if not near_stop else -60.0)
            frames.append(demo.Frame(ms, (x, -16.0, 36.0), (10.0, yaw, 0.0), 1, 32 if use else 0))
            if i in presses:
                times.append(t)
            if near_stop and use and stop_t is None and x <= 5132 + 60:
                stop_t = t
            if stop_t is not None and t - stop_t >= tail:
                break
            t += ms
            i += 1
            if i > walk:
                x += (300 + 10 * k) * ms / 1000.0 if x < 5060 else 60 * ms / 1000.0
        t0 = times[-1] if rule == "last" else times[0]
        return frames, int(round((stop_t - t0) / 10.0)) * 10, t0

    def test_button_start_last_press(self):
        runs = [self.button_run(k, presses=[3 + k, 7 + k, 11 + k, 20 + k]) for k in range(4)]
        res, rep = align.align([(f, T) for f, T, _ in runs], [self.START_BTN, self.STOP_BTN])
        self.assertEqual(rep.get("method"), "button", rep)
        self.assertEqual(rep["press"], "last")
        self.assertIn("stop", rep["finish_check"])
        self.assertEqual(rep["exact"], 4)
        for (t0, how), (_, _, true) in zip(res, runs):
            self.assertEqual(how, "button-exact")
            self.assertEqual(t0, true)

    def test_button_start_first_press(self):
        runs = [self.button_run(k, presses=[2 + k, 9 + 2 * k, 16 + 3 * k], rule="first") for k in range(4)]
        res, rep = align.align([(f, T) for f, T, _ in runs], [self.START_BTN, self.STOP_BTN])
        self.assertEqual(rep.get("method"), "button", rep)
        self.assertEqual(rep["press"], "first")
        for (t0, how), (_, _, true) in zip(res, runs):
            self.assertLessEqual(abs(t0 - true), 10)

    def test_presses_out_of_reach_or_looking_away_dont_count(self):
        box = self.START_BTN["box"]
        self.assertTrue(align.in_reach((-24.0, -16.0, 36.0), (10.0, -90.0, 0.0), box))
        self.assertFalse(align.in_reach((-24.0, -16.0, 36.0), (10.0, 90.0, 0.0), box))       # looking away
        self.assertFalse(align.in_reach((-24.0, 20.0, 36.0), (10.0, -90.0, 0.0), box))       # 68 u from the box
        # the engine's 1 u padding: 64.5 u from the box itself is still in reach
        self.assertTrue(align.in_reach((-24.0, 16.5, 56.0), (0.0, -90.0, 0.0), box))

    def test_view_test_clamps_to_the_box_and_uses_the_ducked_eye(self):
        # a wide button looked at straight ahead near its end: the box's nearest part is ahead (its centre isn't)
        wide = [-200.0, -80.0, 40.0, 200.0, -48.0, 72.0]
        self.assertTrue(align.in_reach((150.0, -16.0, 50.0), (0.0, -90.0, 0.0), wide))
        # eye 17 u up standing, 12 ducked: the same view passes standing and fails ducked (dot 0.77 vs 0.68)
        box = [-16.0, -80.0, 40.0, 16.0, -48.0, 72.0]
        self.assertTrue(align.in_reach((0.0, -16.0, 10.0), (20.0, -90.0, 0.0), box))
        self.assertFalse(align.in_reach((0.0, -16.0, 10.0), (20.0, -90.0, 0.0), box, ducked=True))

    def hairline_run(self, T):
        """a start press (sure), ~3 s later a stop press 64.3 u from the stop button (hairline) and two frames later a
        sure one; 8 ms frames -> Run"""
        fr = []
        def add(pos, use=False, n=1):
            for _ in range(n):
                fr.append(demo.Frame(8, pos, (0.0, -90.0, 0.0), 1, 32 if use else 0))
        add((-24.0, -16.0, 50.0), n=5)
        add((-24.0, -16.0, 50.0), use=True)                  # frame 5
        add((2000.0, 0.0, 50.0), n=374)                      # frames 6..379
        add((5116.0, 17.3, 50.0), use=True)                  # frame 380: 64.3 u from the padded box
        add((5116.0, 10.0, 50.0))
        add((5116.0, 0.0, 50.0), use=True)                   # frame 382: 47 u
        add((5116.0, 0.0, 50.0), n=255)
        return align.Run(fr, T)

    def test_hairline_press_taken_when_it_fits_the_official_time(self):
        sbox, fbox = self.START_BTN["box"], self.STOP_BTN["box"]
        self.assertEqual(self.hairline_run(3000).exact_pair(sbox, fbox, "last"), (40, 3040))     # 375 frames
        self.assertEqual(self.hairline_run(3020).exact_pair(sbox, fbox, "last"), (40, 3056))     # 377 frames, 3016
        self.assertIsNone(self.hairline_run(3008).exact_pair(sbox, fbox, "last"))                # neither fits
        # the plain test never takes the hairline press
        self.assertEqual(self.hairline_run(3000).presses(fbox, 0, 10000), [3056])

    # ---------------------------------------------------------------- the map's timer zones (zone_start / zone_end)
    ZONES = {"start": [-200.0, 100.0, 0.0, 200.0, 102.0, 200.0], "end": [-200.0, 5000.0, 0.0, 200.0, 6000.0, 200.0]}

    def zone_run(self, k, wiggle=12, tail=1950):
        """strafing in place at the start wall (y ~ 100, touching it on and off), then +y at 1500 u/s through the finish
        zone; the true timer start is a frame inside the wiggle -> (frames, official T rounded to 10 ms, true t0)"""
        fr, t, y = [], 0, 60.0
        for i in range(30 + 3 * k):                          # strafing at the wall: y swings 60..140
            ms = (8, 8, 7)[i % 3]
            fr.append(demo.Frame(ms, (0.0, 100.0 + 40.0 * (-1) ** i * (i % wiggle) / wiggle, 50.0), (0.0, 90.0, 0.0), 1, 0))
            t += ms
        t0 = t - 40                                          # somewhere in the wiggle
        y = 140.0
        while True:
            ms = (8, 8, 7)[len(fr) % 3]
            y += 1500.0 * ms / 1000
            fr.append(demo.Frame(ms, (0.0, y, 50.0), (0.0, 90.0, 0.0), 0, 0))
            t += ms
            if y > 9000:
                break
        cum, c = [], 0
        for f in fr:
            cum.append(c)
            c += f.msec
        e = next(j for j, f in enumerate(fr) if align.touching(f, self.ZONES["end"]))
        T = int(round((cum[e] - t0) / 10.0)) * 10
        while sum(f.msec for f in fr) < cum[e] + tail:     # the demo's tail after the finish
            fr.append(demo.Frame(8, fr[-1].origin, (0.0, 90.0, 0.0), 0, 0))
        return fr, T, t0

    def test_zone_starts_from_the_finish_zone(self):
        runs = [self.zone_run(k) for k in range(2)]           # zones work with fewer than MIN_RUNS runs
        res, rep = align.align([(f, T) for f, T, _ in runs], [], self.ZONES)
        self.assertEqual(rep["method"], "zones")
        self.assertEqual(rep["zones"], 2)
        for (t0, how), (_, _, true) in zip(res, runs):
            self.assertEqual(how, "zones")
            self.assertLessEqual(abs(t0 - true), 5)
        # an official time that puts the start far from any start-zone touch: not a zone start for that run
        f, T, _ = runs[0]
        res, rep = align.align([(f, T + 1000)], [], self.ZONES)
        self.assertNotEqual(res[0][1], "zones")
        # the TAS on the zones: its own time, checked the same way
        got = align.time_run(f, {"timer": {"kind": "zones", **self.ZONES}}, T)
        self.assertEqual(got[1:], (T, "zones"))
        self.assertLessEqual(abs(got[0] - runs[0][2]), 5)

    def test_known_start_and_stop(self):
        # timers.json: a map whose zones aren't in the map file - the same finish-touch / start-touch rule
        known = {"start": {"trigger": self.ZONES["start"]}, "stop": {"zone": self.ZONES["end"]}}
        runs = [self.zone_run(k) for k in range(2)]
        res, rep = align.align([(f, T) for f, T, _ in runs], [], {}, known)
        self.assertEqual((rep["method"], rep["known"]), ("known", 2))
        self.assertEqual(rep["timer"], {"kind": "known", "start": known["start"], "stop": known["stop"]})
        def exits(f):                   # the last frame inside the start trigger before the hull leaves it
            r = align.Run(f, 0)
            return [r.cum[j - 1] for j in range(1, len(f)) if align.touching(f[j - 1], known["start"]["trigger"])
                    and not align.touching(f[j], known["start"]["trigger"])]
        for (t0, how), (f, T, true) in zip(res, runs):
            self.assertEqual(how, "known")
            self.assertEqual(t0, exits(f)[-1])              # the start = the LAST time it leaves the start trigger
            self.assertLessEqual(abs(t0 - true), align.KNOWN_TOL_MS)
        # the server's clock vs the demo's: an official time 60 ms off still puts the start on the same frame
        f, T, _ = runs[1]
        self.assertEqual(align.known_start(align.Run(f, T + 60), known, T + 60), res[1][0])
        # the known zones beat the map file's (they are what the server uses)
        res, rep = align.align([(f, T) for f, T, _ in runs], [], self.ZONES, known)
        self.assertEqual(rep["method"], "known")
        # a time that doesn't fit: the run keeps the other method, and the report says why
        f, T, true = runs[0]
        res, rep = align.align([(f, T + 1000)], [], {}, known)
        self.assertNotEqual(res[0][1], "known")
        self.assertIn("known_failed", rep)
        # the TAS on a known timer
        got = align.time_run(f, {"timer": align.known_timer(known)}, T)
        self.assertEqual(got, (exits(f)[-1], T, "known"))

    def test_real_known_timer_map_if_cached(self):
        """surf_demise_b1: no zones in its map file; timers.json's start trigger / finish zone put all 10 runs' starts
        at the start trigger (every run within one hull of it)"""
        import build_map
        m = "surf_demise_b1"
        d = os.path.join(helpers.REAL, "data", m, "runs.json")
        cache = os.path.join(helpers.REAL, "cache", m, "demos")
        if not os.path.exists(d):
            self.skipTest("no built demise")
        info = json.load(open(d, encoding="utf-8"))
        sg_runs = [r for r in info["runs"] if not r.get("tas")]
        if not all(os.path.exists(os.path.join(cache, f"{r['demo']}.dem")) for r in sg_runs):
            self.skipTest("no cached demise demos")
        runs = [(demo.read(helpers.slurp(os.path.join(cache, f"{r['demo']}.dem")))[1], r["time_ms"]) for r in sg_runs]
        known = build_map.known_timers()[m]
        res, rep = align.align(runs, [], {}, known)
        self.assertEqual([h for _, h in res], ["known"] * len(runs), rep)
        trig = known["start"]["trigger"]
        for (frames, _), (t0, _) in zip(runs, res):
            r = align.Run(frames, 0)
            x = frames[r.index_at(t0)].origin[0]
            self.assertLess(abs(x - (trig[0] + trig[3]) / 2), 40)      # at the start trigger (a 16 u slab)

    def test_real_loose_button_presses_if_cached(self):
        """surf_quenos: three runs pressed the start button at view dots 0.61-0.68 / 66 u (past the
        strict +use test) and the server counted it; the official time confirms the pair -> all 10 runs on exact press
        frames, each start within reach of the button"""
        import bspmesh
        m = "surf_quenos"
        d = os.path.join(helpers.REAL, "data", m, "runs.json")
        cache = os.path.join(helpers.REAL, "cache", m)
        if not os.path.exists(d):
            self.skipTest("no built quenos")
        info = json.load(open(d, encoding="utf-8"))
        sg_runs = [r for r in info["runs"] if not r.get("tas")]
        if not all(os.path.exists(os.path.join(cache, "demos", f"{r['demo']}.dem")) for r in sg_runs):
            self.skipTest("no cached quenos demos")
        runs = [(demo.read(helpers.slurp(os.path.join(cache, "demos", f"{r['demo']}.dem")))[1], r["time_ms"]) for r in sg_runs]
        res, rep = align.align(runs, bspmesh.buttons(os.path.join(cache, f"{m}.bsp")), {})
        self.assertEqual(rep["method"], "button")
        self.assertEqual([h for _, h in res], ["button-exact"] * len(runs), rep)
        box = rep["timer"]["start_box"]
        for (frames, _), (t0, _) in zip(runs, res):
            o = frames[align.Run(frames, 0).index_at(t0)].origin
            self.assertLessEqual(align.use_test(o, (0, 0, 0), box)[0], align.REACH_U + align.LOOSE_U)

    def test_real_zone_map_if_cached(self):
        """surf_boreas_b3 (zone_start / zone_end in the BSP): all 10 runs from the finish zone; the WR's start is 1 frame
        before the one timed by its origin entering the zone instead of its hull touching it (1798 ms)"""
        m = "surf_boreas_b3"
        times = {294991: 37910, 296375: 37940, 296415: 37940, 295299: 37960, 296340: 37960, 294269: 38000,
                 294360: 38200, 294145: 38270, 294289: 38300, 296559: 38340}
        d = os.path.join(helpers.REAL, "cache", m)
        bsp = os.path.join(d, m + ".bsp")
        if not os.path.exists(bsp) or not all(os.path.exists(os.path.join(d, "demos", f"{k}.dem")) for k in times):
            self.skipTest("no cached boreas")
        runs = [(demo.read(helpers.slurp(os.path.join(d, "demos", f"{k}.dem")))[1], T) for k, T in times.items()]
        res, rep = align.align(runs, bspmesh.buttons(bsp), bspmesh.zones(bsp))
        self.assertEqual(rep["method"], "zones")
        self.assertEqual([h for _, h in res], ["zones"] * 10)
        self.assertEqual(res[0][0], 1791)

    def test_loose_pairs_pick_the_button_timer_when_the_strict_test_fails(self):
        """surf_sahara: players tap +use at the start button looking past it (view dot 0.55-0.7), so the strict test
        misses the press that counted: no exact pairs, a plain-press rms far over MAX_RMS_MS. The loose pairs the
        official time confirms pick the button timer, not the tail estimate (up to 360 ms off there)."""
        runs = []
        for k in range(4):
            f, T, t0 = self.button_run(k, presses=[3 + k, 7 + k, 20 + k])
            last = 20 + k
            # the press that counted (the last) is made looking 50 deg off the button: dot ~0.6 (loose, not strict),
            # the earlier ones straight at it (strict, but they didn't count: rule "last")
            f[last] = demo.Frame(f[last].msec, f[last].origin, (10.0, -90.0 + (50.0 if k % 2 else -50.0), 0.0), 1, 32)
            runs.append((f, T, t0))
        res, rep = align.align([(f, T) for f, T, _ in runs], [self.START_BTN, self.STOP_BTN])
        self.assertEqual(rep.get("method"), "button", rep)
        self.assertEqual(rep["press"], "last")
        self.assertGreater(rep["rms_ms"], align.MAX_RMS_MS)          # the plain test alone wouldn't have taken it
        for (t0, how), (_, _, true) in zip(res, runs):
            self.assertEqual((t0, how), (true, "button-exact"))

    def test_buttons_that_dont_fit_fall_back(self):
        runs = [self.button_run(k, presses=[3 + k, 7 + k, 20 + k]) for k in range(4)]
        runs = [(f, T + 200 * (k % 2) - 100, t) for k, (f, T, t) in enumerate(runs)]    # times that don't fit
        res, rep = align.align([(f, T) for f, T, _ in runs], [self.START_BTN, self.STOP_BTN])
        self.assertTrue(all(h == "post-roll" for _, h in res), rep)

    def test_real_maps_if_cached(self):
        """against the ground truth: each run's first touch of the start trigger"""
        truth = {"surf_ancientmemories": {296086: 1423, 294931: 2105, 36169: 1453, 36166: 1705, 36168: 1263},
                 "surf_lowestbidder": {22712: 1872, 131022: 1659, 131011: 1643, 131012: 1499, 131027: 1920}}
        times = {"surf_ancientmemories": {296086: 22530, 294931: 22550, 36169: 22740, 36166: 22930, 36168: 23010},
                 "surf_lowestbidder": {22712: 26910, 131022: 26940, 131011: 27570, 131012: 27650, 131027: 27670}}
        for m, tr in truth.items():
            d = os.path.join(helpers.REAL, "cache", m, "demos")
            if not all(os.path.exists(os.path.join(d, f"{k}.dem")) for k in tr):
                self.skipTest(f"no cached demos for {m}")
            runs = [(demo.read(helpers.slurp(os.path.join(d, f"{k}.dem")))[1], times[m][k]) for k in tr]
            res, rep = align.align(runs, bspmesh.buttons(os.path.join(helpers.REAL, "cache", m, m + ".bsp")))
            self.assertEqual(rep.get("method"), "aligned", (m, rep))
            for (t0, how), true in zip(res, tr.values()):
                self.assertLessEqual(abs(t0 - true), 16, (m, t0, true))

    def test_real_button_map_if_cached(self):
        """nfsdrag: the start = the last +use press in reach of counter_start_button; start and
        stop on exact press frames for all runs; #9 (126149: 30 ms off with every strict choice) through
        Run.loose_pair: its stop press just past the strict +use test matches the official time"""
        m = "surf_nfsdrag"
        times = {295675: 27020, 126148: 28390, 126147: 30090, 126125: 30610, 125994: 31750, 126052: 31910,
                 126023: 32620, 126149: 32770, 126034: 33250, 126069: 40920, 126115: 42670}
        starts = [328, 425, 616, 137, 723, 366, 312, 571, 813, 495, 601]
        d = os.path.join(helpers.REAL, "cache", m)
        bsp = os.path.join(d, m + ".bsp")
        if not os.path.exists(bsp) or not all(os.path.exists(os.path.join(d, "demos", f"{k}.dem")) for k in times):
            self.skipTest("no cached nfsdrag")
        runs = [(demo.read(helpers.slurp(os.path.join(d, "demos", f"{k}.dem")))[1], T) for k, T in times.items()]
        res, rep = align.align(runs, bspmesh.buttons(bsp))
        self.assertEqual(rep.get("method"), "button", rep)
        self.assertEqual(rep["press"], "last")
        self.assertEqual([t for t, _ in res], starts)
        self.assertEqual([h for _, h in res], ["button-exact"] * 11)
        self.assertEqual(rep["exact"], 11)


if __name__ == "__main__":
    unittest.main()
