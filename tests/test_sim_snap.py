"""Snapshots in the WebAssembly sim (the browser optimizer's candidates): simhost's snap() keeps the playback state at
the top of a script line, runFrom() plays a script from there. On a synthetic map (a floor; the run falls and strafes):
a candidate played from the snapshot gives exactly the records of a whole run of that candidate, from the kept frame on
(a window: up to its end); a frame inside a line is refused. Needs node."""
import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest

import helpers
from helpers import Face, make_bsp, quad
import tas_pack

NODE = shutil.which("node")

SCRIPT = """version 1
hlstrafe_version 5
load_command map surf_t
frames
----------|------|------|0.010000|-|-|2
----------|------|------|0.010000|-|-|20
s03-------|------|------|0.010000|0|-|100
s03-------|------|------|0.010000|30|-|100
strafing vectorial
s03-------|------|------|0.010000|-20|-|100
"""
# the same up to frame 122, then other yaws
CAND = SCRIPT.replace("|30|-|100", "|45|-|100").replace("|-20|-|100", "|10|-|100")

RUN = r"""
const fs = require('fs'), path = require('path');
const [root, dir, script, cand] = process.argv.slice(1);
const SimHost = require(path.join(root, 'web/tas/simhost.js'));
const createHlsim = require(path.join(root, 'web/tas/hlsim_web.js'));
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
(async () => {
  const pack = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json')));
  const sim = await SimHost.open(createHlsim, pack, new Uint8Array(fs.readFileSync(path.join(dir, 'pack.bin'))));
  const S = fs.readFileSync(script, 'utf8'), C = fs.readFileSync(cand, 'utf8');
  const full = sim.run(S), fullC = sim.run(C), out = {n: full.records.length / 108, zone: full.zone, zoneC: fullC.zone};
  out.snap22 = sim.snap(S, 22).rc;
  let r = sim.runFrom(S);
  out.tail22 = [r.rc, r.from, r.records.length / 108, eq(r.records, full.records.subarray(22 * 108)), r.zone];
  r = sim.runFrom(S, 172);
  out.win22 = [r.records.length / 108, eq(r.records, full.records.subarray(22 * 108, 172 * 108))];
  r = sim.runFrom(C);                          // C differs from 122 on: the kept state at 22 is the same
  out.cand22 = [r.records.length / 108, eq(r.records, fullC.records.subarray(22 * 108)), r.zone];
  out.snap122 = sim.snap(S, 122, 'b').rc;      // (before the "strafing" line's frame line? no: 122 is the 30 line)
  r = sim.runFrom(C, 0, 'b');
  out.cand122 = [eq(r.records, fullC.records.subarray(122 * 108)), r.zone];
  out.snap222 = sim.snap(S, 222, 'c').rc;      // the "strafing vectorial" line is played from the snapshot
  r = sim.runFrom(S, 0, 'c');
  out.tail222 = eq(r.records, full.records.subarray(222 * 108));
  out.inside = sim.snap(S, 50, 'd').rc;
  try { sim.runFrom(S, 0, 'd'); out.lost = false; } catch (e) { out.lost = true; }
  r = sim.runFrom(S);                          // 'w' (22) is still kept
  out.again = eq(r.records, full.records.subarray(22 * 108));
  // opt_eval: candidates scored from the snapshot = the same judge as on the whole run's records
  const O = require(path.join(root, 'web/tas/opt_score.js')), E = require(path.join(root, 'web/tas/opt_eval.js'));
  sim.snap(S, 22);
  const gates = [{x: 300, y: 0, yaw: 0, w: 4000, zlo: -1e5, zhi: 1e5}];
  const job = {f0: 22, end: 0, gates, score: {goal: 'time'}, datum: 0, grav: 800};
  const sc = E.scoreAll(sim, [S, C], job);
  const whole = [full, fullC].map(f => O.judge(O.decode(f.records.subarray(22 * 108)), 22, gates, {datum: 0, grav: 800}));
  out.eval = [sc.map(x => x.j), whole, sc.map(x => x.cost)];
  // a yaw speed below 0 (D held, the view turning left) as the .hltas download has it, without one: the same run
  const T = require(path.join(root, 'web/tas/script.js')), text = S.replace('s03-------|------|------|0.010000|30|', 's41-------|------|-d----|0.010000|-12.5|');
  const away = sim.run(text), dv = new DataView(away.records.buffer, away.records.byteOffset);
  const game = new T.Script(text).gameText((f) => ({ buttons: dv.getInt32(f * 108 + 8, true), yaw: dv.getFloat32(f * 108 + 28, true) })), g = sim.run(game);
  const from = 123, turn = dv.getFloat32(220 * 108 + 28, true) - dv.getFloat32(from * 108 + 28, true);
  out.away = [/s41/.test(text), /s41/.test(game), away.records.length / 108, eq(g.records, away.records), turn, !eq(away.records, full.records)];
  // smooth accel (sim/src/ease.h) in the air from 1000 u/s, a change of side every 60 frames: how sharply the view turns, the speed at the end
  const moving = new Uint8Array(fs.readFileSync(path.join(dir, 'pack.bin'))), log = pack.files.find(f => f.name === 'start.bin'), lv = new DataView(moving.buffer, log.offset);
  for (let f = 0; f < log.size / 108; f++) for (const o of [44, 72]) [0, 0, 4000, 1000].forEach((v, k) => lv.setFloat32(f * 108 + o + 4 * k, v, true));
  const fast = await SimHost.open(createHlsim, pack, moving);
  const up = S.slice(0, S.indexOf('----------|')) + '----------|------|------|0.010000|-|-|22\n', N = 262;
  const fly = (type, yaw) => up + [0, 1, 0, 1].map(d => type + d + '-------|------|------|0.010000|' + yaw + '|-|60\n').join('');
  const view = (r) => new DataView(r.records.buffer, r.records.byteOffset), speed = (r, f) => Math.hypot(view(r).getFloat32(f * 108 + 84, true), view(r).getFloat32(f * 108 + 88, true));
  const about = (r) => { const y = [], v = view(r); for (let f = 23; f < N; f++) y.push(v.getFloat32(f * 108 + 28, true));
    const t = y.slice(1).map((a, k) => ((a - y[k] + 540) % 360 - 180) / 0.01);
    return [Math.max(...t.slice(1).map((a, k) => Math.abs(a - t[k]) / 0.01)), speed(r, N - 1)]; };
  const sharp = fast.run(fly('s5', '- 0.5 0.5 0')), soft = [0, 30, 60, 120].map(ms => fast.run(fly('s6', '- 0.5 ' + ms))), r60 = soft[2], v60 = view(r60);
  const split = fly('s6', '- 0.5 60').replace(/^(s61.*\|)60$/m, '$125\n$135');      // (inside the change of sides' line)
  const smoothGame = new T.Script(fly('s6', '- 0.5 60')).gameText((f) => ({ buttons: v60.getInt32(f * 108 + 8, true), yaw: v60.getFloat32(f * 108 + 28, true) }));
  fast.snap(split, 107, 's');
  out.smooth = { frames: r60.records.length / 108, zero: eq(soft[0].records, sharp.records), about: [sharp, ...soft].map(about), start: speed(sharp, 21),
    split: eq(fast.run(split).records, r60.records), snap: eq(fast.runFrom(split, 0, 's').records, r60.records.subarray(107 * 108)),
    game: [/^s6/m.test(smoothGame), eq(fast.run(smoothGame).records, r60.records)],
    bad: ['s62-------|------|------|0.010000|- 0 60|-|9', 's60-------|------|------|0.010000|- 0 301|-|9', 's60-------|------|------|0.010000|- 0|-|9'].map(l => fast.run(up + l + '\n').rc) };
  out.cut = [SimHost.tailFrom(S, 22, 122), SimHost.tailFrom(S, 50), SimHost.tailFrom(S, 322)];
  console.log(JSON.stringify(out));
})();
"""


