"""One optimizer run end to end in node (opt_run.js: numbers and curve mode, CMA-ES, candidates from a snapshot) on a synthetic map:
a floor, a run that falls and strafes towards the yaws of three BXT lines, a gate it must pass. The result is better
than the run as it is, and its op applied to the whole script and re-simulated whole gives the judge the search reported
(the window is what is searched, the whole run is the proof). Needs node."""
import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest

import helpers
from helpers import Face, box_brush, make_bsp, quad
import tas_pack

NODE = shutil.which("node")

SCRIPT = """version 1
hlstrafe_version 5
load_command map surf_t
frames
----------|------|------|0.010000|-|-|2
----------|------|------|0.010000|-|-|20
s03-------|------|------|0.010000|60|-|60
s03-------|------|------|0.010000|-40|-|60
s03-------|------|------|0.010000|30|-|80
"""

RUN = r"""
const fs = require('fs'), path = require('path');
const [root, dir, script, airDir] = process.argv.slice(1);
const W = f => require(path.join(root, 'web/tas', f));
const SimHost = W('simhost.js'), createHlsim = W('hlsim_web.js'), E = W('opt_eval.js'), R = W('opt_run.js'), O = W('opt_score.js');
const { Script } = W('script.js');
(async () => {
  const pack = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json')));
  const sim = await SimHost.open(createHlsim, pack, new Uint8Array(fs.readFileSync(path.join(dir, 'pack.bin'))));
  // a one-worker pool in node: the same snap / evalBatch as opt_pool.js
  let batches = 0;
  const pool = {
    snap: async (s, f) => { const r = sim.snap(s, f); if (r.rc) throw new Error('snap ' + r.lines.join('|')); return f; },
    evalBatch: async (scripts, job) => { batches++; return E.scoreAll(sim, scripts, job); },
  };
  const text = fs.readFileSync(script, 'utf8');
  const gates = [{ x: 350, y: 0, yaw: 0, w: 6000, zlo: -1e5, zhi: 1e5, frame: 200 }];
  const out = {};
  const r = await R.run({ pool, text, f0: 22, f1: 221, gates, score: { goal: 'time' }, mode: 'numbers', secs: 60, evals: 900, seed: 2 });
  // numbers, cut after the gate: the script after the crossing frame is the original's
  const perFrame = (sc) => sc.items.filter(it => 'fields' in it).flatMap(it => Array(it.n).fill(it.fields.slice(0, 6).join('|')));
  const after = (op, c) => { const a = new Script(text), b = new Script(text); b.apply(op); return JSON.stringify(perFrame(a).slice(c + 1)) === JSON.stringify(perFrame(b).slice(c + 1)); };
  out.numCut = { cutAt: r.cutAt, same: r.cutAt ? after(r.op, r.cutAt) : null, label: r.op && r.op.label };
  out.r = { c0: r.c0, cost: r.cost, n: r.ops.length, dim: r.dim, tried: r.tried, desc: r.describe, j: r.j, j0: r.j0,
            params: r.params.map(p => p.id + (p.locked ? '!' : '')), top: r.top.length, batches };
  // the proof: the op on the whole script, the whole run re-simulated, judged from frame 22
  const s = new Script(text); if (r.op) s.apply(r.op);
  const full = sim.run(s.text());
  const recs = O.decode(full.records).slice(22, r.end);
  out.proof = O.judge(recs, 22, r.gates, { fatal: O.fatalOf(full.lines), datum: 0, grav: 800 });
  // the same seed: the same result
  const r2 = await R.run({ pool, text, f0: 22, f1: 221, gates, score: { goal: 'time' }, mode: 'numbers', secs: 60, evals: 900, seed: 2 });
  out.again = JSON.stringify(r2.ops) === JSON.stringify(r.ops);
  // no gate: the finish is the run's own line at f1
  const base = O.decode(sim.run(text).records);
  const r3 = await R.run({ pool, text, f0: 22, f1: 141, records: base, score: { goal: 'speed' }, mode: 'numbers', secs: 60, evals: 200, seed: 1 });
  out.implicit = { gate: r3.gates[0].implicit, c0: r3.c0, cost: r3.cost };
  // curve mode (the default): keys-only frames from the run's records, a yaw curve, the switches
  const c = await R.run({ pool, text, f0: 22, f1: 221, gates, score: { goal: 'time' }, secs: 60, evals: 900, seed: 2 });
  const sc = new Script(text); if (c.op) sc.apply(c.op);
  const cfull = sim.run(sc.text());
  out.curve = { mode: c.mode, c0: c.c0, cost: c.cost, dim: c.dim, j: c.j, j0: c.j0, op: c.op && c.op.op, n: c.frames && c.frames.length, f1: c.op && c.op.f1, cutAt: c.cutAt, cut: c.cut,
    desc: c.describe, note: c.note, top: c.top.length,
    proof: O.judge(O.decode(cfull.records).slice(22, c.end), 22, c.gates, { fatal: O.fatalOf(cfull.lines), datum: 0, grav: 800 }) };
  // curve, no gate and no records: the finish from the window's own run
  const c2 = await R.run({ pool, text, f0: 82, f1: 141, score: { goal: 'speed' }, secs: 60, evals: 150, seed: 1 });
  out.curveImplicit = { gate: c2.gates[0].implicit, frame: c2.gates[0].frame, c0: c2.c0, cost: c2.cost };
  out.curve.after = c.cutAt ? after(c.op, c.cutAt) : null;
  // steer the rest: in the air, keys-only frames 142-221 (D, the yaw turning 0.5 deg a frame), bent at 142-160; from 161 the yaws follow
  // the travel (runRel), written back (steerOp) the plain script flies the same
  const apack = JSON.parse(fs.readFileSync(path.join(airDir, 'pack.json')));
  const asim = await SimHost.open(createHlsim, apack, new Uint8Array(fs.readFileSync(path.join(airDir, 'pack.bin'))));
  const ks = new Script(text);
  ks.apply({ op: 'explicit', f0: 142, f1: 221, frames: Array.from({ length: 80 }, (_, i) => ['r', -45 - 0.5 * i, false]) });
  const kt = ks.text(), kbase = asim.run(kt);
  const same0 = asim.runRel(kt, kbase.records, 161);
  const bent = ks.copy(); bent.apply({ op: 'bend', f0: 142, f1: 160, d: 8, stop: 160 });
  const rel = asim.runRel(bent.text(), kbase.records, 161), plainBent = asim.run(bent.text());
  const st = R.steerOp(bent, O.decode(rel.records), 161);
  const fin = bent.copy(); if (st) fin.apply(st);
  const replay = asim.run(fin.text());
  const pos = (r) => O.decode(r.records).map(x => x.slice(18, 21).join(','));
  const end = (r) => O.decode(r.records).slice(-1)[0].slice(18, 20).map(Math.round);
  out.steer = { asIs: JSON.stringify(pos(same0)) === JSON.stringify(pos(kbase)), n: st ? st.yaws.length : 0,
    first: st && st.yaws[0][0], replay: JSON.stringify(pos(replay)) === JSON.stringify(pos(rel)),
    moved: JSON.stringify(pos(plainBent)) !== JSON.stringify(pos(rel)), ends: [end(kbase), end(plainBent), end(rel)] };
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
"""


