"""web/tas/opt_rate.js against the Python original it ports, companion.py (from the author's own TAS tools, not public): energy_weights /
credit_ends / stage_starts (the net goal's price of energy) on synthetic runs with teleports (speed-zeroing and
keep-speed), floor runs (kept and lost) and capped jumps. Needs node and SC_COMPANION_OPT=<companion_opt.py>, else it
skips (companion.py is read from the same folder, its functions taken with ast)."""
import ast
import json
import math
import os
import random
import shutil
import subprocess
import tempfile
import types
import unittest

import helpers

OPT = os.environ.get("SC_COMPANION_OPT")
COMP = os.path.join(os.path.dirname(OPT), "companion.py") if OPT else None
NODE = shutil.which("node")


def load(path, grav, datum, t0, cap):
    with open(path, encoding="utf-8") as fh:
        tree = ast.parse(fh.read())
    want_f = {"energy_weights", "credit_ends", "stage_starts", "veq"}
    want_c = {"STOP_V", "JUMP", "FLOOR_TICKS", "KEEP_MIN", "KEEP_FRAC"}
    body = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in want_f) or (
        isinstance(n, ast.Assign) and any((isinstance(t, ast.Name) and t.id in want_c) or (
            isinstance(t, ast.Tuple) and any(isinstance(e, ast.Name) and e.id in want_c for e in t.elts)) for t in n.targets))]
    ns = {"math": math, "os": os, "GRAV": grav, "DATUM": datum, "T0": t0,
          "mapcfg": types.SimpleNamespace(BHOP_CAP=cap)}
    exec(compile(ast.Module(body=body, type_ignores=[]), path, "exec"), ns)
    return ns


def flight(r, n):
    out, x, y, z = [], 0.0, 0.0, 5000.0
    vx, vy, vz = 900.0, 0.0, 0.0
    og = 0
    for i in range(n):
        ev = r.random()
        pre_v = (vx, vy, vz)
        pre_og = og
        btn = 0
        if ev < 0.004:                                  # a teleport, zeroing the speed or not
            x += r.uniform(2000, 6000)
            if r.random() < 0.6:
                vx = vy = vz = 0.0
        elif ev < 0.02:                                 # a floor run starts
            og = 1
        elif og and ev < 0.25:
            og = 0
            if r.random() < 0.5:
                btn = 2                                  # a jump off the floor
        if og:
            vz = 0.0
            if r.random() < 0.3:
                vx *= 0.9
        else:
            vz -= 800 * 0.0076
        vx += r.gauss(0, 15)
        vy += r.gauss(0, 15)
        x += vx * 0.0076
        y += vy * 0.0076
        z += vz * 0.0076
        rec = [i, r.choice([7, 8, 7]), btn, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 100.0, 0.0, 0.0, 0.0, pre_v[0], pre_v[1], pre_v[2],
               pre_og, x, y, z, vx, vy, vz, og, 0.0]
        out.append(rec)
    return out


JS = r"""
const fs = require('fs'), R = require(process.argv[1]);
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
fs.writeFileSync(process.argv[3], JSON.stringify(cases.map(c => ({
  w: R.weights(c.recs, c.zone, {t0: c.t0, grav: c.grav, datum: c.datum, bhopCap: c.cap}),
  ends: [...R.creditEnds(c.recs, c.cap)].sort((a, b) => a - b)}))));
"""


@unittest.skipUnless(OPT and NODE and os.path.exists(COMP), "SC_COMPANION_OPT and node")
class RatePort(unittest.TestCase):
    def test_same_weights(self):
        rng = random.Random(3)
        cases, want = [], []
        for k in range(24):
            grav, datum, t0, cap = rng.choice([800.0, 0.0]), rng.uniform(-500, 500), rng.randint(0, 50), rng.random() < 0.7
            recs = flight(rng, rng.randint(300, 3000))
            zone = rng.randint(len(recs) // 2, len(recs) + 10)
            ns = load(COMP, grav, datum, t0, cap)
            rows = [tuple(r) for r in recs]
            want.append({"w": ns["energy_weights"](rows, zone), "ends": sorted(ns["credit_ends"](rows))})
            cases.append({"recs": recs, "zone": zone, "t0": t0, "grav": grav, "datum": datum, "cap": cap})
        with tempfile.TemporaryDirectory() as d:
            cp, op = os.path.join(d, "c.json"), os.path.join(d, "o.json")
            helpers.spit(cp, json.dumps(cases).encode())
            r = subprocess.run([NODE, "-e", JS, os.path.join(helpers.ROOT, "web", "tas", "opt_rate.js"), cp, op],
                               capture_output=True, text=True, timeout=300)
            self.assertEqual(r.returncode, 0, r.stderr[-2000:])
            with open(op, encoding="utf-8") as fh:
                got = json.load(fh)
        nends = nw = 0
        for w, g in zip(want, got):
            self.assertEqual(w["ends"], g["ends"])
            nends += len(w["ends"])
            self.assertEqual(len(w["w"]), len(g["w"]))
            for a, b in zip(w["w"], g["w"]):
                self.assertAlmostEqual(a, b, delta=1e-9 * max(1.0, abs(a)))
                nw += a > 0
        self.assertGreater(nends, 50)
        self.assertGreater(nw, 10000)


if __name__ == "__main__":
    unittest.main()
