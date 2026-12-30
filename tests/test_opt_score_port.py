"""web/tas/opt_score.js against the Python original it ports, companion_opt.py (from the author's own TAS tools, not public): the same
records, gates and goals must give the same judge (gates passed, miss, finish) and the same cost. Needs node and
SC_COMPANION_OPT=<companion_opt.py>, else it skips (only its judge, cost, off_limits and land_excess are taken from the
source with ast, nothing else of it runs). Random flights (free fall, ramp contact, floors, teleports), random gates
(upright, tilted, vzmin, contact, stay, the board preset), random deaths and goals; numbers equal to 1e-9 (libm's last
bit may differ)."""
import ast
import json
import math
import os
import random
import shutil
import struct
import subprocess
import tempfile
import types
import unittest

import helpers

OPT = os.environ.get("SC_COMPANION_OPT")
NODE = shutil.which("node")
GRAV, DATUM = 800.0, -3000.0
F32 = struct.Struct("<f")


def f32(x):
    return F32.unpack(F32.pack(x))[0]


def load_companion(path):
    """companion_opt's scoring, from its source: module constants + judge / void_dead / gate_of / gate_tilt / on_ramp /
    hspeed, and Problem.cost / off_limits / land_excess / with_land as plain functions of a namespace 'self'"""
    with open(path, encoding="utf-8") as fh:
        tree = ast.parse(fh.read())
    want_f = {"gate_of", "gate_tilt", "void_dead", "on_ramp", "judge", "hspeed"}
    want_m = {"cost", "off_limits", "land_excess", "with_land"}
    want_c = {"BOARD_AIR", "BOARD_R", "LIMIT_COST", "VZ_TIE", "LIMITS"}
    body = []
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name in want_f:
            body.append(node)
        elif isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in want_c for t in node.targets):
            body.append(node)
        elif isinstance(node, ast.ClassDef) and node.name == "Problem":
            body += [m for m in node.body if isinstance(m, ast.FunctionDef) and m.name in want_m]
    ns = {"math": math, "GRAV": GRAV}
    exec(compile(ast.Module(body=body, type_ignores=[]), path, "exec"), ns)
    return ns


def flight(rng, n):
    """records (lists of 26) of a made-up flight: air, ramp rides (vz not free fall's), floors, sometimes a teleport"""
    pos = [rng.uniform(-2000, 2000), rng.uniform(-2000, 2000), rng.uniform(-500, 500)]
    vel = [rng.uniform(-1500, 1500), rng.uniform(-1500, 1500), rng.uniform(-400, 400)]
    og, recs, mode, left = 0, [], "air", 0
    for i in range(n):
        if left <= 0:
            mode, left = rng.choice(["air", "air", "ramp", "floor"]), rng.randint(2, 25)
        left -= 1
        ms = rng.choice([7, 8])
        pre_p, pre_v, pre_og = [f32(x) for x in pos], [f32(x) for x in vel], og
        if mode == "air":
            vel[2] -= GRAV * ms * 0.001
            og = 0
        elif mode == "ramp":
            vel[2] += rng.uniform(-30, 10)
            vel[0] += rng.uniform(-20, 20)
            og = 0
        else:
            vel[2] = 0.0
            og = 1
        for j in range(3):
            pos[j] += vel[j] * ms * 0.001
        if rng.random() < 0.004:                 # a teleport: a step over 300 u
            pos[0] += 2000
        rec = [i, ms, 0, 0, 0.0, 0.0, 0.0, f32(rng.uniform(-180, 180)), 0.0, 0.0, 100.0]
        rec += pre_p + pre_v + [pre_og] + [f32(x) for x in pos] + [f32(x) for x in vel] + [og] + [rng.random()]
        recs.append(rec)
    return recs


def gates_for(rng, recs):
    n = len(recs)
    frames = sorted(rng.sample(range(5, n - 5), rng.randint(1, 3)))
    gates = []
    for f in frames:
        r = recs[f]
        yaw = math.degrees(math.atan2(r[22], r[21])) + rng.gauss(0, 20) + (180 if rng.random() < 0.05 else 0)
        z = r[20]
        g = {"x": r[18] + rng.gauss(0, 40), "y": r[19] + rng.gauss(0, 40), "yaw": round(yaw, 3),
             "w": rng.choice([60, 200, 400, 800]), "zlo": z - rng.uniform(0, 300), "zhi": z + rng.uniform(-50, 300),
             "frame": f}
        k = rng.random()
        if k < 0.15:
            g["tilt"] = rng.uniform(-90, 90)
        elif k < 0.25:
            g["vzmin"] = rng.uniform(-800, 200)
        elif k < 0.35:
            g["contact"] = rng.randint(1, 12)
        elif k < 0.45:
            g["stay"] = rng.randint(1, 8)
        elif k < 0.55:
            g["board"] = True
            g["bx"], g["by"] = r[18] + rng.gauss(0, 100), r[19] + rng.gauss(0, 100)
            g["br"] = rng.choice([100.0, 150.0, 400.0])
            g["after"] = rng.randint(0, 5)
            if rng.random() < 0.5:
                g["stay"] = rng.randint(1, 6)
        gates.append(g)
    return gates