@unittest.skipUnless(NODE, "node")
class OptRun(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = src = tempfile.mkdtemp()
        bsp = make_bsp([Face(quad(-2000, -3000, 9000, 3000, 0), (0, 0, 1))])
        helpers.spit(os.path.join(src, "t.bsp"), bsp)
        F = "<4i3f3ff3f3fi3f3fid"
        log = b"".join(struct.pack(F, i, 10, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0.0)
                       for i in range(4))
        helpers.spit(os.path.join(src, "log.bin"), log)
        helpers.spit(os.path.join(src, "s.hltas"), SCRIPT.encode())
        env = {"map": "surf_t", "bsp": os.path.join(src, "t.bsp"), "rules": [], "ref": os.path.join(src, "log.bin"),
               "ref_script": os.path.join(src, "s.hltas"), "sim_start": 1,
               "env": {"SURF_ZONE": "50000,-5000,-50000,90000,5000,50000", "SURF_T0": "2", "SURF_MAXVEL": "3500"}}
        helpers.spit(os.path.join(src, "env.json"), json.dumps(env).encode())
        out = os.path.join(src, "pack")
        tas_pack.pack(os.path.join(src, "env.json"), out, start=1, base=os.path.join(src, "s.hltas"), first=2)
        # the same in the air (spawned at z 60000): steering needs a travel that keeps its bends
        alog = b"".join(struct.pack(F, i, 10, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 60000, 0, 0, 0, 0, 0, 0, 60000, 0, 0, 0, 0,
                                    0.0) for i in range(4))
        helpers.spit(os.path.join(src, "alog.bin"), alog)
        aenv = dict(env, ref=os.path.join(src, "alog.bin"))
        helpers.spit(os.path.join(src, "aenv.json"), json.dumps(aenv).encode())
        aout = os.path.join(src, "apack")
        tas_pack.pack(os.path.join(src, "aenv.json"), aout, start=1, base=os.path.join(src, "s.hltas"), first=2)
        r = subprocess.run([NODE, "-e", RUN, helpers.ROOT, out, os.path.join(src, "s.hltas"), aout],
                           capture_output=True, text=True, timeout=600)
        if r.returncode:
            raise RuntimeError(r.stderr[-3000:])
        cls.o = json.loads(r.stdout.strip().splitlines()[-1])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_better_than_the_run_as_it_is(self):
        r = self.o["r"]
        self.assertEqual(r["j0"][0], 1, r)                 # the run as it is passes the gate
        self.assertGreater(r["dim"], 3, r["params"])
        self.assertGreater(r["n"], 0, r)
        self.assertLess(r["cost"], r["c0"] - 10, r)        # at least 10 ms faster to the gate
        self.assertGreater(r["batches"], 10)

    def test_steer_the_rest(self):
        st = self.o["steer"]
        self.assertTrue(st["asIs"], st)                   # nothing changed upstream: relative yaws = the run as it is
        self.assertGreater(st["n"], 50, st)              # the yaws after the bend turned with the new travel
        self.assertEqual(st["first"], 161)
        self.assertTrue(st["moved"], st)                  # steering flies differently from the plain bent script
        self.assertTrue(st["replay"], st)                 # written back as plain yaws, it flies the steered run

    def test_numbers_cut_after_the_gate(self):
        n = self.o["numCut"]
        self.assertIsNotNone(n["cutAt"], n)
        self.assertTrue(n["same"], n)
        self.assertIn("(to %d)" % n["cutAt"], n["label"])

    def test_whole_run_proves_the_window(self):
        r, p = self.o["r"], self.o["proof"]
        self.assertEqual(p[0], r["j"][0])
        self.assertEqual(p[2]["frame"], r["j"][2]["frame"])
        self.assertAlmostEqual(p[2]["t"], r["j"][2]["t"], places=9)

    def test_seeded(self):
        self.assertTrue(self.o["again"])

    def test_curve_mode(self):
        c = self.o["curve"]
        self.assertEqual(c["mode"], "curve")
        self.assertEqual(c["j0"][0], 1, c)
        self.assertGreater(c["dim"], 10, c)               # knots every 10 frames over 200 frames
        self.assertEqual(c["op"], "explicit", c)
        self.assertEqual(c["cutAt"], c["j"][2]["frame"], c)     # cut where it crosses the gate: frames after as they were
        self.assertLess(c["cutAt"], 221)
        self.assertEqual(c["f1"], c["cutAt"])
        self.assertEqual(c["n"], c["cutAt"] - 22 + 1)
        self.assertTrue(c["after"])
        self.assertLess(c["cost"], c["c0"] - 10, c)
        p = c["proof"]                                      # the whole run flies what the window scored
        self.assertEqual(p[0], c["j"][0])
        self.assertEqual(p[2]["frame"], c["j"][2]["frame"])
        self.assertAlmostEqual(p[2]["t"], c["j"][2]["t"], places=9)

    def test_curve_implicit_finish(self):
        i = self.o["curveImplicit"]
        self.assertTrue(i["gate"])
        self.assertEqual(i["frame"], 141)
        self.assertLessEqual(i["cost"], i["c0"])

    def test_implicit_finish(self):
        i = self.o["implicit"]
        self.assertTrue(i["gate"])
        self.assertLessEqual(i["cost"], i["c0"])


FALLS = r"""
const fs = require('fs'), path = require('path');
const [root, dir, script] = process.argv.slice(1);
const W = f => require(path.join(root, 'web/tas', f));
const SimHost = W('simhost.js'), createHlsim = W('hlsim_web.js'), E = W('opt_eval.js'), R = W('opt_run.js'), O = W('opt_score.js');
(async () => {
  const pack = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json')));
  const sim = await SimHost.open(createHlsim, pack, new Uint8Array(fs.readFileSync(path.join(dir, 'pack.bin'))));
  const pool = {
    snap: async (s, f) => { const r = sim.snap(s, f); if (r.rc) throw new Error('snap ' + r.lines.join('|')); return f; },
    evalBatch: async (scripts, job) => E.scoreAll(sim, scripts, job),
  };
  const text = fs.readFileSync(script, 'utf8'), out = { fell: O.fatalOf(sim.run(text).lines) };
  const go = async (f0, x, frame, mode) => {
    const r = await R.run({ pool, text, f0, f1: 221, gates: [{ x, y: 0, yaw: 0, w: 6000, zlo: -1e5, zhi: 1e5, frame }], score: { goal: 'time' }, mode, secs: 60, evals: 300, seed: 2 });
    return { c0: r.c0, j0: r.j0, cost: r.cost, op: !!r.op };
  };
  for (const mode of ['numbers', 'curve']) out[mode] = { after: await go(22, 130, 135, mode), before: await go(182, -1470, 200, mode) };
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
"""


@unittest.skipUnless(NODE, "node")
class RunThatFalls(unittest.TestCase):
    """a run that is still being made: a teleport takes it back at frame 167, after the gate or before the part that is searched"""

    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as src:
            ents = """{ "classname" "worldspawn" }
{ "classname" "info_teleport_destination" "targetname" "back" "origin" "-1500 0 200" }
{ "classname" "trigger_teleport" "target" "back" "model" "*1" }
"""
            faces = [Face(quad(-2000, -3000, 9000, 3000, 0), (0, 0, 1))] + [Face(quad(200, -3000, 500, 3000, z), (0, 0, 1), model=1) for z in (1, 400)]
            brushes = {0: [box_brush(-2000, -3000, -50, 9000, 3000, 0)], 1: [box_brush(200, -3000, 1, 500, 3000, 400)]}
            p = lambda n: os.path.join(src, n)
            helpers.spit(p("t.bsp"), make_bsp(faces, ents, brushes=brushes))
            helpers.spit(p("log.bin"), b"".join(struct.pack("<4i3f3ff3f3fi3f3fid", i, 10, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100, 0, 0, 0, 0,
                                                            0, 0, 100, 0, 0, 0, 0, 0.0) for i in range(4)))
            script = SCRIPT.replace("0.010000|30|-|80", "0.010000|30|-|40\ns03-------|------|------|0.010000|30|-|40")
            helpers.spit(p("s.hltas"), script.encode())
            helpers.spit(p("env.json"), json.dumps({"map": "surf_t", "bsp": p("t.bsp"), "rules": [], "ref": p("log.bin"), "ref_script": p("s.hltas"),
                                                    "sim_start": 1, "env": {"SURF_ZONE": "50000,-5000,-50000,90000,5000,50000", "SURF_T0": "2",
                                                                            "SURF_MAXVEL": "3500"}}).encode())
            tas_pack.pack(p("env.json"), p("pack"), start=1, base=p("s.hltas"), first=2)
            r = subprocess.run([NODE, "-e", FALLS, helpers.ROOT, p("pack"), p("s.hltas")], capture_output=True, text=True, timeout=300)
        if r.returncode:
            raise RuntimeError(r.stderr[-3000:])
        cls.o = json.loads(r.stdout.strip().splitlines()[-1])

    def check(self, when, frames):
        for mode in ("numbers", "curve"):
            r = self.o[mode][when]
            self.assertIsNotNone(r["j0"][2], (mode, r))       # the run as it is gets to the gate: there is something to compare with
            self.assertIn(r["j0"][2]["frame"], frames, (mode, r))
            self.assertTrue(r["op"], (mode, r))
            self.assertLess(r["cost"], r["c0"], (mode, r))

    def test_falls_after_the_gate(self):
        self.assertEqual(self.o["fell"], 167)
        self.check("after", range(135, 145))

    def test_fell_before_the_part(self):
        self.check("before", range(183, 221))


if __name__ == "__main__":
    unittest.main()