@unittest.skipUnless(NODE, "node")
class Snap(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        src = cls.tmp
        bsp = make_bsp([Face(quad(-200, -300, 5000, 300, 0), (0, 0, 1))])
        helpers.spit(os.path.join(src, "t.bsp"), bsp)
        F = "<4i3f3ff3f3fi3f3fid"
        log = b"".join(struct.pack(F, i, 10, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0.0)
                       for i in range(4))
        helpers.spit(os.path.join(src, "log.bin"), log)
        for n, t in (("s.hltas", SCRIPT), ("c.hltas", CAND)):
            helpers.spit(os.path.join(src, n), t.encode())
        env = {"map": "surf_t", "bsp": os.path.join(src, "t.bsp"), "rules": [], "ref": os.path.join(src, "log.bin"),
               "ref_script": os.path.join(src, "s.hltas"), "sim_start": 1,
               "env": {"SURF_ZONE": "400,-5000,-50000,9000,5000,50000", "SURF_T0": "2", "SURF_MAXVEL": "3500"}}
        helpers.spit(os.path.join(src, "env.json"), json.dumps(env).encode())
        out = os.path.join(src, "pack")
        tas_pack.pack(os.path.join(src, "env.json"), out, start=1, base=os.path.join(src, "s.hltas"), first=2)
        r = subprocess.run([NODE, "-e", RUN, helpers.ROOT, out, os.path.join(src, "s.hltas"), os.path.join(src, "c.hltas")],
                           capture_output=True, text=True, timeout=300)
        if r.returncode:
            raise RuntimeError(r.stderr[-3000:])
        cls.o = json.loads(r.stdout.strip().splitlines()[-1])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_a_turn_away_from_the_key_downloads_as_frames_that_play_the_same(self):
        there, left_in, n, same, turn, differs = self.o["away"]
        self.assertEqual((there, left_in, n, same, differs), (True, False, 322, True, True))
        self.assertAlmostEqual(turn, 97 * 0.01 * 12.5, delta=0.6)    # to the left, in the game's angle steps

    def test_smooth_accel(self):
        o = self.o["smooth"]
        self.assertTrue(o["zero"])                                   # not smoothed at all it is max accel + offset
        (sharp, fast), *soft = o["about"]
        self.assertGreater(sharp, 6000)
        self.assertEqual([b for b, _ in soft], sorted((b for b, _ in soft), reverse=True))
        self.assertLess(soft[2][0], 6000)                            # what the optimizer's smooth turns allow, by players' recordings
        self.assertGreater(soft[2][1] - o["start"], .85 * (fast - o["start"]))
        self.assertEqual((o["split"], o["snap"]), (True, True))        # a split line, and from a snapshot inside it, plays as a whole one
        self.assertEqual(o["game"], [False, True])                   # the download has frames in its place, which play the same
        self.assertEqual(o["bad"], [1, 1, 1])

    def test_whole_run_reaches_the_zone(self):
        self.assertEqual(self.o["n"], 322)
        self.assertIsNotNone(self.o["zone"])
        self.assertNotEqual(self.o["zone"], self.o["zoneC"])     # the candidate really flies differently

    def test_tail_from_snapshot_is_the_whole_runs_tail(self):
        self.assertEqual(self.o["snap22"], 0)
        self.assertEqual(self.o["tail22"], [0, 22, 300, True, self.o["zone"]])
        self.assertTrue(self.o["tail222"])
        self.assertTrue(self.o["again"])

    def test_window_stops_at_its_end(self):
        self.assertEqual(self.o["win22"], [150, True])

    def test_candidate_from_snapshot_is_its_whole_run(self):
        self.assertEqual(self.o["cand22"], [300, True, self.o["zoneC"]])
        self.assertEqual(self.o["snap122"], 0)
        self.assertEqual(self.o["cand122"], [True, self.o["zoneC"]])

    def test_frame_inside_a_line_is_refused(self):
        self.assertEqual(self.o["inside"], 1)
        self.assertTrue(self.o["lost"])

    def test_scored_from_the_snapshot(self):
        got, whole, costs = self.o["eval"]
        self.assertEqual(got, whole)
        self.assertEqual([j[0] for j in got], [1, 1])            # both pass the gate
        self.assertNotEqual(costs[0], costs[1])
        self.assertEqual(costs, [j[2]["t"] for j in got])          # goal time: the finish's ms from frame 22

    def test_tail_text(self):
        cut, inside, end = self.o["cut"]
        self.assertEqual(cut["at"], 22)
        self.assertEqual(cut["text"].splitlines()[3:], ["frames", "s03-------|------|------|0.010000|0|-|100"])
        self.assertIsNone(inside)
        self.assertEqual(end["text"].rstrip().splitlines()[-1], "frames")


if __name__ == "__main__":
    unittest.main()