def score_for(rng):
    goal = rng.choice(["time", "speed", "hspeed", "energy", "net", "nets", "vz", "vzmin", "vznear"])
    limits = {}
    for k in ("v_min", "v_max", "vz_min", "vz_max", "z_min", "z_max", "e_min"):
        if rng.random() < 0.1:
            limits[k] = rng.uniform(-1500, 2500)
    land = rng.choice([None, None, 300.0, 600.0])
    return {"goal": goal, "w": rng.uniform(0, 0.5), "limits": limits, "vzTarget": rng.uniform(-600, 300), "landMax": land}


JS = r"""
const fs = require('fs'), O = require(process.argv[1]);
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = cases.map(c => {
  const j0 = O.judge(c.recs, c.f0, c.gates, {fatal: c.fatal, datum: c.datum, grav: c.grav});
  const j = O.voidDead(j0, c.fatal !== null, c.dead);
  const cost = O.withLand(O.cost(j, c.score), c.recs, j, c.f0, c.score.landMax);
  return {j, cost};
});
fs.writeFileSync(process.argv[3], JSON.stringify(out));
"""


@unittest.skipUnless(OPT and os.path.exists(OPT) and NODE, "SC_COMPANION_OPT=<companion_opt.py> and node")
class ScorePort(unittest.TestCase):
    def test_same_judge_and_cost(self):
        P = load_companion(OPT)
        rng = random.Random(7)
        cases, want = [], []
        for _ in range(3000):
            recs = flight(rng, rng.randint(30, 260))
            f0 = rng.randint(0, 5000)
            gates = gates_for(rng, recs)
            fatal = f0 + rng.randint(1, len(recs) + 20) if rng.random() < 0.2 else None
            dead = rng.random() < 0.5
            sc = score_for(rng)
            j = P["void_dead"](P["judge"](recs, f0, gates, fatal, DATUM), fatal is not None, dead)
            me = types.SimpleNamespace(goal=sc["goal"], w=sc["w"], vz_target=sc["vzTarget"], limits=sc["limits"],
                                       land_max=sc["landMax"], f0=f0)
            me.off_limits = types.MethodType(P["off_limits"], me)
            me.land_excess = types.MethodType(P["land_excess"], me)
            c = P["with_land"](me, P["cost"](me, j), recs, j)
            cases.append({"recs": recs, "f0": f0, "gates": gates, "fatal": fatal, "dead": dead, "datum": DATUM,
                          "grav": GRAV, "score": sc})
            want.append((j, c))
        with tempfile.TemporaryDirectory() as d:
            cp, op = os.path.join(d, "cases.json"), os.path.join(d, "out.json")
            helpers.spit(cp, json.dumps(cases).encode())
            r = subprocess.run([NODE, "-e", JS, os.path.join(helpers.ROOT, "web", "tas", "opt_score.js"), cp, op],
                               capture_output=True, text=True, timeout=300)
            self.assertEqual(r.returncode, 0, r.stderr[-2000:])
            with open(op, encoding="utf-8") as fh:
                got = json.load(fh)
        close = lambda a, b: a == b or abs(a - b) <= 1e-9 * max(1.0, abs(a), abs(b))
        kinds = {"finish": 0, "miss": 0, "dead": 0}
        bad = []
        for i, ((j, c), g) in enumerate(zip(want, got)):
            gj = g["j"]
            ok = j[0] == gj[0] and close(j[1], gj[1]) and close(c, g["cost"]) and ((j[2] is None) == (gj[2] is None))
            if ok and j[2] is not None:
                ok = j[2]["frame"] == gj[2]["frame"] and all(close(j[2][k], gj[2][k]) for k in ("t", "v", "e", "u", "z", "vz"))
            if not ok:
                bad.append((i, j, c, gj, g["cost"]))
            kinds["finish" if j[2] is not None else "dead" if cases[i]["fatal"] is not None and j[1] == 0.0 else "miss"] += 1
        self.assertEqual(bad[:3], [])
        # the random cases cover both outcomes well
        self.assertGreater(kinds["finish"], 300, kinds)
        self.assertGreater(kinds["miss"], 300, kinds)


if __name__ == "__main__":
    unittest.main()
