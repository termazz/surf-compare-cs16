"""The board optimizer (web/tas/opt_board.js) end to end in node, on a synthetic ramp: it finds a board that loses
little speed, its edit played as a whole script boards on the reported frame with the reported speed and stays on the ramp, and it
says so when no ramp is in reach. Needs node."""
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
s03-------|------|------|0.010000|0|-|180
"""

RUN = r"""
const fs = require('fs'), path = require('path');
const [root, out, wasm, f0, f1, dead] = process.argv.slice(1), W = path.join(root, 'web', 'tas');
const H = require(W + '/simhost.js'), O = require(W + '/opt_score.js'), B = require(W + '/opt_board.js'), E = require(W + '/opt_eval.js');
const { Script } = require(W + '/script.js');
(async () => {
  const pack = JSON.parse(fs.readFileSync(path.join(out, 'pack.json')));
  const sim = await H.open(require(W + '/' + wasm), pack, new Uint8Array(fs.readFileSync(path.join(out, 'pack.bin'))));
  const pool = { snap: async (s, f) => { if (sim.snap(s, f).rc) throw new Error('snap'); }, evalBatch: async (x, job) => E.scoreAll(sim, x, job) };
  const script = new Script(fs.readFileSync(path.join(out, pack.base), 'utf8'), { first: pack.first });
  const play = (s) => O.decode(sim.run(s.text()).records), speed = (r) => Math.hypot(r[21], r[22], r[23]);
  const records = play(script), o = { pool, script, first: pack.first, records, tries: 1500, seed: 1 };
  const r = await B.run({ ...o, f0: +f0, f1: +f1 }), again = await B.run({ ...o, f0: +f0, f1: +f1 });
  const s = script.copy(); if (r.op) s.apply(r.op);
  const recs = play(s), b = recs[r.board] || recs[0], ride = Math.round(B.STAY / (b[1] * 0.001));
  let on = 0; for (let f = r.board; f <= r.board + ride; f++) on += recs[f] && B.onRamp(recs[f], 800);
  const last = script.copy(), first = +f0;                      // the first frames alone: no ramp in reach
  const short = await B.run({ ...o, script: last, f0: first, f1: first + 3, tries: 300 });
  // once more on the result, with a segment after it: never a worse one, and never the same one as an edit
  const s2 = s.copy(); s2.apply({ op: 'tail', f: s2.total - 1, lines: [`----------|------|------|${(b[1] * 0.001).toFixed(6)}|-|-|40`] });
  const more = r.op ? await B.run({ ...o, script: s2, records: play(s2), f0: +f0, f1: s.total - 2, seed: 2 }) : null;
  const s3 = s2.copy(); if (more && more.op) s3.apply(more.op);
  // a chosen ramp: the board is on it; one the player can't get to: none. A slow player may turn as fast as the best strafe does
  const z = r.op ? b : null, n = z && B.facing(z, 800), ramp = z && { p: z.slice(18, 21), n };
  const mine = z && await B.run({ ...o, f0: +f0, f1: +f1, ramp }), m = mine && mine.op && script.copy(); if (m) m.apply(mine.op);
  const chosen = m && B.onChosen(play(m)[mine.board], ramp, 800);
  const other = z && await B.run({ ...o, f0: +f0, f1: +f1, tries: 300, ramp: { p: [z[18], z[19], z[20] + 9000], n } });
  const slow = B.candidate(['l'], [1000, 0], { n: 100, hold: 10, best: 10, dt: 0.01, len: 100 }).parts[0].offset;
  // what it wrote, as the editor's segments; then a strafe to each side, split off the ride
  const pieces = r.op ? s.editSegments().filter((x) => x.f0 >= r.op.f0).map((x) => ({ type: x.type, key: x.key })) : [], turns = [];
  if (r.op) for (const [side, sign] of [['l', 1], ['r', -1]]) {
    const t = s.copy(), z = t.editSegments().pop(); t.apply({ op: 'count', f: z.f0, n: z.n + 900 }); t.apply({ op: 'split', f: z.f1 + 1 });
    t.apply({ op: 'kind', f: z.f1 + 1, type: 'yawoffset', side, offset: 0 });
    const q = play(t), a = q.findIndex((x, i) => i > z.f1 && !B.onRamp(x, 800) && !B.onRamp(q[i + 15] || x, 800)), h = (x) => Math.atan2(x[22], x[21]);
    if (a > 0 && q[a + 15] && !q[a + 15][24]) turns.push(sign * Math.sin(h(q[a + 15]) - h(q[a])) > 0);
  }
  // with the result as the run to compare with, it goes for the ramp that one rides
  const T = { n: recs.length, t: [], x: [], y: [], z: [], flags: [] }; let clock = 0;
  for (const x of recs) { T.t.push(clock); clock += x[1]; T.x.push(x[11]); T.y.push(x[12]); T.z.push(x[13]); T.flags.push(B.onRamp(x, 800) ? 2 : 0); }
  const way = r.op && await B.run({ ...o, f0: +f0, f1: +f1, route: T }), w = way && way.op && script.copy(); if (w) w.apply(way.op);
  const routed = !!w && !!way.aim && B.onChosen(play(w)[way.board], { p: b.slice(18, 21), n }, 800) && way.e > r.was.e + 20;
  let refused = null; try { await B.run({ ...o, f0: pack.first - 1, f1: +f1 }); } catch (e) { refused = e.constructor.name; }
  console.log(JSON.stringify({ r, same: JSON.stringify(r) === JSON.stringify(again), v: speed(b), on, ride, total: [script.total, s.total],
    before: r.op && JSON.stringify(recs.slice(0, r.op.f0)) === JSON.stringify(records.slice(0, r.op.f0)), short, refused, pieces, turns: turns.every((x) => x), routed, chosen, other: other && other.op, slow,
    more: more && { was: more.was.e, e: more.op && more.e, changed: s3.text() !== s2.text() } }));
})().catch(e => { console.error(e); process.exit(1); });
"""


@unittest.skipUnless(NODE, "needs node")
class OptBoard(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def search(self, pack, wasm, f0, f1):
        r = subprocess.run([NODE, "-e", RUN, helpers.ROOT, pack, wasm, str(f0), str(f1)], capture_output=True, text=True, timeout=300)
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        o = json.loads(r.stdout.splitlines()[-1])
        if os.environ.get("SC_SHOW"):
            print(json.dumps(o))
        return o

    def check(self, o):
        r = o["r"]
        self.assertTrue(r["op"], r)
        self.assertLess(r["lost"], r["was"]["lost"] - 20, r)
        self.assertGreater(r["e"], r["was"]["e"] + 20, r)
        self.assertAlmostEqual(o["v"], r["v"], places=3)             # the whole script flies what the search saw
        self.assertGreaterEqual(o["on"], 0.75 * o["ride"], o)
        self.assertTrue(o["before"])                                 # nothing before the segment moved
        self.assertTrue(o["same"])                                   # the same seed: the same board
        self.assertEqual([bool(p.get("ride")) for p in r["op"]["parts"]], [False] * (len(r["op"]["parts"]) - 1) + [True])
        for x in o["pieces"]:                                        # every piece is one the editor can bend, and no key is held besides
            self.assertEqual((x["type"], x["key"]), ("yawoffset", ""), o["pieces"])
        self.assertTrue(o["turns"], o)                               # a right strafe added after the ride turns right, a left one left
        self.assertTrue(o["routed"], o)
        if o["more"]["e"] is not None:
            self.assertGreater(o["more"]["e"], o["more"]["was"])
        self.assertEqual(o["more"]["changed"], o["more"]["e"] is not None)
        self.assertIsNone(o["short"]["op"], o["short"])
        self.assertEqual(o["refused"], "EditError")
        self.assertTrue(o["chosen"], o)
        self.assertIsNone(o["other"])
        self.assertEqual(o["slow"], 0)

    def test_goldsrc(self):
        n = (0, 0.8, 0.6)
        ramp = [((1, 0, 0), 9000), ((-1, 0, 0), 500), (n, 0), ((0, -0.8, 0.6), 1200), ((0, 0, -1), 2500)]
        bsp = make_bsp([Face(quad(-9000, -9000, 9000, 9000, -3000), (0, 0, 1))], brushes={0: [box_brush(-9000, -9000, -3100, 9000, 9000, -3000), ramp]})
        helpers.spit(os.path.join(self.tmp, "t.bsp"), bsp)
        log = b"".join(struct.pack("<4i3f3ff3f3fi3f3fid", i, 10, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 100, 600, 0, 0, 0, 0, 0, 100, 600, 0, 0, 0, 0, 0.0)
                       for i in range(4))
        helpers.spit(os.path.join(self.tmp, "log.bin"), log)
        helpers.spit(os.path.join(self.tmp, "s.hltas"), SCRIPT.encode())
        env = {"map": "surf_t", "bsp": os.path.join(self.tmp, "t.bsp"), "rules": [], "ref": os.path.join(self.tmp, "log.bin"),
               "ref_script": os.path.join(self.tmp, "s.hltas"), "sim_start": 1,
               "env": {"SURF_ZONE": "50000,-5000,-50000,90000,5000,50000", "SURF_T0": "2", "SURF_MAXVEL": "3500"}}
        helpers.spit(os.path.join(self.tmp, "env.json"), json.dumps(env).encode())
        out = os.path.join(self.tmp, "pack")
        tas_pack.pack(os.path.join(self.tmp, "env.json"), out, start=1, base=os.path.join(self.tmp, "s.hltas"), first=2)
        o = self.search(out, "hlsim_web.js", 22, 201)                # from rest, so no line is fast enough to meet the ramp without a loss
        self.check(o)
        self.assertGreater(o["r"]["extra"], 30)                      # the script ended soon after its board: the segment grew by the ride
        self.assertEqual(o["total"][1] - o["total"][0], o["r"]["extra"])


if __name__ == "__main__":
    unittest.main()
